import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const SERVICE_TOKEN = "s".repeat(40);
const state = vi.hoisted(() => ({
	env: {} as Record<string, string | undefined>,
	account: null as { id: string } | null,
	owner: null as string | null,
	viewers: [] as { email: string }[],
	inserted: [] as Record<string, unknown>[],
	revoked: 0,
	deleted: 0,
	active: 0,
	domain: "symmetry.club" as string | null,
	auth: null as { userId: string; scopes: string[] } | null,
}));

vi.mock("@cap/env", () => ({ serverEnv: () => state.env, buildEnv: {} }));
vi.mock("@/lib/mcp-auth", () => ({
	authenticateMcpBearer: async () => state.auth,
}));
vi.mock("@cap/database", () => {
	const executor = {
		select: (columns: Record<string, unknown>) => ({
			from: () => ({
				innerJoin: () => ({
					where: () => ({ for: async () => [{ domain: state.domain }] }),
				}),
				where: () => ({
					for: async () => [{ total: state.active }],
					limit: () =>
						Object.assign(
							Promise.resolve(state.owner ? [{ ownerId: state.owner }] : []),
							{
								for: async () => (state.account ? [state.account] : []),
							},
						),
					orderBy: async () => ("email" in columns ? state.viewers : []),
				}),
			}),
		}),
		delete: () => ({
			where: async () => {
				state.deleted += 1;
			},
		}),
		update: () => ({
			set: () => ({
				where: async () => {
					state.revoked += 1;
				},
			}),
		}),
		insert: () => ({
			values: (row: Record<string, unknown>) => {
				state.inserted.push(row);
				return Object.assign(Promise.resolve(), {
					onDuplicateKeyUpdate: async () => undefined,
				});
			},
		}),
	};
	return {
		db: () => ({
			...executor,
			transaction: (run: (tx: typeof executor) => Promise<unknown>) =>
				run(executor),
		}),
	};
});

import { POST } from "@/app/api/symmetry/atlas-token/route";
import { GET, PATCH } from "@/app/api/symmetry/videos/[videoId]/viewers/route";
import { hashAgentSecret } from "@/lib/agent-auth";

const askToken = (email: unknown, authorization = `Bearer ${SERVICE_TOKEN}`) =>
	POST(
		new Request("https://videos.test/api/symmetry/atlas-token", {
			method: "POST",
			headers: { authorization },
			body: JSON.stringify({ email }),
		}),
	);

const params = { params: Promise.resolve({ videoId: "video12345" }) };
const changeViewers = (body: unknown, confirmed = true) =>
	PATCH(
		new Request("https://videos.test/api/symmetry/videos/video12345/viewers", {
			method: "PATCH",
			headers: {
				authorization: "Bearer key",
				...(confirmed ? { "x-cap-confirmation": "user" } : {}),
			},
			body: JSON.stringify(body),
		}),
		params,
	);

beforeEach(() => {
	state.env = {
		SYMMETRY_ATLAS_SERVICE_TOKEN: SERVICE_TOKEN,
		CAP_ALLOWED_SIGNUP_DOMAINS: "symmetry.club",
	};
	state.account = { id: "ana" };
	state.owner = "ana";
	state.viewers = [];
	state.inserted = [];
	state.revoked = 0;
	state.deleted = 0;
	state.active = 0;
	state.domain = "symmetry.club";
	state.auth = { userId: "ana", scopes: ["caps:read", "caps:write"] };
});

describe("atlas token", () => {
	it("bounds active keys even across Atlas restarts", async () => {
		state.active = 4;
		expect((await askToken("ana@symmetry.club")).status).toBe(429);
		expect(state.inserted).toHaveLength(0);
	});
	it("never enables a link without the team domain", async () => {
		state.domain = null;
		expect((await changeViewers({ teamLink: true })).status).toBe(403);
		state.domain = "other.example";
		expect((await changeViewers({ teamLink: true })).status).toBe(403);
		expect(state.revoked).toBe(0);
		expect((await changeViewers({ teamLink: false })).status).toBe(200);
		state.domain = "symmetry.club";
		expect((await changeViewers({ teamLink: true })).status).toBe(200);
	});

	it("gives a one-hour key of that person, stored only as a hash", async () => {
		const before = Date.now();
		const response = await askToken(" Ana@Symmetry.club ");
		const body = await response.json();
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(body.accessToken).toMatch(/^cap_cli_[A-Za-z0-9_-]{43}$/);
		expect(body.userId).toBe("ana");
		const lifetime = Date.parse(body.expiresAt) - before;
		expect(lifetime).toBeGreaterThan(59 * 60_000);
		expect(lifetime).toBeLessThan(61 * 60_000);
		expect(state.inserted).toHaveLength(1);
		expect(state.inserted[0]?.tokenHash).toBe(
			hashAgentSecret(body.accessToken),
		);
		expect(JSON.stringify(state.inserted)).not.toContain(body.accessToken);
		expect(state.deleted).toBe(1);
	});

	it("never carries deleting, organization, billing or developer rights", async () => {
		const { scopes } = await (await askToken("ana@symmetry.club")).json();
		expect(scopes).toContain("caps:read");
		for (const scope of scopes)
			expect(scope).not.toMatch(
				/^(caps:delete|organizations|billing|developer|integrations|profile)/,
			);
	});

	it("refuses a wrong service key and stays closed without a long one", async () => {
		expect((await askToken("ana@symmetry.club", "Bearer no")).status).toBe(401);
		state.env.SYMMETRY_ATLAS_SERVICE_TOKEN = undefined;
		expect((await askToken("ana@symmetry.club", "Bearer ")).status).toBe(401);
		state.env.SYMMETRY_ATLAS_SERVICE_TOKEN = "short";
		expect((await askToken("ana@symmetry.club", "Bearer short")).status).toBe(
			401,
		);
		expect(state.inserted).toHaveLength(0);
	});

	it("never creates an account and refuses other domains", async () => {
		expect((await askToken("ana@other.example")).status).toBe(404);
		expect((await askToken({ $ne: "" })).status).toBe(404);
		expect((await askToken(undefined)).status).toBe(404);
		state.account = null;
		expect((await askToken("new@symmetry.club")).status).toBe(404);
		expect(state.inserted).toHaveLength(0);
	});
});

describe("viewers of a video", () => {
	it("only the owner reads or changes them", async () => {
		state.owner = "bea";
		const read = await GET(new Request("https://videos.test/x"), params);
		expect(read.status).toBe(404);
		expect((await changeViewers({ add: ["bea@symmetry.club"] })).status).toBe(
			404,
		);
		state.auth = null;
		expect((await changeViewers({ add: ["bea@symmetry.club"] })).status).toBe(
			401,
		);
		expect(state.inserted).toHaveLength(0);
	});

	it("needs the write scope and the confirmation header", async () => {
		expect(
			(await changeViewers({ add: ["bea@symmetry.club"] }, false)).status,
		).toBe(428);
		state.auth = { userId: "ana", scopes: ["caps:read"] };
		expect((await changeViewers({ add: ["bea@symmetry.club"] })).status).toBe(
			403,
		);
		expect(state.inserted).toHaveLength(0);
	});

	it("adds and removes teammates and refuses external addresses", async () => {
		const added = await changeViewers({
			add: ["Bea@symmetry.club", "bea@symmetry.club"],
			remove: ["leo@symmetry.club"],
		});
		expect(added.status).toBe(200);
		expect(state.inserted).toHaveLength(1);
		expect(state.inserted[0]).toMatchObject({
			email: "bea@symmetry.club",
			invitedByUserId: "ana",
			videoId: "video12345",
		});
		expect(state.revoked).toBe(1);

		const outside = await changeViewers({ add: ["x@other.example"] });
		expect(outside.status).toBe(400);
		expect((await outside.json()).emails).toEqual(["x@other.example"]);
		expect((await changeViewers({})).status).toBe(400);
		expect((await changeViewers({ add: "bea@symmetry.club" })).status).toBe(
			400,
		);
		expect(state.inserted).toHaveLength(1);
	});
});
