import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	rows: [] as unknown[],
	copyObject: vi.fn(),
	fetch: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@cap/env", () => ({
	serverEnv: () => ({ MEDIA_SERVER_URL: "http://media" }),
}));
vi.mock("@cap/database", () => ({
	db: () => ({
		select: () => ({
			from: () => ({ leftJoin: () => ({ where: async () => state.rows }) }),
		}),
	}),
}));
vi.mock("@cap/web-backend", () => ({
	Storage: {
		getAccessForVideo: () =>
			Effect.succeed([
				{
					bucketName: "bucket",
					copyObject: state.copyObject,
					headObject: () => Effect.succeed({}),
					getInternalSignedObjectUrl: () => Effect.succeed("http://file"),
					getPresignedPutUrl: () => Effect.succeed("http://put"),
				},
			]),
	},
}));
vi.mock("@/lib/server", () => ({ runPromise: Effect.runPromise }));
vi.mock("@/lib/video-storage", async () => {
	const { Video } = await import("@cap/web-domain");
	return {
		decodeStorageVideo: (row: Record<string, unknown>) =>
			Object.assign(Object.create(Video.Video.prototype), row),
	};
});

const video = {
	id: "video-1",
	ownerId: "owner",
	source: { type: "webMP4" },
	storageIntegrationId: null,
	isScreenshot: false,
};

async function insertVideo(row: Record<string, unknown>, uploadPhase = null) {
	state.rows = [{ video: { ...video, id: "video-2", ...row }, uploadPhase }];
	const { createEditInsertFromVideo } = await import(
		"@/lib/video-edit-inserts"
	);
	return createEditInsertFromVideo(video as never, "video-2" as never);
}

describe("inserting an existing video", () => {
	beforeEach(() => {
		state.copyObject.mockReset().mockReturnValue(Effect.succeed({}));
		state.fetch
			.mockReset()
			.mockResolvedValue(Response.json({ metadata: { duration: 4 } }));
		vi.stubGlobal("fetch", state.fetch);
	});

	it("copies the video next to the one being edited", async () => {
		const insert = await insertVideo({});

		expect(insert.duration).toBe(4);
		expect(state.copyObject).toHaveBeenCalledWith(
			"bucket/owner/video-2/result.mp4",
			`owner/video-1/source/insert-${insert.id}.mp4`,
		);
	});

	it("refuses someone else's video as if it did not exist", async () => {
		await expect(insertVideo({ ownerId: "other" })).rejects.toMatchObject({
			code: "not_found",
		});
		expect(state.copyObject).not.toHaveBeenCalled();
	});

	it("refuses screenshots and recordings that are not an MP4", async () => {
		await expect(insertVideo({ isScreenshot: true })).rejects.toMatchObject({
			code: "not_editable",
		});
		await expect(
			insertVideo({ source: { type: "desktopSegments" } }),
		).rejects.toMatchObject({ code: "not_editable" });
		expect(state.copyObject).not.toHaveBeenCalled();
	});

	it("refuses ids that could point at another file", async () => {
		const { readEditInsert } = await import("@/lib/video-edit-inserts");
		await expect(
			readEditInsert(video as never, "../original"),
		).rejects.toMatchObject({ code: "invalid" });
	});
});
