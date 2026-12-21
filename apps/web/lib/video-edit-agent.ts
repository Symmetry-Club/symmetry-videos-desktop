import "server-only";

import { db } from "@cap/database";
import { users, videoEdits, videos, videoUploads } from "@cap/database/schema";
import type { VideoEditRange } from "@cap/database/types";
import type { User, Video } from "@cap/web-domain";
import { eq } from "drizzle-orm";
import {
	areStoredEditSpecsEquivalent,
	getEditClips,
	getTimelineStoredEditSpec,
	insertTimelineVideo,
} from "@/lib/video-edit-clips";
import { VideoEditError } from "@/lib/video-edit-error";
import { createEditInsertFromVideo } from "@/lib/video-edit-inserts";
import { getCompletedEdit } from "@/lib/video-edit-operation";
import {
	loadEditableVideo,
	restoreVideoToOriginalAsUser,
	saveVideoEditsAsUser,
} from "@/lib/video-edit-save";
import {
	createIdentityEditSpec,
	createTimelineState,
	deleteTimelineRanges,
} from "@/lib/video-edits";

const MAX_AGENT_CUTS = 200;
const MAX_AGENT_INSERTS = 20;

async function loadOwner(userId: User.UserId) {
	const [user] = await db().select().from(users).where(eq(users.id, userId));
	if (!user) throw new VideoEditError("unauthorized", "Unknown user");
	return user;
}

// Times only mean something on the version they were read from. Asking for it
// back also stops a retried edit from being applied twice.
function getRevision(video: typeof videos.$inferSelect) {
	return getCompletedEdit(video.metadata)?.token ?? "original";
}

export async function getVideoEditState(
	userId: User.UserId,
	videoId: Video.VideoId,
) {
	const [row] = await db()
		.select({
			video: videos,
			phase: videoUploads.phase,
			progress: videoUploads.processingProgress,
			message: videoUploads.processingMessage,
			editSpec: videoEdits.editSpec,
		})
		.from(videos)
		.leftJoin(videoUploads, eq(videos.id, videoUploads.videoId))
		.leftJoin(videoEdits, eq(videos.id, videoEdits.videoId))
		.where(eq(videos.id, videoId));
	if (!row || row.video.ownerId !== userId)
		throw new VideoEditError("not_found", "Video not found among your videos");

	const { video, editSpec } = row;
	const isBusy = Boolean(row.phase || video.metadata?.editProcessing);
	const isEditable =
		!video.isScreenshot &&
		(video.source.type === "desktopMP4" || video.source.type === "webMP4") &&
		(video.duration ?? 0) > 0;
	return {
		id: video.id,
		revision: getRevision(video),
		status: isBusy
			? ("processing" as const)
			: isEditable
				? ("ready" as const)
				: ("not_editable" as const),
		progress: isBusy ? (row.progress ?? 0) : null,
		message: isBusy ? row.message : null,
		durationSeconds: video.duration,
		originalDurationSeconds: editSpec?.sourceDuration ?? video.duration,
		hasEdits: editSpec
			? !areStoredEditSpecsEquivalent(
					editSpec,
					createIdentityEditSpec(editSpec.sourceDuration),
				)
			: false,
		clips: editSpec
			? getEditClips(editSpec).map((clip) => ({
					source:
						clip.insertId === null
							? ("original" as const)
							: ("inserted" as const),
					insertId: clip.insertId,
					start: clip.start,
					end: clip.end,
				}))
			: [],
	};
}

/**
 * One edit, one render. Every time is a second of the video as it plays now,
 * so a cut and an insertion in the same call do not move each other.
 */
export async function editVideoForAgent(
	userId: User.UserId,
	videoId: Video.VideoId,
	input: {
		revision: string;
		cuts?: readonly VideoEditRange[];
		inserts?: readonly { videoId: Video.VideoId; at: number }[];
	},
) {
	const user = await loadOwner(userId);
	const { video } = await loadEditableVideo(user, videoId);
	if (input.revision !== getRevision(video))
		throw new VideoEditError(
			"busy",
			"The video changed since you read it. Read its edit state again.",
		);
	const duration = video.duration ?? 0;
	const cuts = input.cuts ?? [];
	const inserts = input.inserts ?? [];
	if (cuts.length === 0 && inserts.length === 0)
		throw new VideoEditError("invalid", "Give at least one cut or insertion");
	if (cuts.length > MAX_AGENT_CUTS || inserts.length > MAX_AGENT_INSERTS)
		throw new VideoEditError("invalid", "Too many cuts or insertions");
	const outside = (time: number) =>
		!Number.isFinite(time) || time < 0 || time > duration + 0.05;
	if (
		cuts.some(
			(cut) => outside(cut.start) || outside(cut.end) || cut.end <= cut.start,
		)
	)
		throw new VideoEditError(
			"invalid",
			`Cuts must have start before end, between 0 and ${duration} seconds`,
		);
	if (inserts.some((insert) => outside(insert.at)))
		throw new VideoEditError(
			"invalid",
			`Insertions must be between 0 and ${duration} seconds`,
		);

	let state = createTimelineState(duration);
	if (cuts.length > 0) {
		const kept = deleteTimelineRanges(state, cuts);
		if (kept.deletedRanges.length === 0)
			throw new VideoEditError(
				"invalid",
				"The cuts are too short, or would leave nothing to play",
			);
		state = kept;
	}
	// From the last one back, so each time still means what the caller saw.
	const ordered = inserts
		.map((insert, index) => ({ ...insert, index }))
		.sort((a, b) => b.at - a.at || b.index - a.index);
	for (const { videoId: sourceVideoId, at } of ordered) {
		const insert = await createEditInsertFromVideo(video, sourceVideoId);
		state = insertTimelineVideo(state, at, { ...insert, name: "" });
	}
	await saveVideoEditsAsUser(
		user,
		videoId,
		getTimelineStoredEditSpec(state, duration),
	);
	return getVideoEditState(userId, videoId);
}

export async function restoreVideoForAgent(
	userId: User.UserId,
	videoId: Video.VideoId,
) {
	const user = await loadOwner(userId);
	await restoreVideoToOriginalAsUser(user, videoId);
	return getVideoEditState(userId, videoId);
}
