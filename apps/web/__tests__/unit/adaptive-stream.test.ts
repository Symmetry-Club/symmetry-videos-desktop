import { describe, expect, it } from "vitest";
import {
	type AdaptiveRendition,
	masterPlaylist,
	measureBandwidth,
	parseAdaptiveIndex,
	renditionPlaylist,
} from "@/lib/adaptive-stream";

const rendition = (overrides: Partial<AdaptiveRendition> = {}) => ({
	name: "low",
	file: "low.mp4",
	width: 1110,
	height: 720,
	codecs: "avc1.64001f,mp4a.40.2",
	init: Buffer.from("abcd").toString("base64"),
	durations: [2, 2, 2, 1],
	sizes: [100, 200, 300, 50],
	...overrides,
});

const index = (overrides: Record<string, unknown> = {}) => ({
	version: 1,
	source: { key: "owner/video/result.mp4", etag: '"etag"' },
	folder: "abc123",
	renditions: [rendition()],
	...overrides,
});

describe("adaptive stream", () => {
	it("reads the byte ranges one after another, from the end of the init segment", () => {
		const playlist = renditionPlaylist(
			{
				...rendition(),
				url: "https://storage.test/low.mp4?X-Amz-Signature=1",
			},
			"blob:init",
		);
		expect(playlist.match(/#EXT-X-BYTERANGE:.*/g)).toEqual([
			"#EXT-X-BYTERANGE:100@4",
			"#EXT-X-BYTERANGE:200@104",
			"#EXT-X-BYTERANGE:300@304",
			"#EXT-X-BYTERANGE:50@604",
		]);
		expect(playlist).toContain('URI="blob:init"');
		expect(playlist.trimEnd().endsWith("#EXT-X-ENDLIST")).toBe(true);
	});

	it("announces the sustained peak and the average of each rendition", () => {
		expect(measureBandwidth(rendition())).toEqual({ average: 743, peak: 880 });
		const master = masterPlaylist(
			{ renditions: [{ ...rendition(), url: "https://storage.test/low.mp4" }] },
			(item) => `blob:${item.name}`,
		);
		expect(master).toContain("BANDWIDTH=880,AVERAGE-BANDWIDTH=743");
		expect(master).toContain("RESOLUTION=1110x720");
		expect(master).toContain("\nblob:low\n");
	});

	it("accepts only a complete index", () => {
		expect(parseAdaptiveIndex(JSON.stringify(index()))).toEqual(index());
		for (const broken of [
			"not json",
			"null",
			JSON.stringify(index({ version: 2 })),
			JSON.stringify(index({ renditions: [] })),
			JSON.stringify(index({ source: { key: "x" } })),
			JSON.stringify(index({ folder: "../other" })),
			JSON.stringify(index({ renditions: [rendition({ sizes: [1] })] })),
			JSON.stringify(
				index({ renditions: [rendition({ file: "../../secret.mp4" })] }),
			),
			JSON.stringify(
				index({ renditions: [rendition({ init: 'x"\n#EXT-X-KEY' })] }),
			),
		])
			expect(parseAdaptiveIndex(broken)).toBeNull();
	});
});
