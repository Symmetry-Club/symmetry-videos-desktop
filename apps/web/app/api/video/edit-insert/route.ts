import { getCurrentUser } from "@cap/database/auth/session";
import { Video } from "@cap/web-domain";
import { type NextRequest, NextResponse } from "next/server";
import { VideoEditError } from "@/lib/video-edit-error";
import { getEditInsertUrl } from "@/lib/video-edit-inserts";
import { isEditInsertId } from "@/lib/video-edit-processing";
import { loadEditableVideo } from "@/lib/video-edit-save";

export const dynamic = "force-dynamic";

// Plays a file inserted in an edit that is not saved yet, for the editor only.
export async function GET(request: NextRequest) {
	const videoId = request.nextUrl.searchParams.get("videoId");
	const insertId = request.nextUrl.searchParams.get("insertId");
	if (!videoId || !insertId || !isEditInsertId(insertId))
		return new NextResponse(null, { status: 400 });
	const user = await getCurrentUser();
	if (!user) return new NextResponse(null, { status: 401 });

	try {
		const { video } = await loadEditableVideo(
			user,
			Video.VideoId.make(videoId),
		);
		const response = NextResponse.redirect(
			await getEditInsertUrl(video, insertId),
			302,
		);
		response.headers.set("Cache-Control", "private, no-store, max-age=0");
		return response;
	} catch (error) {
		if (error instanceof VideoEditError)
			return new NextResponse(null, { status: 404 });
		console.error("[edit-insert] Failed to resolve an inserted video", error);
		return new NextResponse(null, { status: 500 });
	}
}
