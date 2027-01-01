import { describe, expect, it } from "vitest";
import {
	areEditSpecsEquivalent,
	areTimelineStatesEquivalent,
	composeEditSpecs,
	createIdentityEditSpec,
	createTimelineHistory,
	createTimelineState,
	deleteSelectedTimelineSegment,
	deleteTimelineRanges,
	dragTimelineDisplaySplitPoint,
	findNextPlayableTime,
	findNextPlayableTimeInRanges,
	findPlayableRangeIndex,
	getTimelineDisplaySegments,
	getTimelineDisplaySplitPoints,
	getTimelineKeepRanges,
	getTimelineRemovedRanges,
	getTimelineSegments,
	mapOutputTimeToSourceTime,
	mapSourceTimeToOutputTime,
	normalizeKeepRanges,
	pushTimelineHistory,
	redoTimelineHistory,
	remapCurrentOutputTimeThroughEdit,
	removeSplitPoint,
	removeTimelineDisplaySplitPoint,
	selectTimelineSegment,
	splitTimelineAt,
	trimTimelineClipEdge,
	undoTimelineHistory,
} from "@/lib/video-edits";

describe("video edit specs", () => {
	it("normalizes keep ranges", () => {
		const spec = normalizeKeepRanges(
			[
				{ start: 8, end: 12 },
				{ start: 2, end: 4 },
				{ start: 3.5, end: 5 },
				{ start: Number.NaN, end: 0.01 },
			],
			10,
		);

		expect(spec).toEqual({
			version: 1,
			sourceDuration: 10,
			keepRanges: [
				{ start: 2, end: 5 },
				{ start: 8, end: 10 },
			],
		});
	});

	it("maps source and output timestamps", () => {
		const spec = normalizeKeepRanges(
			[
				{ start: 1, end: 3 },
				{ start: 5, end: 8 },
			],
			10,
		);

		expect(mapSourceTimeToOutputTime(2, spec)).toBe(1);
		expect(mapSourceTimeToOutputTime(4, spec)).toBeNull();
		expect(mapOutputTimeToSourceTime(3, spec)).toBe(6);
	});

	it("composes repeated edits through the retained source", () => {
		const previousSpec = normalizeKeepRanges(
			[
				{ start: 0, end: 4 },
				{ start: 6, end: 10 },
			],
			10,
		);
		const nextOutputSpec = normalizeKeepRanges([{ start: 1, end: 6 }], 8);
		const composed = composeEditSpecs(previousSpec, nextOutputSpec);

		expect(composed.keepRanges).toEqual([
			{ start: 1, end: 4 },
			{ start: 6, end: 8 },
		]);
		expect(remapCurrentOutputTimeThroughEdit(5, previousSpec, composed)).toBe(
			4,
		);
		expect(
			remapCurrentOutputTimeThroughEdit(7, previousSpec, composed),
		).toBeNull();
	});

	it("creates an identity edit spec", () => {
		expect(createIdentityEditSpec(4.2)).toEqual({
			version: 1,
			sourceDuration: 4.2,
			keepRanges: [{ start: 0, end: 4.2 }],
		});
	});

	it("detects normalized no-op edit specs", () => {
		expect(
			areEditSpecsEquivalent(
				{
					version: 1,
					sourceDuration: 10,
					keepRanges: [{ start: 0, end: 10 }],
				},
				{
					version: 1,
					sourceDuration: 10,
					keepRanges: [
						{ start: 0, end: 4 },
						{ start: 4, end: 10 },
					],
				},
			),
		).toBe(true);

		expect(
			areEditSpecsEquivalent(
				createIdentityEditSpec(10),
				normalizeKeepRanges([{ start: 1, end: 10 }], 10),
			),
		).toBe(false);
	});
});

describe("timeline editing", () => {
	it("deletes transcript ranges as one normalized timeline change", () => {
		const nextState = deleteTimelineRanges(createTimelineState(10), [
			{ start: 1.02, end: 1.35 },
			{ start: 4.1, end: 4.4 },
			{ start: 4.35, end: 4.7 },
		]);

		expect(getTimelineKeepRanges(nextState)).toEqual([
			{ start: 0, end: 1.02 },
			{ start: 1.35, end: 4.1 },
			{ start: 4.7, end: 10 },
		]);
		expect(nextState.splitPoints).toEqual([1.02, 1.35, 4.1, 4.7]);
	});

	it("does not allow transcript deletion to remove all playable video", () => {
		const state = createTimelineState(10);
		expect(deleteTimelineRanges(state, [{ start: 0, end: 10 }])).toEqual(state);
	});

	it("stores a batch transcript deletion as one undoable history entry", () => {
		const initialState = createTimelineState(10);
		const history = createTimelineHistory(initialState);
		const deleted = deleteTimelineRanges(initialState, [
			{ start: 1, end: 1.3 },
			{ start: 3, end: 3.4 },
		]);
		const changedHistory = pushTimelineHistory(history, deleted);

		expect(changedHistory.entries).toHaveLength(2);
		expect(
			getTimelineKeepRanges(changedHistory.entries[1] ?? initialState),
		).toEqual([
			{ start: 0, end: 1 },
			{ start: 1.3, end: 3 },
			{ start: 3.4, end: 10 },
		]);
		expect(undoTimelineHistory(changedHistory).index).toBe(0);
	});

	it("splits, selects, and deletes a segment", () => {
		const splitState = splitTimelineAt(createTimelineState(10), 4);
		const firstSegment = getTimelineSegments(splitState)[0];
		expect(firstSegment).toBeDefined();

		const selected = selectTimelineSegment(splitState, firstSegment?.id ?? "");
		const deleted = deleteSelectedTimelineSegment(selected);

		expect(getTimelineKeepRanges(deleted)).toEqual([{ start: 4, end: 10 }]);
	});

	it("leaves a deleted segment in its place as a gap", () => {
		const splitState = splitTimelineAt(
			splitTimelineAt(createTimelineState(10), 3),
			7,
		);
		const middleSegment = getTimelineSegments(splitState)[1];
		expect(middleSegment).toBeDefined();
		if (!middleSegment) throw new Error("Expected middle segment");

		const deleted = deleteSelectedTimelineSegment(
			selectTimelineSegment(splitState, middleSegment.id),
		);

		expect(getTimelineKeepRanges(deleted)).toEqual([
			{ start: 0, end: 3 },
			{ start: 7, end: 10 },
		]);
		expect(getTimelineRemovedRanges(deleted)).toEqual([{ start: 3, end: 7 }]);
		expect(
			getTimelineDisplaySegments(deleted).map(({ start, end }) => ({
				start,
				end,
			})),
		).toEqual([
			{ start: 0, end: 3 },
			{ start: 7, end: 10 },
		]);
		expect(
			getTimelineDisplaySplitPoints(deleted).map(
				({ time, sourceTimes, splitIndices }) => ({
					time,
					sourceTimes,
					splitIndices,
				}),
			),
		).toEqual([{ time: 5, sourceTimes: [3, 7], splitIndices: [0, 1] }]);
	});

	it("keeps every clip and split where it is across trimmed deletions", () => {
		const state = {
			...createTimelineState(20),
			trimStart: 2,
			trimEnd: 18,
			splitPoints: [17, 14, 12, 10, 9, 8, 7, 6, 4, 3],
			deletedRanges: [
				{ start: 17, end: 19 },
				{ start: 10, end: 12 },
				{ start: 6, end: 8 },
				{ start: 1, end: 3 },
			],
			selectedSegmentId: "8:9",
		};

		expect(
			getTimelineDisplaySegments(state).map(({ start, end, selected }) => ({
				start,
				end,
				selected,
			})),
		).toEqual([
			{ start: 3, end: 4, selected: false },
			{ start: 4, end: 6, selected: false },
			{ start: 8, end: 9, selected: true },
			{ start: 9, end: 10, selected: false },
			{ start: 12, end: 14, selected: false },
			{ start: 14, end: 17, selected: false },
		]);
		expect(getTimelineRemovedRanges(state)).toEqual([
			{ start: 0, end: 3 },
			{ start: 6, end: 8 },
			{ start: 10, end: 12 },
			{ start: 17, end: 20 },
		]);
		expect(
			getTimelineDisplaySplitPoints(state).map(
				({ time, sourceTimes, splitIndices }) => ({
					time,
					sourceTimes,
					splitIndices,
				}),
			),
		).toEqual([
			{ time: 4, sourceTimes: [4], splitIndices: [1] },
			{ time: 7, sourceTimes: [6, 8], splitIndices: [2, 3] },
			{ time: 9, sourceTimes: [9], splitIndices: [4] },
			{ time: 11, sourceTimes: [10, 12], splitIndices: [5, 6] },
			{ time: 14, sourceTimes: [14], splitIndices: [7] },
		]);
	});

	it("retains nearby split indices when a subminimum segment is omitted", () => {
		const state = {
			...createTimelineState(10),
			splitPoints: [1, 1.001, 2, 3, 7, 8],
			deletedRanges: [{ start: 3, end: 7 }],
		};

		expect(
			getTimelineDisplaySplitPoints(state).map(
				({ time, sourceTimes, splitIndices }) => ({
					time,
					sourceTimes,
					splitIndices,
				}),
			),
		).toEqual([
			{ time: 1, sourceTimes: [1], splitIndices: [0, 1] },
			{ time: 2, sourceTimes: [2], splitIndices: [2] },
			{ time: 5, sourceTimes: [3, 7], splitIndices: [3, 4] },
			{ time: 8, sourceTimes: [8], splitIndices: [5] },
		]);
	});

	it("removes a collapsed display split by restoring the deleted segment", () => {
		const splitState = splitTimelineAt(
			splitTimelineAt(createTimelineState(10), 3),
			7,
		);
		const middleSegment = getTimelineSegments(splitState)[1];
		expect(middleSegment).toBeDefined();
		if (!middleSegment) throw new Error("Expected middle segment");

		const deleted = deleteSelectedTimelineSegment(
			selectTimelineSegment(splitState, middleSegment.id),
		);
		const restored = removeTimelineDisplaySplitPoint(deleted, 0);

		expect(getTimelineKeepRanges(restored)).toEqual([{ start: 0, end: 10 }]);
		expect(getTimelineDisplaySplitPoints(restored)).toEqual([]);
	});

	it("drags a collapsed display split to shrink either adjacent clip", () => {
		const splitState = splitTimelineAt(
			splitTimelineAt(createTimelineState(10), 3),
			7,
		);
		const middleSegment = getTimelineSegments(splitState)[1];
		expect(middleSegment).toBeDefined();
		if (!middleSegment) throw new Error("Expected middle segment");

		const deleted = deleteSelectedTimelineSegment(
			selectTimelineSegment(splitState, middleSegment.id),
		);
		const leftShrunk = dragTimelineDisplaySplitPoint(deleted, 0, "center", 2);
		const rightShrunk = dragTimelineDisplaySplitPoint(deleted, 0, "center", 8);

		expect(getTimelineKeepRanges(leftShrunk)).toEqual([
			{ start: 0, end: 2 },
			{ start: 7, end: 10 },
		]);
		expect(getTimelineDisplaySplitPoints(leftShrunk)[0]?.sourceTimes).toEqual([
			2, 7,
		]);
		expect(getTimelineKeepRanges(rightShrunk)).toEqual([
			{ start: 0, end: 3 },
			{ start: 8, end: 10 },
		]);
		expect(getTimelineDisplaySplitPoints(rightShrunk)[0]?.sourceTimes).toEqual([
			3, 8,
		]);
	});

	it("restores a deleted segment when removing its split boundary", () => {
		const splitState = splitTimelineAt(
			splitTimelineAt(createTimelineState(10), 3),
			7,
		);
		const middleSegment = getTimelineSegments(splitState)[1];
		expect(middleSegment).toBeDefined();
		if (!middleSegment) throw new Error("Expected middle segment");

		const deleted = deleteSelectedTimelineSegment(
			selectTimelineSegment(splitState, middleSegment.id),
		);
		expect(getTimelineKeepRanges(deleted)).toEqual([
			{ start: 0, end: 3 },
			{ start: 7, end: 10 },
		]);

		const afterFirstSplitRemoved = removeSplitPoint(deleted, 0);
		expect(
			getTimelineSegments(afterFirstSplitRemoved).map(
				({ start, end, deleted }) => ({
					start,
					end,
					deleted,
				}),
			),
		).toEqual([
			{ start: 0, end: 7, deleted: false },
			{ start: 7, end: 10, deleted: false },
		]);

		const afterSecondSplitRemoved = removeSplitPoint(afterFirstSplitRemoved, 0);
		expect(
			getTimelineSegments(afterSecondSplitRemoved).map(
				({ start, end, deleted }) => ({
					start,
					end,
					deleted,
				}),
			),
		).toEqual([{ start: 0, end: 10, deleted: false }]);
		expect(getTimelineKeepRanges(afterSecondSplitRemoved)).toEqual([
			{ start: 0, end: 10 },
		]);
	});

	it("trims an inner clip from either edge without touching its neighbours", () => {
		const splitState = splitTimelineAt(createTimelineState(10), 4);
		const [firstClip, secondClip] = getTimelineDisplaySegments(splitState);
		if (!firstClip || !secondClip) throw new Error("Expected two clips");

		const secondTrimmedLeft = trimTimelineClipEdge(
			splitState,
			secondClip.id,
			"start",
			6,
		);
		expect(getTimelineKeepRanges(secondTrimmedLeft)).toEqual([
			{ start: 0, end: 4 },
			{ start: 6, end: 10 },
		]);

		const firstTrimmedRight = trimTimelineClipEdge(
			splitState,
			firstClip.id,
			"end",
			3,
		);
		expect(getTimelineKeepRanges(firstTrimmedRight)).toEqual([
			{ start: 0, end: 3 },
			{ start: 4, end: 10 },
		]);
	});

	it("never lets a clip edge carve into the adjacent clip", () => {
		const splitState = splitTimelineAt(createTimelineState(10), 4);
		const [firstClip, secondClip] = getTimelineDisplaySegments(splitState);
		if (!firstClip || !secondClip) throw new Error("Expected two clips");

		// First clip's right edge dragged past its own end stops at the boundary.
		expect(
			getTimelineKeepRanges(
				trimTimelineClipEdge(splitState, firstClip.id, "end", 8),
			),
		).toEqual([{ start: 0, end: 10 }]);

		// Second clip's left edge dragged before its own start stops at the boundary.
		expect(
			getTimelineKeepRanges(
				trimTimelineClipEdge(splitState, secondClip.id, "start", 1),
			),
		).toEqual([{ start: 0, end: 10 }]);
	});

	it("brings removed footage back when an edge is dragged outwards", () => {
		const split = splitTimelineAt(createTimelineState(10), 4);
		const drag = (
			state: typeof split,
			index: number,
			edge: "start" | "end",
			time: number,
		) =>
			trimTimelineClipEdge(
				state,
				getTimelineDisplaySegments(state)[index]?.id ?? "",
				edge,
				time,
			);

		const bothSides = drag(drag(split, 1, "start", 7), 0, "end", 2);
		expect(getTimelineRemovedRanges(bothSides)).toEqual([{ start: 2, end: 7 }]);

		const partlyBack = drag(bothSides, 1, "start", 5);
		expect(getTimelineRemovedRanges(partlyBack)).toEqual([
			{ start: 2, end: 5 },
		]);

		const closed = drag(partlyBack, 1, "start", 0);
		expect(getTimelineRemovedRanges(closed)).toEqual([]);
		expect(
			getTimelineDisplaySegments(closed).map(({ start, end }) => [start, end]),
		).toEqual([
			[0, 2],
			[2, 10],
		]);
		expect(drag(closed, 1, "start", 2)).toEqual(closed);
	});

	it("brings back a deleted first or last clip from the outer edge", () => {
		const split = splitTimelineAt(createTimelineState(10), 4);
		const withoutClip = (index: number) =>
			deleteSelectedTimelineSegment(
				selectTimelineSegment(
					split,
					getTimelineSegments(split)[index]?.id ?? "",
				),
			);
		const dragOnlyClip = (
			state: typeof split,
			edge: "start" | "end",
			time: number,
		) =>
			getTimelineKeepRanges(
				trimTimelineClipEdge(
					state,
					getTimelineDisplaySegments(state)[0]?.id ?? "",
					edge,
					time,
				),
			);

		expect(dragOnlyClip(withoutClip(0), "start", 1)).toEqual([
			{ start: 1, end: 10 },
		]);
		expect(dragOnlyClip(withoutClip(0), "start", 6)).toEqual([
			{ start: 6, end: 10 },
		]);
		expect(dragOnlyClip(withoutClip(1), "end", 9)).toEqual([
			{ start: 0, end: 9 },
		]);
	});

	it("moves the global in/out point from the outermost clip edges", () => {
		const splitState = splitTimelineAt(createTimelineState(10), 4);
		const [firstClip, secondClip] = getTimelineDisplaySegments(splitState);
		if (!firstClip || !secondClip) throw new Error("Expected two clips");

		expect(
			getTimelineKeepRanges(
				trimTimelineClipEdge(splitState, firstClip.id, "start", 2),
			),
		).toEqual([{ start: 2, end: 10 }]);
		expect(
			getTimelineKeepRanges(
				trimTimelineClipEdge(splitState, secondClip.id, "end", 8),
			),
		).toEqual([{ start: 0, end: 8 }]);
	});

	it("tracks undo and redo state", () => {
		const initial = createTimelineState(10);
		const history = createTimelineHistory(initial);
		const nextHistory = pushTimelineHistory(
			history,
			splitTimelineAt(initial, 5),
		);
		const undone = undoTimelineHistory(nextHistory);
		const redone = redoTimelineHistory(undone);

		expect(
			getTimelineSegments(undone.entries[undone.index] ?? initial),
		).toHaveLength(1);
		expect(
			getTimelineSegments(redone.entries[redone.index] ?? initial),
		).toHaveLength(2);
	});

	it("detects timeline draft changes independently from output changes", () => {
		const initial = createTimelineState(10);
		const split = splitTimelineAt(initial, 5);
		const initialSegment = getTimelineSegments(initial)[0];
		expect(initialSegment).toBeDefined();
		if (!initialSegment) throw new Error("Expected initial segment");
		const selected = selectTimelineSegment(initial, initialSegment.id);

		expect(areTimelineStatesEquivalent(initial, split)).toBe(false);
		expect(areTimelineStatesEquivalent(initial, selected)).toBe(true);
		expect(
			areEditSpecsEquivalent(
				normalizeKeepRanges(getTimelineKeepRanges(initial), initial.duration),
				normalizeKeepRanges(getTimelineKeepRanges(split), split.duration),
			),
		).toBe(true);
	});

	it("finds preview skip targets", () => {
		const spec = normalizeKeepRanges(
			[
				{ start: 0, end: 2 },
				{ start: 5, end: 8 },
			],
			10,
		);

		expect(findNextPlayableTime(1, spec)).toBe(1);
		expect(findNextPlayableTime(3, spec)).toBe(5);
		expect(findNextPlayableTime(8.1, spec)).toBeNull();
	});

	it("finds preview skip targets in normalized ranges without rescanning them", () => {
		const ranges = Array.from({ length: 1000 }, (_, index) => ({
			start: index * 2,
			end: index * 2 + 1,
		}));

		expect(findNextPlayableTimeInRanges(998.5, ranges)).toBe(998.5);
		expect(findNextPlayableTimeInRanges(999, ranges)).toBe(1000);
		expect(findNextPlayableTimeInRanges(1999, ranges)).toBeNull();
		expect(findNextPlayableTimeInRanges(Number.NaN, ranges)).toBeNull();
		expect(findPlayableRangeIndex(998.5, ranges)).toBe(499);
		expect(findPlayableRangeIndex(999, ranges)).toBe(-1);
	});
});
