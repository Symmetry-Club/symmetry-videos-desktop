import "server-only";

import { createHash, timingSafeEqual } from "node:crypto";
import { db } from "@cap/database";
import {
	isBlockedAccountEmail,
	isEmailAllowedForSignup,
	isEmailShape,
	normalizeEmailAddress,
} from "@cap/database/auth/domain-utils";
import { nanoId } from "@cap/database/helpers";
import {
	agentApiKeys,
	organizations,
	users,
	videos,
	videoViewerGrants,
} from "@cap/database/schema";
import { serverEnv } from "@cap/env";
import type { Agent, User, Video } from "@cap/web-domain";
import { and, count, eq, inArray, isNull, lte } from "drizzle-orm";
import { createAgentAccessToken, hashAgentSecret } from "@/lib/agent-auth";

import { linkAccessSettingsPatch } from "@/lib/link-access";

export const ATLAS_KEY_NAME = "Atlas";
export const ATLAS_TOKEN_LIFETIME_MS = 60 * 60 * 1000;
export const MAX_VIEWERS_PER_REQUEST = 25;
const MIN_SERVICE_TOKEN_LENGTH = 32;

export const atlasScopes = [
	"caps:read",
	"caps:comment",
	"caps:write",
	"caps:upload",
	"caps:process",
	"library:read",
	"library:write",
] as const satisfies readonly Agent.AgentScope[];

const digest = (value: string) => createHash("sha256").update(value).digest();

export const isAtlasServiceRequest = (authorization: string | null) => {
	const expected = serverEnv().SYMMETRY_ATLAS_SERVICE_TOKEN?.trim() ?? "";
	if (expected.length < MIN_SERVICE_TOKEN_LENGTH || !authorization)
		return false;
	return timingSafeEqual(digest(authorization), digest(`Bearer ${expected}`));
};

export const issueAtlasToken = async (emailInput: unknown) => {
	if (typeof emailInput !== "string" || emailInput.length > 254) return null;
	const email = normalizeEmailAddress(emailInput);
	if (
		!isEmailShape(email) ||
		!email.endsWith("@symmetry.club") ||
		!isEmailAllowedForSignup(email, serverEnv().CAP_ALLOWED_SIGNUP_DOMAINS) ||
		isBlockedAccountEmail(email)
	)
		return null;

	return db().transaction(async (tx) => {
		// Same row lock as "Sign out of all devices", so the two never interleave.
		const [account] = await tx
			.select({ id: users.id })
			.from(users)
			.where(eq(users.email, email))
			.limit(1)
			.for("update");
		if (!account) return null;

		const now = new Date();
		// Expired rows go at once: they would fill the person's list of keys and
		// count towards their daily limit of CLI sign-ins.
		await tx
			.delete(agentApiKeys)
			.where(
				and(
					eq(agentApiKeys.userId, account.id),
					eq(agentApiKeys.name, ATLAS_KEY_NAME),
					lte(agentApiKeys.expiresAt, now),
				),
			);
		const [active] = await tx
			.select({ total: count() })
			.from(agentApiKeys)
			.where(
				and(
					eq(agentApiKeys.userId, account.id),
					eq(agentApiKeys.name, ATLAS_KEY_NAME),
					isNull(agentApiKeys.revokedAt),
				),
			)
			.for("update");
		if (Number(active?.total ?? 0) >= 4) return "limited" as const;
		const accessToken = createAgentAccessToken();
		const expiresAt = new Date(now.getTime() + ATLAS_TOKEN_LIFETIME_MS);
		await tx.insert(agentApiKeys).values({
			id: nanoId(),
			userId: account.id,
			tokenHash: hashAgentSecret(accessToken),
			name: ATLAS_KEY_NAME,
			scopes: [...atlasScopes],
			expiresAt,
		});
		return {
			accessToken,
			expiresAt: expiresAt.toISOString(),
			scopes: [...atlasScopes],
			userId: account.id,
			email,
		};
	});
};

export const isVideoOwner = async (
	userId: User.UserId,
	videoId: Video.VideoId,
) => {
	const [video] = await db()
		.select({ ownerId: videos.ownerId })
		.from(videos)
		.where(eq(videos.id, videoId))
		.limit(1);
	return video?.ownerId === userId;
};

export const listVideoViewers = async (videoId: Video.VideoId) => {
	const rows = await db()
		.select({ email: videoViewerGrants.email })
		.from(videoViewerGrants)
		.where(
			and(
				eq(videoViewerGrants.videoId, videoId),
				isNull(videoViewerGrants.revokedAt),
			),
		)
		.orderBy(videoViewerGrants.email);
	return rows.map((row) => row.email);
};

export const parseViewerEmails = (value: unknown) => {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > MAX_VIEWERS_PER_REQUEST)
		return null;
	const emails = new Set<string>();
	for (const entry of value) {
		if (typeof entry !== "string" || entry.length > 254) return null;
		const email = normalizeEmailAddress(entry);
		if (!isEmailShape(email)) return null;
		emails.add(email);
	}
	return [...emails];
};

export const outsideSymmetry = (emails: readonly string[]) =>
	emails.filter(
		(email) =>
			!email.endsWith("@symmetry.club") ||
			!isEmailAllowedForSignup(email, serverEnv().CAP_ALLOWED_SIGNUP_DOMAINS) ||
			isBlockedAccountEmail(email),
	);

export const changeVideoViewers = async (input: {
	videoId: Video.VideoId;
	userId: User.UserId;
	add: readonly string[];
	remove: readonly string[];
}) => {
	await db().transaction(async (tx) => {
		if (input.remove.length > 0) {
			await tx
				.update(videoViewerGrants)
				.set({ revokedAt: new Date() })
				.where(
					and(
						eq(videoViewerGrants.videoId, input.videoId),
						inArray(videoViewerGrants.email, [...input.remove]),
						isNull(videoViewerGrants.revokedAt),
					),
				);
		}
		for (const email of input.add) {
			await tx
				.insert(videoViewerGrants)
				.values({
					id: nanoId(),
					videoId: input.videoId,
					email,
					invitedByUserId: input.userId,
				})
				.onDuplicateKeyUpdate({
					set: { revokedAt: null, invitedByUserId: input.userId },
				});
		}
	});
	return listVideoViewers(input.videoId);
};

export async function setTeamLink(
	videoId: Video.VideoId,
	userId: User.UserId,
	enabled: boolean,
) {
	return db().transaction(async (tx) => {
		const [row] = await tx
			.select({ domain: organizations.allowedEmailDomain })
			.from(videos)
			.innerJoin(organizations, eq(videos.orgId, organizations.id))
			.where(and(eq(videos.id, videoId), eq(videos.ownerId, userId)))
			.for("update");
		if (
			!row ||
			(enabled && row.domain?.trim().toLowerCase() !== "symmetry.club")
		)
			return false;
		await tx
			.update(videos)
			.set({ public: enabled, settings: linkAccessSettingsPatch(null) })
			.where(and(eq(videos.id, videoId), eq(videos.ownerId, userId)));
		return true;
	});
}
