"use server";

import { getCurrentUser } from "@cap/database/auth/session";
import type { Video } from "@cap/web-domain";
import { VideoEditError } from "@/lib/video-edit-error";
import {
	createEditInsertFromVideo,
	createEditInsertUpload,
	type EditInsert,
	listInsertableVideos,
	readEditInsert,
} from "@/lib/video-edit-inserts";
import { loadEditableVideo } from "@/lib/video-edit-save";

type ActionResult<T> =
	| { success: true; value: T }
	| { success: false; error: string };

// Thrown messages are hidden from the browser in production.
async function runForOwner<T>(
	videoId: Video.VideoId,
	run: (
		video: Awaited<ReturnType<typeof loadEditableVideo>>["video"],
	) => Promise<T>,
): Promise<ActionResult<T>> {
	const user = await getCurrentUser();
	if (!user) return { success: false, error: "Sign in to edit this video" };
	try {
		const { video } = await loadEditableVideo(user, videoId);
		return { success: true, value: await run(video) };
	} catch (error) {
		if (error instanceof VideoEditError)
			return { success: false, error: error.message };
		console.error("[edit-inserts] Failed", error);
		return { success: false, error: "The video could not be inserted" };
	}
}

export async function startInsertUpload(
	videoId: Video.VideoId,
	file: { size: number; contentType: string },
) {
	return runForOwner(videoId, (video) => createEditInsertUpload(video, file));
}

export async function finishInsertUpload(
	videoId: Video.VideoId,
	insertId: string,
): Promise<ActionResult<EditInsert>> {
	return runForOwner(videoId, (video) => readEditInsert(video, insertId));
}

export async function insertExistingVideo(
	videoId: Video.VideoId,
	sourceVideoId: Video.VideoId,
): Promise<ActionResult<EditInsert>> {
	return runForOwner(videoId, (video) =>
		createEditInsertFromVideo(video, sourceVideoId),
	);
}

export async function searchInsertableVideos(
	videoId: Video.VideoId,
	search: string,
) {
	return runForOwner(videoId, (video) => listInsertableVideos(video, search));
}
