import { isEditInsertId } from "@/lib/video-edit-processing";
import type { VideoTimelinePiece, VideoTimelineState } from "@/lib/video-edits";
import { normalizeTimelineState, roundEditTime } from "@/lib/video-edits";

export type TimelineDraftStorage = Pick<
	Storage,
	"getItem" | "removeItem" | "setItem"
>;

const TIMELINE_DRAFT_VERSION = 1;

type StoredTimelineDraft = {
	version: typeof TIMELINE_DRAFT_VERSION;
	duration: number;
	state: VideoTimelineState;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isFiniteNumberValue(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isStoredEditRange(value: unknown) {
	return (
		isRecord(value) &&
		isFiniteNumberValue(value.start) &&
		isFiniteNumberValue(value.end)
	);
}

function isStoredPiece(value: unknown): value is VideoTimelinePiece {
	return (
		isStoredEditRange(value) &&
		isRecord(value) &&
		(value.insert === null ||
			(isRecord(value.insert) &&
				typeof value.insert.id === "string" &&
				isEditInsertId(value.insert.id) &&
				typeof value.insert.name === "string"))
	);
}

// Without insertions the timeline is as long as the video; with them, as long
// as its pieces.
function getDraftDuration(state: VideoTimelineState, videoDuration: number) {
	return state.pieces
		? roundEditTime(
				state.pieces.reduce(
					(total, piece) => total + piece.end - piece.start,
					0,
				),
			)
		: videoDuration;
}

function isStoredTimelineState(value: unknown): value is VideoTimelineState {
	return (
		isRecord(value) &&
		(value.pieces === undefined ||
			(Array.isArray(value.pieces) && value.pieces.every(isStoredPiece))) &&
		isFiniteNumberValue(value.duration) &&
		isFiniteNumberValue(value.trimStart) &&
		isFiniteNumberValue(value.trimEnd) &&
		Array.isArray(value.splitPoints) &&
		value.splitPoints.every(isFiniteNumberValue) &&
		Array.isArray(value.deletedRanges) &&
		value.deletedRanges.every(isStoredEditRange) &&
		(value.selectedSegmentId === null ||
			typeof value.selectedSegmentId === "string")
	);
}

export function getTimelineDraftKey(videoId: string) {
	return `cap:edit-timeline-draft:${videoId}`;
}

export function getTimelineDraftStorage(): TimelineDraftStorage | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

export function serializeTimelineDraft(
	duration: number,
	state: VideoTimelineState,
) {
	const draft: StoredTimelineDraft = {
		version: TIMELINE_DRAFT_VERSION,
		duration,
		state: normalizeTimelineState({
			...state,
			duration: getDraftDuration(state, duration),
		}),
	};
	return JSON.stringify(draft);
}

export function parseTimelineDraft(raw: string | null, duration: number) {
	if (!raw) return null;

	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			!isRecord(parsed) ||
			parsed.version !== TIMELINE_DRAFT_VERSION ||
			!isFiniteNumberValue(parsed.duration) ||
			Math.abs(parsed.duration - duration) > 0.01 ||
			!isStoredTimelineState(parsed.state)
		) {
			return null;
		}
		return normalizeTimelineState({
			...parsed.state,
			duration: getDraftDuration(parsed.state, duration),
		});
	} catch {
		return null;
	}
}

export function readTimelineDraft(
	storage: TimelineDraftStorage,
	storageKey: string,
	duration: number,
) {
	try {
		return parseTimelineDraft(storage.getItem(storageKey), duration);
	} catch {
		return null;
	}
}

export function writeTimelineDraft(
	storage: TimelineDraftStorage,
	storageKey: string,
	duration: number,
	state: VideoTimelineState,
) {
	try {
		storage.setItem(storageKey, serializeTimelineDraft(duration, state));
	} catch {
		return;
	}
}

export function clearTimelineDraft(
	storage: TimelineDraftStorage,
	storageKey: string,
) {
	try {
		storage.removeItem(storageKey);
	} catch {
		return;
	}
}
