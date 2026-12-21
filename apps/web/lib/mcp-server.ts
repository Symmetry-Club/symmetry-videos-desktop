import "server-only";

import type { User, Video } from "@cap/web-domain";
import {
	RESOURCE_MIME_TYPE,
	registerAppResource,
	registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import {
	createMcpHandler,
	fromJsonSchema,
	McpServer,
} from "@modelcontextprotocol/server";

const cardUri = "ui://cap/recording-card.html";
const readOnly = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

const result = (value: Record<string, unknown>) => ({
	content: [{ type: "text" as const, text: JSON.stringify(value) }],
	structuredContent: value,
});

const isVideoEditError = (error: unknown): error is Error =>
	error instanceof Error && error.name === "VideoEditError";

const failure = (error: unknown) => ({
	content: [
		{
			type: "text" as const,
			text:
				isVideoEditError(error) ||
				(error instanceof Error &&
					/^(Invalid cursor|Search must|Query must)/.test(error.message))
					? error.message
					: "Cap could not complete this request",
		},
	],
	isError: true,
});

const editable = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: false,
};
const videoIdSchema = { type: "string", minLength: 5, maxLength: 128 };
const maxWaitSeconds = 50;
const waitStepMs = 2_000;

const registerEditTools = (server: McpServer, userId: User.UserId) => {
	server.registerTool(
		"caps_edit_state",
		{
			title: "Read the edit state of a video",
			description:
				"Duration, revision, clips and status of one video you own. Read it before editing: caps_edit needs its revision. After an edit or a restore, call it with waitSeconds until status is ready.",
			inputSchema: fromJsonSchema<{ id: string; waitSeconds?: number }>({
				type: "object",
				properties: {
					id: videoIdSchema,
					waitSeconds: {
						type: "number",
						minimum: 0,
						maximum: maxWaitSeconds,
						description: "Wait up to this long while the video is processing",
					},
				},
				required: ["id"],
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "Read the edit state of a video" },
		},
		async ({ id, waitSeconds = 0 }) => {
			try {
				const { getVideoEditState } = await import("./video-edit-agent");
				const deadline =
					Date.now() + Math.min(waitSeconds, maxWaitSeconds) * 1_000;
				while (true) {
					const state = await getVideoEditState(userId, id as Video.VideoId);
					if (state.status !== "processing" || Date.now() >= deadline)
						return result(state);
					await new Promise((resolve) => setTimeout(resolve, waitStepMs));
				}
			} catch (error) {
				return failure(error);
			}
		},
	);
	server.registerTool(
		"caps_edit",
		{
			title: "Edit a video",
			description:
				"Cut ranges out of a video you own and insert other videos of yours in it, in one render. Every time is in seconds of the video as it plays now, for cuts and insertions alike. The share link stays the same and the original is kept: caps_edit_restore brings it back.",
			inputSchema: fromJsonSchema<{
				id: string;
				revision: string;
				cuts?: { start: number; end: number }[];
				inserts?: { videoId: string; at: number }[];
			}>({
				type: "object",
				properties: {
					id: videoIdSchema,
					revision: {
						type: "string",
						maxLength: 64,
						description: "The revision caps_edit_state returned",
					},
					cuts: {
						type: "array",
						maxItems: 200,
						description: "Ranges to remove",
						items: {
							type: "object",
							properties: {
								start: { type: "number", minimum: 0 },
								end: { type: "number", minimum: 0 },
							},
							required: ["start", "end"],
							additionalProperties: false,
						},
					},
					inserts: {
						type: "array",
						maxItems: 20,
						description:
							"Videos to insert: 0 is the start, the duration is the end",
						items: {
							type: "object",
							properties: {
								videoId: videoIdSchema,
								at: { type: "number", minimum: 0 },
							},
							required: ["videoId", "at"],
							additionalProperties: false,
						},
					},
				},
				required: ["id", "revision"],
				additionalProperties: false,
			}),
			annotations: { ...editable, title: "Edit a video" },
		},
		async ({ id, revision, cuts, inserts }) => {
			try {
				const { editVideoForAgent } = await import("./video-edit-agent");
				return result(
					await editVideoForAgent(userId, id as Video.VideoId, {
						revision,
						cuts,
						inserts: inserts?.map((insert) => ({
							videoId: insert.videoId as Video.VideoId,
							at: insert.at,
						})),
					}),
				);
			} catch (error) {
				return failure(error);
			}
		},
	);
	server.registerTool(
		"caps_edit_restore",
		{
			title: "Restore the original video",
			description:
				"Undo every edit of a video you own and bring back the original recording, on the same link.",
			inputSchema: fromJsonSchema<{ id: string }>({
				type: "object",
				properties: { id: videoIdSchema },
				required: ["id"],
				additionalProperties: false,
			}),
			annotations: {
				...editable,
				destructiveHint: true,
				idempotentHint: true,
				title: "Restore the original video",
			},
		},
		async ({ id }) => {
			try {
				const { restoreVideoForAgent } = await import("./video-edit-agent");
				return result(await restoreVideoForAgent(userId, id as Video.VideoId));
			} catch (error) {
				return failure(error);
			}
		},
	);
};

export const createCapMcpServer = (
	userId: User.UserId,
	scopes: readonly string[] = ["caps:read"],
) => {
	const server = new McpServer({ name: "Cap", version: "1.0.0" });
	if (scopes.includes("caps:write")) registerEditTools(server, userId);
	server.registerTool(
		"caps_list",
		{
			title: "List Cap recordings",
			description:
				"Find recordings in your owned Cap library by title. Returns up to 20 recordings and a cursor for the next page.",
			inputSchema: fromJsonSchema<{ search?: string; cursor?: string }>({
				type: "object",
				properties: {
					search: { type: "string", maxLength: 80 },
					cursor: { type: "string", maxLength: 1_024 },
				},
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "List Cap recordings" },
		},
		async (input) => {
			try {
				const { listMcpCaps } = await import("./mcp-data");
				return result(await listMcpCaps(userId, input));
			} catch (error) {
				return failure(error);
			}
		},
	);
	server.registerTool(
		"caps_get",
		{
			title: "Get a Cap recording",
			description:
				"Get title, duration, status, and share URL for one recording you own.",
			inputSchema: fromJsonSchema<{ id: string }>({
				type: "object",
				properties: { id: { type: "string", minLength: 5, maxLength: 128 } },
				required: ["id"],
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "Get a Cap recording" },
		},
		async ({ id }) => {
			try {
				const { getMcpCap } = await import("./mcp-data");
				const cap = await getMcpCap(userId, id);
				return cap ? result(cap) : failure(new Error("Cap not found"));
			} catch (error) {
				return failure(error);
			}
		},
	);
	registerAppTool(
		server,
		"caps_context",
		{
			title: "Read a Cap recording",
			description:
				"Read the summary and up to 30 timestamped transcript cues from one recording you own. Optional query filters cues in that recording.",
			inputSchema: fromJsonSchema<{ id: string; query?: string }>({
				type: "object",
				properties: {
					id: { type: "string", minLength: 5, maxLength: 128 },
					query: { type: "string", maxLength: 80 },
				},
				required: ["id"],
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "Read a Cap recording" },
			_meta: { ui: { resourceUri: cardUri }, "openai/outputTemplate": cardUri },
		},
		async ({ id, query }) => {
			try {
				const { getMcpCapContext } = await import("./mcp-data");
				const context = await getMcpCapContext(userId, id, query);
				return context ? result(context) : failure(new Error("Cap not found"));
			} catch (error) {
				return failure(error);
			}
		},
	);
	registerAppResource(server, "Cap recording card", cardUri, {}, async () => {
		const { default: card } = await import("./mcp-card-html.json");
		return {
			contents: [
				{ uri: cardUri, mimeType: RESOURCE_MIME_TYPE, text: card.html },
			],
		};
	});
	return server;
};

export const capMcpHandler = createMcpHandler(
	({ authInfo }) => {
		const userId = authInfo?.extra?.userId;
		if (typeof userId !== "string") throw new Error("Missing Cap user");
		return createCapMcpServer(userId as User.UserId, authInfo?.scopes);
	},
	{ maxSubscriptions: 0 },
);
