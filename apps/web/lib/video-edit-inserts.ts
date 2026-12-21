import "server-only";

import { randomUUID } from "node:crypto";
import { db } from "@cap/database";
import { videos, videoUploads } from "@cap/database/schema";
import { serverEnv } from "@cap/env";
import { Storage } from "@cap/web-backend";
import { Video } from "@cap/web-domain";
import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { escapeAgentLikePattern } from "@/lib/agent-api";
import { runPromise } from "@/lib/server";
import { isStorageObjectNotFound } from "@/lib/storage-not-found";
import { VideoEditError } from "@/lib/video-edit-error";
import { getEditInsertKey, isEditInsertId } from "@/lib/video-edit-processing";
import { decodeStorageVideo } from "@/lib/video-storage";

const UPLOAD_EXPIRES_SECONDS = 3 * 60 * 60;
const PLAYBACK_EXPIRES_SECONDS = 3 * 60 * 60;
const PROBE_TIMEOUT_MS = 60_000;
// The largest object S3 takes in one PUT.
const MAX_UPLOAD_BYTES = 5 * 1024 ** 3;
const MAX_LISTED_VIDEOS = 24;

type VideoRow = typeof videos.$inferSelect;

export type EditInsert = { id: string; duration: number };

async function getBucket(video: VideoRow) {
	const [bucket] = await Storage.getAccessForVideo(
		decodeStorageVideo(video),
	).pipe(runPromise);
	return bucket;
}

async function probeDuration(videoUrl: string) {
	const mediaServerUrl = serverEnv().MEDIA_SERVER_URL;
	if (!mediaServerUrl)
		throw new VideoEditError("unavailable", "Video editing is not available");
	const response = await fetch(`${mediaServerUrl}/video/probe`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-media-server-secret": serverEnv().MEDIA_SERVER_WEBHOOK_SECRET ?? "",
		},
		body: JSON.stringify({ videoUrl }),
		signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
	});
	if (response.status === 503)
		throw new VideoEditError(
			"busy",
			"The server is busy with other videos. Try again in a moment.",
		);
	const result: unknown = await response.json().catch(() => null);
	const metadata =
		response.ok && result && typeof result === "object" && "metadata" in result
			? result.metadata
			: null;
	const duration =
		metadata && typeof metadata === "object" && "duration" in metadata
			? metadata.duration
			: null;
	if (typeof duration !== "number" || !Number.isFinite(duration)) return null;
	return duration > 0 ? duration : null;
}

export async function createEditInsertUpload(
	video: VideoRow,
	file: { size: number; contentType: string },
) {
	if (
		!Number.isInteger(file.size) ||
		file.size <= 0 ||
		file.size > MAX_UPLOAD_BYTES
	)
		throw new VideoEditError(
			"invalid",
			"The video must be smaller than 5 GB to insert it",
		);
	if (!/^video\/[\w.+-]{1,60}$/.test(file.contentType))
		throw new VideoEditError("invalid", "Only video files can be inserted");

	const insertId = randomUUID();
	const bucket = await getBucket(video);
	const uploadUrl = await bucket
		.getPresignedPutUrl(
			getEditInsertKey(video.ownerId, video.id, insertId),
			{ ContentType: file.contentType, ContentLength: file.size },
			{ expiresIn: UPLOAD_EXPIRES_SECONDS },
		)
		.pipe(runPromise);
	return { insertId, uploadUrl };
}

/** Copies one of the owner's own videos, as it plays now, next to `video`. */
export async function createEditInsertFromVideo(
	video: VideoRow,
	sourceVideoId: Video.VideoId,
): Promise<EditInsert> {
	const [row] = await db()
		.select({ video: videos, uploadPhase: videoUploads.phase })
		.from(videos)
		.leftJoin(videoUploads, eq(videos.id, videoUploads.videoId))
		.where(eq(videos.id, sourceVideoId));
	// The same answer whether it is missing or someone else's.
	if (!row || row.video.ownerId !== video.ownerId)
		throw new VideoEditError(
			"not_found",
			"The video to insert was not found among your videos",
		);
	const source = Video.Video.getSource(decodeStorageVideo(row.video));
	if (row.video.isScreenshot || !(source instanceof Video.Mp4Source))
		throw new VideoEditError(
			"not_editable",
			"Only processed MP4 videos can be inserted",
		);
	if (row.uploadPhase)
		throw new VideoEditError(
			"busy",
			"The video to insert is still uploading or processing",
		);

	const [bucket, sourceBucket] = await Promise.all([
		getBucket(video),
		getBucket(row.video),
	]);
	if (
		bucket.bucketName !== sourceBucket.bucketName ||
		row.video.storageIntegrationId !== video.storageIntegrationId
	)
		throw new VideoEditError(
			"invalid",
			"The video to insert is kept in a different storage. Download it and upload it here.",
		);

	const insertId = randomUUID();
	await bucket
		.copyObject(
			`${bucket.bucketName}/${source.getFileKey()}`,
			getEditInsertKey(video.ownerId, video.id, insertId),
		)
		.pipe(runPromise);
	return readEditInsert(video, insertId);
}

export async function readEditInsert(
	video: VideoRow,
	insertId: string,
): Promise<EditInsert> {
	if (!isEditInsertId(insertId))
		throw new VideoEditError("invalid", "Unknown inserted video");
	const bucket = await getBucket(video);
	const key = getEditInsertKey(video.ownerId, video.id, insertId);
	try {
		await bucket.headObject(key).pipe(runPromise);
	} catch (error) {
		if (!isStorageObjectNotFound(error)) throw error;
		throw new VideoEditError(
			"unavailable",
			"An inserted video is no longer available. Remove it and insert it again.",
		);
	}
	const url = await bucket
		.getInternalSignedObjectUrl(key, { expiresIn: 300 })
		.pipe(runPromise);
	const duration = await probeDuration(url);
	if (duration === null)
		throw new VideoEditError(
			"invalid",
			"That file could not be read as a video",
		);
	return { id: insertId, duration };
}

export async function getEditInsertUrl(video: VideoRow, insertId: string) {
	const bucket = await getBucket(video);
	return bucket
		.getSignedObjectUrl(getEditInsertKey(video.ownerId, video.id, insertId), {
			expiresIn: PLAYBACK_EXPIRES_SECONDS,
		})
		.pipe(runPromise);
}

export async function listInsertableVideos(video: VideoRow, search: string) {
	const words = search.trim().slice(0, 80);
	return db()
		.select({
			id: videos.id,
			name: videos.name,
			duration: videos.duration,
			createdAt: videos.createdAt,
		})
		.from(videos)
		.leftJoin(videoUploads, eq(videos.id, videoUploads.videoId))
		.where(
			and(
				eq(videos.ownerId, video.ownerId),
				ne(videos.id, video.id),
				eq(videos.isScreenshot, false),
				isNull(videoUploads.videoId),
				inArray(sql`${videos.source}->>'$.type'`, ["desktopMP4", "webMP4"]),
				words
					? sql`${videos.name} LIKE ${`%${escapeAgentLikePattern(words)}%`} ESCAPE '!'`
					: undefined,
			),
		)
		.orderBy(desc(videos.createdAt))
		.limit(MAX_LISTED_VIDEOS);
}
