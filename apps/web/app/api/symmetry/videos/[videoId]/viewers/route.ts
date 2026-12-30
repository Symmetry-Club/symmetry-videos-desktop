import type { Agent } from "@cap/web-domain";
import { Video } from "@cap/web-domain";
import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { authenticateMcpBearer } from "@/lib/mcp-auth";
import {
	changeVideoViewers,
	isVideoOwner,
	listVideoViewers,
	outsideSymmetry,
	parseViewerEmails,
	setTeamLink,
} from "@/lib/symmetry-atlas";

export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };
const failure = (
	status: number,
	code: string,
	message: string,
	extra: Record<string, unknown> = {},
) => NextResponse.json({ code, message, ...extra }, { status, headers });

const authorizeOwner = async (
	request: Request,
	params: Promise<{ videoId: string }>,
	scope: Agent.AgentScope,
) => {
	const auth = await authenticateMcpBearer(
		request.headers.get("authorization"),
	);
	if (!auth)
		return {
			error: failure(
				401,
				"AUTH_REQUIRED",
				"A valid Cap credential is required",
			),
		};
	if (!auth.scopes.includes(scope))
		return { error: failure(403, "FORBIDDEN", "Access is not allowed") };
	const videoId = Video.VideoId.make((await params).videoId);
	if (!(await isVideoOwner(auth.userId, videoId)))
		return {
			error: failure(404, "NOT_FOUND", "Video not found among your videos"),
		};
	return { userId: auth.userId, videoId };
};

export async function GET(
	request: Request,
	{ params }: { params: Promise<{ videoId: string }> },
) {
	const owner = await authorizeOwner(request, params, "caps:read");
	if (owner.error) return owner.error;
	return NextResponse.json(
		{ id: owner.videoId, viewers: await listVideoViewers(owner.videoId) },
		{ headers },
	);
}

export async function PATCH(
	request: Request,
	{ params }: { params: Promise<{ videoId: string }> },
) {
	const owner = await authorizeOwner(request, params, "caps:write");
	if (owner.error) return owner.error;
	if (request.headers.get("x-cap-confirmation") !== "user")
		return failure(
			428,
			"APPROVAL_REQUIRED",
			"Explicit user confirmation is required for this operation",
		);
	const body: unknown = await request.json().catch(() => null);
	if (typeof body !== "object" || body === null)
		return failure(400, "INVALID_REQUEST", "Send add or remove");
	if ("teamLink" in body) {
		if (typeof body.teamLink !== "boolean" || Object.keys(body).length !== 1)
			return failure(400, "INVALID_REQUEST", "Send teamLink alone");
		if (!(await setTeamLink(owner.videoId, owner.userId, body.teamLink)))
			return failure(
				403,
				"FORBIDDEN",
				"This organization does not restrict links to Symmetry",
			);
		revalidatePath(`/s/${owner.videoId}`);
		return NextResponse.json(
			{ id: owner.videoId, teamLink: body.teamLink },
			{ headers },
		);
	}
	const add = parseViewerEmails("add" in body ? body.add : undefined);
	const remove = parseViewerEmails("remove" in body ? body.remove : undefined);
	if (!add || !remove || add.length + remove.length === 0)
		return failure(
			400,
			"INVALID_REQUEST",
			"add and remove are lists of email addresses",
		);
	const refused = outsideSymmetry(add);
	if (refused.length > 0)
		return failure(
			400,
			"INVALID_REQUEST",
			"Atlas only invites Symmetry accounts",
			{ emails: refused },
		);
	const viewers = await changeVideoViewers({ ...owner, add, remove });
	revalidatePath(`/s/${owner.videoId}`);
	return NextResponse.json({ id: owner.videoId, viewers }, { headers });
}
