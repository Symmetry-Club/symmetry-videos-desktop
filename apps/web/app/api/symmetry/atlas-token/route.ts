import { NextResponse } from "next/server";
import { isAtlasServiceRequest, issueAtlasToken } from "@/lib/symmetry-atlas";

export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
	if (!isAtlasServiceRequest(request.headers.get("authorization")))
		return NextResponse.json(
			{ error: "unauthorized" },
			{ status: 401, headers },
		);
	const body: unknown = await request.json().catch(() => null);
	const email =
		typeof body === "object" && body !== null && "email" in body
			? body.email
			: undefined;
	const token = await issueAtlasToken(email);
	return token
		? NextResponse.json(token, { headers })
		: NextResponse.json({ error: "no_account" }, { status: 404, headers });
}
