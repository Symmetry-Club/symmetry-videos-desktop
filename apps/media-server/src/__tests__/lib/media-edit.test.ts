import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildStreamCopySegmentArgs,
	buildTranscodeEditArgs,
	buildTranscodeSegmentArgs,
	normalizeEditRanges,
	renderComposedVideo,
	renderEditedVideo,
} from "../../lib/media-edit";
import { probeVideo } from "../../lib/media-probe";

const FIXTURES_DIR = join(import.meta.dir, "..", "fixtures");
const TEST_VIDEO_WITH_AUDIO = join(FIXTURES_DIR, "test-with-audio.mp4");
const TEST_VIDEO_NO_AUDIO = join(FIXTURES_DIR, "test-no-audio.mp4");

const tempFiles: string[] = [];

function readH264Encoding(filePath: string) {
	const result = JSON.parse(
		execFileSync("ffprobe", [
			"-hide_banner",
			"-v",
			"error",
			"-select_streams",
			"v:0",
			"-show_entries",
			"stream=level,time_base",
			"-of",
			"json",
			filePath,
		]).toString(),
	) as {
		streams?: Array<{ level: number; time_base: string }>;
	};
	const stream = result.streams?.[0];
	if (!stream) {
		throw new Error("Edited video has no H.264 stream");
	}
	return { level: stream.level, timeBase: stream.time_base };
}

afterAll(() => {
	for (const file of tempFiles) {
		if (existsSync(file)) {
			rmSync(file);
		}
	}
});

describe("media edit helpers", () => {
	test("normalizes edit ranges", () => {
		expect(
			normalizeEditRanges(
				[
					{ start: 3, end: 5 },
					{ start: -1, end: 0.01 },
					{ start: 8, end: 12 },
				],
				10,
			),
		).toEqual([
			{ start: 3, end: 5 },
			{ start: 8, end: 10 },
		]);
	});

	test("merges ranges separated by tiny gaps", () => {
		expect(
			normalizeEditRanges(
				[
					{ start: 0, end: 1 },
					{ start: 1.02, end: 2 },
					{ start: 3, end: 3.02 },
				],
				5,
			),
		).toEqual([{ start: 0, end: 2 }]);
	});

	test("builds stream-copy segment args", () => {
		const args = buildStreamCopySegmentArgs(
			"/input.mp4",
			{
				start: 1,
				end: 3.25,
			},
			"/segment.mp4",
		);

		expect(args).toContain("copy");
		expect(args).toContain("-avoid_negative_ts");
		expect(args).toContain("2.250");
	});

	test("builds no-audio transcode args", () => {
		const args = buildTranscodeSegmentArgs(
			"/input.mp4",
			{ start: 0, end: 1 },
			"/segment.mp4",
			false,
		);

		expect(args).toContain("libx264");
		expect(args).toContain(
			"[0:v:0]fps=30,trim=start=0.000:end=1.000,setpts=PTS-STARTPTS[v]",
		);
		expect(args).toContain("-an");
		expect(args).not.toContain("0:a:0?");
	});

	test("builds audio transcode args", () => {
		const args = buildTranscodeSegmentArgs(
			"/input.mp4",
			{ start: 0, end: 1 },
			"/segment.mp4",
			true,
		);

		expect(args).toContain("aac");
		expect(args).toContain(
			"[0:v:0]fps=30,trim=start=0.000:end=1.000,setpts=PTS-STARTPTS[v];[0:a:0]atrim=start=0.000:end=1.000,asetpts=PTS-STARTPTS[a]",
		);
		expect(args).toContain("[a]");
	});

	test("builds a bounded multi-input transcode graph", () => {
		const args = buildTranscodeEditArgs(
			"/input.mp4",
			[
				{ start: 0, end: 1 },
				{ start: 1.2, end: 2 },
				{ start: 2.3, end: 3 },
			],
			"/output.mp4",
			true,
			60,
		);
		const filter = args[args.indexOf("-filter_complex") + 1];

		expect(args.filter((value) => value === "-i")).toHaveLength(3);
		expect(args.filter((value) => value === "-ss")).toHaveLength(3);
		expect(filter).toContain("concat=n=3:v=1:a=1[v][a]");
		expect(filter).toContain("[1:v:0]fps=60,setpts=PTS-STARTPTS[v1]");
		expect(filter).toContain("[2:a:0]asetpts=PTS-STARTPTS[a2]");
		expect(args[args.indexOf("-enc_time_base:v") + 1]).toBe("1/60");
	});

	test("pins fractional frame rates to a safe encoder time base", () => {
		const args = buildTranscodeEditArgs(
			"/input.mp4",
			[{ start: 0, end: 1 }],
			"/output.mp4",
			true,
			29.97,
		);

		expect(args[args.indexOf("-enc_time_base:v") + 1]).toBe("1/29.97");
	});

	test("rejects unbounded transcode graphs", () => {
		expect(() =>
			buildTranscodeEditArgs(
				"/input.mp4",
				Array.from({ length: 5 }, (_, index) => ({
					start: index,
					end: index + 0.5,
				})),
				"/output.mp4",
				true,
			),
		).toThrow("Transcode batches must contain 1-4 ranges");
	});
});

describe("renderEditedVideo integration tests", () => {
	test("renders an edited mp4 with audio using the real ffmpeg path", async () => {
		const metadata = await probeVideo(`file://${TEST_VIDEO_WITH_AUDIO}`);
		const progressUpdates: number[] = [];

		const editedFile = await renderEditedVideo({
			inputPath: TEST_VIDEO_WITH_AUDIO,
			keepRanges: [
				{ start: 0.08, end: 0.16 },
				{ start: 0.24, end: 0.32 },
				{ start: 0.4, end: 0.48 },
				{ start: 0.56, end: 0.64 },
				{ start: 0.72, end: 0.8 },
			],
			metadata,
			onProgress: (progress) => {
				progressUpdates.push(progress);
			},
		});
		tempFiles.push(editedFile.path);

		const outputMetadata = await probeVideo(`file://${editedFile.path}`);
		expect(outputMetadata.videoCodec).toBe("h264");
		expect(outputMetadata.audioCodec).toBe("aac");
		expect(outputMetadata.duration).toBeGreaterThan(0.3);
		expect(outputMetadata.duration).toBeLessThan(metadata.duration + 0.2);
		expect(progressUpdates.length).toBeGreaterThan(0);
		expect(progressUpdates.at(-1)).toBe(75);
		const encoding = readH264Encoding(editedFile.path);
		expect(encoding.level).toBeLessThanOrEqual(42);
		expect(encoding.timeBase).not.toBe("1/1000000");

		await editedFile.cleanup();
	}, 60000);

	test("renders an edited mp4 without adding an audio track", async () => {
		const metadata = await probeVideo(`file://${TEST_VIDEO_NO_AUDIO}`);

		const editedFile = await renderEditedVideo({
			inputPath: TEST_VIDEO_NO_AUDIO,
			keepRanges: [{ start: 0, end: 0.6 }],
			metadata,
		});
		tempFiles.push(editedFile.path);

		const outputMetadata = await probeVideo(`file://${editedFile.path}`);
		expect(outputMetadata.videoCodec).toBe("h264");
		expect(outputMetadata.audioCodec).toBeNull();
		expect(outputMetadata.duration).toBeGreaterThan(0.2);
		expect(outputMetadata.duration).toBeLessThan(metadata.duration + 0.2);
		const encoding = readH264Encoding(editedFile.path);
		expect(encoding.level).toBeLessThanOrEqual(42);
		expect(encoding.timeBase).not.toBe("1/1000000");

		await editedFile.cleanup();
	}, 60000);
});

function makeVideo(
	name: string,
	{
		size,
		fps,
		color,
		tone,
	}: Record<"size" | "color", string> & {
		fps: number;
		tone: number | null;
	},
) {
	const path = join(tmpdir(), `media-edit-${process.pid}-${name}.mp4`);
	tempFiles.push(path);
	execFileSync("ffmpeg", [
		"-v",
		"error",
		"-y",
		"-f",
		"lavfi",
		"-i",
		`color=c=${color}:s=${size}:r=${fps}:d=3`,
		...(tone === null
			? []
			: ["-f", "lavfi", "-i", `sine=f=${tone}:r=44100:d=3`, "-c:a", "aac"]),
		"-c:v",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		path,
	]);
	return path;
}

function readCenterPixel(path: string, time: number) {
	const [red = 0, green = 0, blue = 0] = execFileSync("ffmpeg", [
		"-v",
		"error",
		"-ss",
		`${time}`,
		"-i",
		path,
		"-frames:v",
		"1",
		"-vf",
		"crop=2:2,scale=1:1",
		"-f",
		"rawvideo",
		"-pix_fmt",
		"rgb24",
		"-",
	]);
	return { red, green, blue };
}

function readLoudness(path: string, start: number, duration: number) {
	const samples = execFileSync("ffmpeg", [
		"-v",
		"error",
		"-ss",
		`${start}`,
		"-t",
		`${duration}`,
		"-i",
		path,
		"-ac",
		"1",
		"-f",
		"s16le",
		"-",
	]);
	let peak = 0;
	for (let offset = 0; offset + 1 < samples.length; offset += 2) {
		peak = Math.max(peak, Math.abs(samples.readInt16LE(offset)));
	}
	return peak;
}

describe("renderComposedVideo integration tests", () => {
	test("joins files of other sizes, frame rates and without sound", async () => {
		const source = makeVideo("source", {
			size: "640x360",
			fps: 30,
			color: "red",
			tone: 440,
		});
		const phone = makeVideo("phone", {
			size: "360x640",
			fps: 25,
			color: "lime",
			tone: 880,
		});
		const silent = makeVideo("silent", {
			size: "800x600",
			fps: 60,
			color: "blue",
			tone: null,
		});
		const load = async (path: string) => ({
			path,
			metadata: await probeVideo(`file://${path}`),
		});

		const output = await renderComposedVideo({
			source: await load(source),
			inserts: [await load(phone), await load(silent)],
			clips: [
				{ insert: null, start: 0, end: 1 },
				{ insert: 0, start: 0.5, end: 1.5 },
				{ insert: null, start: 1, end: 2 },
				{ insert: 1, start: 0, end: 1 },
				{ insert: 1, start: 2, end: 3 },
				{ insert: null, start: 2, end: 3 },
			],
		});
		tempFiles.push(output.path);

		const metadata = await probeVideo(`file://${output.path}`);
		expect(metadata.width).toBe(640);
		expect(metadata.height).toBe(360);
		expect(Math.abs(metadata.duration - 6)).toBeLessThan(0.15);
		expect(metadata.audioCodec).toBe("aac");

		expect(readCenterPixel(output.path, 0.5).red).toBeGreaterThan(200);
		expect(readCenterPixel(output.path, 1.5).green).toBeGreaterThan(200);
		expect(readCenterPixel(output.path, 2.5).red).toBeGreaterThan(200);
		expect(readCenterPixel(output.path, 3.5).blue).toBeGreaterThan(200);
		expect(readCenterPixel(output.path, 5.5).red).toBeGreaterThan(200);

		expect(readLoudness(output.path, 1.2, 0.5)).toBeGreaterThan(1000);
		expect(readLoudness(output.path, 3.3, 1.4)).toBeLessThan(100);
		expect(readLoudness(output.path, 5.3, 0.5)).toBeGreaterThan(1000);

		await output.cleanup();
	}, 60000);

	test("gives a silent source sound when an inserted file has it", async () => {
		const source = await probeVideo(`file://${TEST_VIDEO_NO_AUDIO}`);
		const insert = await probeVideo(`file://${TEST_VIDEO_WITH_AUDIO}`);
		const output = await renderComposedVideo({
			source: { path: TEST_VIDEO_NO_AUDIO, metadata: source },
			inserts: [{ path: TEST_VIDEO_WITH_AUDIO, metadata: insert }],
			clips: [
				{ insert: null, start: 0, end: 0.5 },
				{ insert: 0, start: 0, end: 0.5 },
			],
		});
		tempFiles.push(output.path);
		const metadata = await probeVideo(`file://${output.path}`);
		expect(metadata.audioCodec).toBe("aac");
		expect(Math.abs(metadata.duration - 1)).toBeLessThan(0.15);
		await output.cleanup();
	}, 60000);

	test("refuses a clip whose file was not sent", async () => {
		const metadata = await probeVideo(`file://${TEST_VIDEO_NO_AUDIO}`);
		await expect(
			renderComposedVideo({
				source: { path: TEST_VIDEO_NO_AUDIO, metadata },
				inserts: [],
				clips: [{ insert: 0, start: 0, end: 0.5 }],
			}),
		).rejects.toThrow("Edit plays a file that was not sent");
	});
});
