export type VideoEditErrorCode =
	| "unauthorized"
	| "pro_required"
	| "not_found"
	| "forbidden"
	| "not_editable"
	| "busy"
	| "invalid"
	| "unavailable"
	| "rate_limited";

export class VideoEditError extends Error {
	constructor(
		readonly code: VideoEditErrorCode,
		message: string,
	) {
		super(message);
		this.name = "VideoEditError";
	}
}
