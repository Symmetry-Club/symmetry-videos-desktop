import type {
	StoredVideoEditSpec,
	VideoEditClip,
	VideoEditRange,
} from "@cap/database/types";
import {
	areEditSpecsEquivalent,
	clampEditTime,
	composeEditSpecs,
	getEditSpecOutputDuration,
	getTimelineKeepRanges,
	normalizeKeepRanges,
	normalizeTimelineState,
	remapCurrentOutputTimeThroughEdit,
	roundEditTime,
	type VideoTimelinePiece,
	type VideoTimelineState,
} from "@/lib/video-edits";

const EPSILON = 0.001;
const MIN_CLIP_DURATION = 0.05;

export function getEditClips(spec: StoredVideoEditSpec): VideoEditClip[] {
	return spec.version === 2
		? spec.clips
		: spec.keepRanges.map((range) => ({ insertId: null, ...range }));
}

function getClipsDuration(clips: readonly VideoEditRange[]) {
	return roundEditTime(
		clips.reduce(
			(total, clip) => total + Math.max(0, clip.end - clip.start),
			0,
		),
	);
}

export function getStoredEditDuration(spec: StoredVideoEditSpec) {
	return spec.version === 2
		? getClipsDuration(spec.clips)
		: getEditSpecOutputDuration(spec);
}

export function createStoredEditSpec(
	clips: readonly VideoEditClip[],
	sourceDuration: number,
): StoredVideoEditSpec {
	const duration = roundEditTime(sourceDuration);
	const merged: VideoEditClip[] = [];
	for (const clip of clips) {
		const limit = clip.insertId === null ? duration : Number.MAX_SAFE_INTEGER;
		const start = roundEditTime(clampEditTime(clip.start, 0, limit));
		const end = roundEditTime(clampEditTime(clip.end, 0, limit));
		if (!(end - start >= MIN_CLIP_DURATION)) continue;
		const previous = merged.at(-1);
		if (
			previous &&
			previous.insertId === clip.insertId &&
			Math.abs(previous.end - start) <= EPSILON
		) {
			previous.end = end;
			continue;
		}
		merged.push({ insertId: clip.insertId, start, end });
	}

	const isCutOfOriginal = merged.every(
		(clip, index) =>
			clip.insertId === null && clip.start >= (merged[index - 1]?.end ?? 0),
	);
	return isCutOfOriginal
		? normalizeKeepRanges(merged, duration)
		: {
				version: 2,
				sourceDuration: duration,
				keepRanges: normalizeKeepRanges(
					merged.filter((clip) => clip.insertId === null),
					duration,
				).keepRanges,
				clips: merged,
			};
}

export function areStoredEditSpecsEquivalent(
	left: StoredVideoEditSpec,
	right: StoredVideoEditSpec,
) {
	if (left.version === 1 && right.version === 1)
		return areEditSpecsEquivalent(left, right);

	const leftClips = getEditClips(left);
	const rightClips = getEditClips(right);
	return (
		Math.abs(left.sourceDuration - right.sourceDuration) <= EPSILON &&
		leftClips.length === rightClips.length &&
		leftClips.every((clip, index) => {
			const other = rightClips[index];
			return (
				other !== undefined &&
				clip.insertId === other.insertId &&
				Math.abs(clip.start - other.start) <= EPSILON &&
				Math.abs(clip.end - other.end) <= EPSILON
			);
		})
	);
}

/**
 * `next` was made on top of the video `previous` renders: its `insertId: null`
 * clips are times in that output. The result is expressed on the original.
 */
export function composeStoredEditSpecs(
	previous: StoredVideoEditSpec,
	next: StoredVideoEditSpec,
): StoredVideoEditSpec {
	if (previous.version === 1 && next.version === 1)
		return composeEditSpecs(previous, next);

	const previousClips = getEditClips(previous);
	const clips = getEditClips(next).flatMap((clip) => {
		if (clip.insertId !== null) return [clip];
		const mapped: VideoEditClip[] = [];
		let outputStart = 0;
		for (const source of previousClips) {
			const outputEnd = outputStart + source.end - source.start;
			const start = Math.max(clip.start, outputStart);
			const end = Math.min(clip.end, outputEnd);
			if (end > start) {
				mapped.push({
					insertId: source.insertId,
					start: source.start + start - outputStart,
					end: source.start + end - outputStart,
				});
			}
			outputStart = outputEnd;
		}
		return mapped;
	});
	return createStoredEditSpec(clips, previous.sourceDuration);
}

/** Where a moment of the current video plays after the edit, or null if cut. */
export function remapOutputTimeThroughStoredEdit(
	outputTime: number | null,
	previous: StoredVideoEditSpec,
	next: StoredVideoEditSpec,
) {
	if (previous.version === 1 && next.version === 1)
		return remapCurrentOutputTimeThroughEdit(outputTime, previous, next);
	if (outputTime === null || !Number.isFinite(outputTime)) return null;

	let elapsed = 0;
	for (const clip of getEditClips(previous)) {
		const duration = clip.end - clip.start;
		if (outputTime <= elapsed + duration + EPSILON) {
			return mapClipTimeToOutputTime(
				clip.insertId,
				clip.start + clampEditTime(outputTime - elapsed, 0, duration),
				next,
			);
		}
		elapsed += duration;
	}
	return null;
}

function mapClipTimeToOutputTime(
	insertId: string | null,
	time: number,
	spec: StoredVideoEditSpec,
) {
	let elapsed = 0;
	for (const clip of getEditClips(spec)) {
		if (
			clip.insertId === insertId &&
			time >= clip.start - EPSILON &&
			time <= clip.end + EPSILON
		) {
			return roundEditTime(
				elapsed + clampEditTime(time - clip.start, 0, clip.end - clip.start),
			);
		}
		elapsed += clip.end - clip.start;
	}
	return null;
}

export function getTimelinePieces(
	state: VideoTimelineState,
): VideoTimelinePiece[] {
	return state.pieces ?? [{ insert: null, start: 0, end: state.duration }];
}

/** The part of a timeline range that falls in each piece, in media time. */
export function mapTimelineRangeToPieces(
	state: VideoTimelineState,
	range: VideoEditRange,
) {
	const mapped: VideoTimelinePiece[] = [];
	let offset = 0;
	for (const piece of getTimelinePieces(state)) {
		const pieceEnd = offset + piece.end - piece.start;
		const start = Math.max(range.start, offset);
		const end = Math.min(range.end, pieceEnd);
		if (end > start) {
			mapped.push({
				insert: piece.insert,
				start: roundEditTime(piece.start + start - offset),
				end: roundEditTime(piece.start + end - offset),
			});
		}
		offset = pieceEnd;
	}
	return mapped;
}

export function mapTimelineTimeToPiece(
	state: VideoTimelineState,
	time: number,
) {
	const pieces = getTimelinePieces(state);
	let offset = 0;
	for (const [index, piece] of pieces.entries()) {
		const duration = piece.end - piece.start;
		if (time < offset + duration || index === pieces.length - 1) {
			return {
				insert: piece.insert,
				time: piece.start + clampEditTime(time - offset, 0, duration),
			};
		}
		offset += duration;
	}
	return { insert: null, time };
}

/** Timeline ranges showing a range of the video being edited. */
export function mapVideoRangeToTimeline(
	state: VideoTimelineState,
	range: VideoEditRange,
) {
	const mapped: VideoEditRange[] = [];
	let offset = 0;
	for (const piece of getTimelinePieces(state)) {
		if (piece.insert === null) {
			const start = Math.max(range.start, piece.start);
			const end = Math.min(range.end, piece.end);
			if (end >= start) {
				mapped.push({
					start: roundEditTime(offset + start - piece.start),
					end: roundEditTime(offset + end - piece.start),
				});
			}
		}
		offset += piece.end - piece.start;
	}
	return mapped;
}

export function getTimelineClips(state: VideoTimelineState): VideoEditClip[] {
	return getTimelineKeepRanges(state).flatMap((range) =>
		mapTimelineRangeToPieces(state, range).map((piece) => ({
			insertId: piece.insert?.id ?? null,
			start: piece.start,
			end: piece.end,
		})),
	);
}

export function getTimelineStoredEditSpec(
	state: VideoTimelineState,
	videoDuration: number,
) {
	return createStoredEditSpec(getTimelineClips(state), videoDuration);
}

/**
 * Puts a whole inserted video at `time`, pushing everything after it later.
 * Cuts, trims and splits already made stay on the footage they were made on.
 */
export function insertTimelineVideo(
	state: VideoTimelineState,
	time: number,
	insert: { id: string; name: string; duration: number },
): VideoTimelineState {
	const current = normalizeTimelineState(state);
	const length = roundEditTime(insert.duration);
	if (!(length >= MIN_CLIP_DURATION) || !Number.isFinite(time)) return state;

	const pieces = getTimelinePieces(current);
	const edges = [
		current.trimStart,
		current.trimEnd,
		...current.splitPoints,
		...current.deletedRanges.flatMap((range) => [range.start, range.end]),
	];
	let offset = 0;
	for (const piece of pieces) {
		edges.push(offset);
		offset = roundEditTime(offset + piece.end - piece.start);
	}
	// A sliver shorter than the shortest clip could not be rendered.
	const requested = roundEditTime(
		clampEditTime(time, current.trimStart, current.trimEnd),
	);
	const at =
		edges.find((edge) => Math.abs(edge - requested) < MIN_CLIP_DURATION) ??
		requested;

	const inserted: VideoTimelinePiece = {
		insert: { id: insert.id, name: insert.name },
		start: 0,
		end: length,
	};
	const nextPieces: VideoTimelinePiece[] = [];
	let isPlaced = false;
	offset = 0;
	for (const piece of pieces) {
		const end = roundEditTime(offset + piece.end - piece.start);
		if (!isPlaced && at < end) {
			isPlaced = true;
			const cut = roundEditTime(piece.start + at - offset);
			if (cut > piece.start) nextPieces.push({ ...piece, end: cut });
			nextPieces.push(inserted, { ...piece, start: cut });
		} else {
			nextPieces.push(piece);
		}
		offset = end;
	}
	if (!isPlaced) nextPieces.push(inserted);

	const shift = (value: number) => roundEditTime(value + length);
	return normalizeTimelineState({
		pieces: nextPieces,
		duration: shift(current.duration),
		trimStart: current.trimStart,
		trimEnd: shift(current.trimEnd),
		splitPoints: [
			...current.splitPoints.filter((point) => point < at),
			at,
			shift(at),
			...current.splitPoints.filter((point) => point > at).map(shift),
		],
		deletedRanges: current.deletedRanges.flatMap((range) => {
			if (range.end <= at) return [range];
			if (range.start >= at)
				return [{ start: shift(range.start), end: shift(range.end) }];
			return [
				{ start: range.start, end: at },
				{ start: shift(at), end: shift(range.end) },
			];
		}),
		selectedSegmentId: null,
	});
}
