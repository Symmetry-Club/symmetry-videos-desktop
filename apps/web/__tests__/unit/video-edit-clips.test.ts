import type { StoredVideoEditSpec } from "@cap/database/types";
import { describe, expect, it } from "vitest";
import {
	createEditTranscript,
	remapEditTranscriptThroughSpec,
} from "@/lib/edit-transcript";
import {
	areStoredEditSpecsEquivalent,
	composeStoredEditSpecs,
	createStoredEditSpec,
	getStoredEditDuration,
	getTimelineClips,
	getTimelinePieces,
	getTimelineStoredEditSpec,
	insertTimelineVideo,
	mapTimelineTimeToPiece,
	mapVideoRangeToTimeline,
	remapOutputTimeThroughStoredEdit,
} from "@/lib/video-edit-clips";
import {
	createIdentityEditSpec,
	createTimelineHistory,
	createTimelineState,
	deleteTimelineRanges,
	getTimelineDisplaySegments,
	pushTimelineHistory,
	setTimelineTrim,
	splitTimelineAt,
	trimTimelineClipEdge,
	undoTimelineHistory,
} from "@/lib/video-edits";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const original = (start: number, end: number) => ({
	insertId: null,
	start,
	end,
});
const inserted = (insertId: string, start: number, end: number) => ({
	insertId,
	start,
	end,
});
const clip = (id: string, duration: number) => ({ id, name: "Clip", duration });

describe("insertTimelineVideo", () => {
	it("splits the video at the playhead and plays the inserted one there", () => {
		const state = insertTimelineVideo(createTimelineState(12), 5, clip(A, 4));

		expect(state.duration).toBe(16);
		expect(getTimelineClips(state)).toEqual([
			original(0, 5),
			inserted(A, 0, 4),
			original(5, 12),
		]);
		expect(getTimelineDisplaySegments(state)).toHaveLength(3);
	});

	it("inserts at the start and at the end without empty clips", () => {
		const atStart = insertTimelineVideo(createTimelineState(12), 0, clip(A, 4));
		const both = insertTimelineVideo(atStart, 16, clip(B, 2));

		expect(getTimelineClips(both)).toEqual([
			inserted(A, 0, 4),
			original(0, 12),
			inserted(B, 0, 2),
		]);
	});

	it("snaps to the edge when the playhead is a hair away from it", () => {
		const state = insertTimelineVideo(
			createTimelineState(12),
			11.98,
			clip(A, 4),
		);

		expect(getTimelineClips(state)).toEqual([
			original(0, 12),
			inserted(A, 0, 4),
		]);
	});

	it("keeps earlier cuts and trims on the footage they were made on", () => {
		let state = createTimelineState(20);
		state = deleteTimelineRanges(state, [
			{ start: 2, end: 4 },
			{ start: 10, end: 12 },
		]);
		state = setTimelineTrim(state, 1, 18);
		state = insertTimelineVideo(state, 6, clip(A, 3));

		expect(getTimelineClips(state)).toEqual([
			original(1, 2),
			original(4, 6),
			inserted(A, 0, 3),
			original(6, 10),
			original(12, 18),
		]);
	});

	it("inserts at the end of a trimmed video, not of the footage", () => {
		const state = insertTimelineVideo(
			setTimelineTrim(createTimelineState(20), 0, 8),
			8,
			clip(A, 3),
		);

		expect(getTimelineClips(state)).toEqual([
			original(0, 8),
			inserted(A, 0, 3),
		]);
	});

	it("is split and cut like any other footage, and undone", () => {
		const initial = createTimelineState(12);
		let state = insertTimelineVideo(initial, 5, clip(A, 4));
		state = splitTimelineAt(state, 7);
		state = deleteTimelineRanges(state, [{ start: 7, end: 10 }]);

		expect(getTimelineClips(state)).toEqual([
			original(0, 5),
			inserted(A, 0, 2),
			original(6, 12),
		]);

		const history = undoTimelineHistory(
			pushTimelineHistory(createTimelineHistory(initial), state),
		);
		expect(history.entries[history.index]).toEqual(initial);
	});

	it("never grows a clip into the footage of another video", () => {
		let state = deleteTimelineRanges(createTimelineState(12), [
			{ start: 3, end: 5 },
		]);
		state = insertTimelineVideo(state, 5, clip(A, 4));
		const [before, insertedClip, after] = getTimelineDisplaySegments(state);
		if (!before || !insertedClip || !after)
			throw new Error("Expected three clips");

		const drag = (id: string, edge: "start" | "end", time: number) =>
			getTimelineClips(trimTimelineClipEdge(state, id, edge, time));

		expect(drag(insertedClip.id, "start", 4)).toEqual(getTimelineClips(state));
		expect(drag(before.id, "end", 20)).toEqual([
			original(0, 5),
			inserted(A, 0, 4),
			original(5, 12),
		]);
	});

	it("inserts one video inside another", () => {
		const state = insertTimelineVideo(
			insertTimelineVideo(createTimelineState(10), 5, clip(A, 4)),
			7,
			clip(B, 1),
		);

		expect(getTimelineClips(state)).toEqual([
			original(0, 5),
			inserted(A, 0, 2),
			inserted(B, 0, 1),
			inserted(A, 2, 4),
			original(5, 10),
		]);
	});

	it("ignores a video without a usable length", () => {
		const state = createTimelineState(10);
		expect(insertTimelineVideo(state, 5, clip(A, 0))).toBe(state);
		expect(insertTimelineVideo(state, 5, clip(A, Number.NaN))).toBe(state);
	});

	it("maps times between the timeline and each file", () => {
		const state = insertTimelineVideo(createTimelineState(12), 5, clip(A, 4));

		expect(getTimelinePieces(state)).toHaveLength(3);
		expect(mapTimelineTimeToPiece(state, 6)).toEqual({
			insert: { id: A, name: "Clip" },
			time: 1,
		});
		expect(mapTimelineTimeToPiece(state, 10)).toEqual({
			insert: null,
			time: 6,
		});
		expect(mapVideoRangeToTimeline(state, { start: 4, end: 6 })).toEqual([
			{ start: 4, end: 5 },
			{ start: 9, end: 10 },
		]);
	});
});

describe("stored edit specs", () => {
	it("stays a plain cut when nothing is inserted", () => {
		const state = deleteTimelineRanges(createTimelineState(10), [
			{ start: 2, end: 4 },
		]);
		expect(getTimelineStoredEditSpec(state, 10)).toEqual({
			version: 1,
			sourceDuration: 10,
			keepRanges: [
				{ start: 0, end: 2 },
				{ start: 4, end: 10 },
			],
		});
	});

	it("becomes a plain cut again once the inserted video is deleted", () => {
		const state = deleteTimelineRanges(
			insertTimelineVideo(createTimelineState(10), 5, clip(A, 4)),
			[{ start: 5, end: 9 }],
		);
		expect(
			areStoredEditSpecsEquivalent(
				getTimelineStoredEditSpec(state, 10),
				createIdentityEditSpec(10),
			),
		).toBe(true);
	});

	it("drops slivers and holds the original to its own length", () => {
		expect(
			createStoredEditSpec(
				[original(0, 0.02), inserted(A, 0, 4), original(5, 99)],
				10,
			),
		).toEqual({
			version: 2,
			sourceDuration: 10,
			keepRanges: [{ start: 5, end: 10 }],
			clips: [inserted(A, 0, 4), original(5, 10)],
		});
	});

	it("applies a second edit on top of a video that already has one", () => {
		const previous = createStoredEditSpec(
			[original(0, 5), inserted(A, 0, 4), original(5, 12)],
			12,
		);
		const next = createStoredEditSpec(
			[original(0, 6), inserted(B, 0, 2), original(8, 16)],
			getStoredEditDuration(previous),
		);

		expect(composeStoredEditSpecs(previous, next)).toEqual({
			version: 2,
			sourceDuration: 12,
			keepRanges: [{ start: 0, end: 12 }],
			clips: [
				original(0, 5),
				inserted(A, 0, 1),
				inserted(B, 0, 2),
				inserted(A, 3, 4),
				original(5, 12),
			],
		});
	});

	it("moves comments with the moment they were left on", () => {
		const before = createIdentityEditSpec(12);
		const after: StoredVideoEditSpec = createStoredEditSpec(
			[original(0, 5), inserted(A, 0, 4), original(6, 12)],
			12,
		);

		expect(remapOutputTimeThroughStoredEdit(3, before, after)).toBe(3);
		expect(remapOutputTimeThroughStoredEdit(8, before, after)).toBe(11);
		expect(remapOutputTimeThroughStoredEdit(5.5, before, after)).toBeNull();
		expect(remapOutputTimeThroughStoredEdit(null, before, after)).toBeNull();
		expect(remapOutputTimeThroughStoredEdit(11, after, before)).toBe(8);
		expect(remapOutputTimeThroughStoredEdit(6, after, before)).toBeNull();
	});

	it("moves the words after an inserted video", () => {
		const transcript = createEditTranscript(
			{
				words: [
					{ text: "before", start: 1000, end: 1500 },
					{ text: "after", start: 6000, end: 6500 },
				],
			},
			10_000,
		);
		const remapped = remapEditTranscriptThroughSpec(
			transcript,
			createStoredEditSpec(
				[original(0, 5), inserted(A, 0, 4), original(5, 10)],
				10,
			),
		);

		expect(remapped.durationMs).toBe(14_000);
		expect(
			remapped.words.map(({ text, startMs, endMs }) => [text, startMs, endMs]),
		).toEqual([
			["before", 1000, 1500],
			["after", 10_000, 10_500],
		]);
	});
});
