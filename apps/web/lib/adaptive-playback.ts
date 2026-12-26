import { createHash } from "node:crypto";
import type { videos } from "@cap/database/schema";
import { Storage } from "@cap/web-backend";
import { type User, Video } from "@cap/web-domain";
import { Effect, Option, Schema } from "effect";
import { type AdaptiveStream, parseAdaptiveIndex } from "@/lib/adaptive-stream";
import { runPromise } from "@/lib/server";
import { streamUrlValidity } from "@/lib/signed-url-validity";

const adaptivePrefix = (video: { ownerId: string; id: string }) =>
	`${video.ownerId}/${video.id}/stream/`;

export const adaptiveIndexKey = (
	video: { ownerId: string; id: string },
	mp4Key: string,
) =>
	`${adaptivePrefix(video)}${createHash("sha256").update(mp4Key).digest("hex").slice(0, 24)}.json`;

// The renditions are made after the recording is published, by a service of
// their own, so a missing or outdated index only means playing the MP4.
export const readAdaptiveStream = (video: Video.Video) =>
	Effect.gen(function* () {
		const source = Video.Video.getSource(video);
		if (!(source instanceof Video.Mp4Source)) return null;
		const [bucket] = yield* Storage.getAccessForVideo(video);
		const mp4Key = source.getFileKey();
		const content = yield* bucket.getObject(adaptiveIndexKey(video, mp4Key));
		if (Option.isNone(content)) return null;
		const index = parseAdaptiveIndex(content.value);
		if (!index || index.source.key !== mp4Key) return null;
		// A published output has a key of its own and never changes. result.mp4
		// is written over in place, so its renditions are only good for the exact
		// object they were made from.
		if (mp4Key === `${video.ownerId}/${video.id}/result.mp4`) {
			const current = yield* bucket.headObject(mp4Key);
			if (current.ETag !== index.source.etag) return null;
		}
		const validity = streamUrlValidity();
		const renditions = yield* Effect.forEach(
			index.renditions,
			(rendition) =>
				bucket
					.getSignedObjectUrl(
						`${adaptivePrefix(video)}${index.folder}/${rendition.file}`,
						validity,
					)
					.pipe(Effect.map((url) => ({ ...rendition, url }))),
			{ concurrency: "unbounded" },
		);
		return { renditions } satisfies AdaptiveStream;
	}).pipe(
		Effect.catchAll((error) =>
			Effect.logWarning("Adaptive playback unavailable", error).pipe(
				Effect.as(null),
			),
		),
	);

export const getAdaptiveStream = (
	video: Omit<
		typeof videos.$inferSelect,
		"folderId" | "password" | "settings" | "ownerId" | "archivedAt"
	> & { owner: { id: User.UserId } },
): Promise<AdaptiveStream | null> =>
	Effect.gen(function* () {
		const loadedVideo = yield* Schema.decodeUnknown(Video.Video)({
			...video,
			ownerId: video.owner.id,
			bucketId: video.bucket,
			folderId: null,
			createdAt: video.createdAt.toISOString(),
			updatedAt: video.updatedAt.toISOString(),
		});
		return yield* readAdaptiveStream(loadedVideo);
	})
		.pipe(runPromise)
		.catch(() => null);
