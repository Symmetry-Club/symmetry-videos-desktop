"use client";

import {
	Button,
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
	Input,
} from "@cap/ui";
import type { Video } from "@cap/web-domain";
import { Film, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
	finishInsertUpload,
	insertExistingVideo,
	searchInsertableVideos,
	startInsertUpload,
} from "@/actions/videos/edit-inserts";
import {
	type ImageLoadingStatus,
	VideoThumbnail,
} from "@/components/VideoThumbnail";
import { formatClock } from "@/lib/player-time";

const SEARCH_DELAY_MS = 250;
const GENERIC_ERROR = "The video could not be inserted. Try again.";

type InsertedVideo = { id: string; name: string; duration: number };

type ListedVideo = {
	id: Video.VideoId;
	name: string;
	duration: number | null;
};

type Progress =
	| { step: "uploading"; percent: number }
	| { step: "preparing" }
	| null;

function getVideoContentType(file: File) {
	if (file.type.startsWith("video/")) return file.type;
	const extension = file.name.split(".").at(-1)?.toLowerCase();
	return extension === "mkv" ? "video/x-matroska" : "video/mp4";
}

function uploadFile(
	url: string,
	file: File,
	contentType: string,
	signal: AbortSignal,
	onProgress: (percent: number) => void,
) {
	return new Promise<void>((resolve, reject) => {
		const request = new XMLHttpRequest();
		request.open("PUT", url);
		request.setRequestHeader("Content-Type", contentType);
		request.upload.onprogress = (event) => {
			if (event.lengthComputable)
				onProgress(Math.round((event.loaded / event.total) * 100));
		};
		request.onload = () =>
			request.status >= 200 && request.status < 300
				? resolve()
				: reject(new Error("The upload failed. Try again."));
		request.onerror = () =>
			reject(new Error("The upload failed. Check your connection."));
		request.onabort = () => reject(new DOMException("Aborted", "AbortError"));
		signal.addEventListener("abort", () => request.abort(), { once: true });
		request.send(file);
	});
}

function ListedVideoButton({
	video,
	disabled,
	onSelect,
}: {
	video: ListedVideo;
	disabled: boolean;
	onSelect: () => void;
}) {
	const [imageStatus, setImageStatus] = useState<ImageLoadingStatus>("loading");
	return (
		<button
			type="button"
			disabled={disabled}
			onClick={onSelect}
			className="flex w-full items-center gap-3 rounded-lg p-2 text-left transition hover:bg-gray-3 active:bg-gray-4 disabled:pointer-events-none disabled:opacity-50"
		>
			<div className="w-20 shrink-0 overflow-hidden rounded-md">
				<VideoThumbnail
					videoId={video.id}
					alt=""
					imageStatus={imageStatus}
					setImageStatus={setImageStatus}
					containerClass="!rounded-md !border-b-0"
					imageClass="!rounded-md"
				/>
			</div>
			<span className="min-w-0 flex-1 truncate text-[13px] font-medium text-gray-12">
				{video.name}
			</span>
			<span className="font-mono text-[12px] tabular-nums text-gray-10">
				{formatClock(video.duration ?? 0)}
			</span>
		</button>
	);
}

export function InsertVideoDialog({
	videoId,
	open,
	position,
	onOpenChange,
	onInsert,
}: {
	videoId: Video.VideoId;
	open: boolean;
	position: string;
	onOpenChange: (open: boolean) => void;
	onInsert: (insert: InsertedVideo) => void;
}) {
	const fileInputRef = useRef<HTMLInputElement>(null);
	const abortRef = useRef<AbortController | null>(null);
	const [search, setSearch] = useState("");
	const [videos, setVideos] = useState<ListedVideo[] | null>(null);
	const [progress, setProgress] = useState<Progress>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		const timeout = window.setTimeout(
			async () => {
				try {
					const result = await searchInsertableVideos(videoId, search);
					if (cancelled) return;
					if (result.success) setVideos(result.value);
					else setError(result.error);
				} catch {
					if (!cancelled) setError("Your videos could not be loaded");
				}
			},
			search ? SEARCH_DELAY_MS : 0,
		);
		return () => {
			cancelled = true;
			window.clearTimeout(timeout);
		};
	}, [open, search, videoId]);

	useEffect(() => () => abortRef.current?.abort(), []);

	const run = async (
		name: string,
		prepare: (
			signal: AbortSignal,
		) => Promise<
			| { success: true; value: { id: string; duration: number } }
			| { success: false; error: string }
		>,
	) => {
		const controller = new AbortController();
		abortRef.current = controller;
		setError(null);
		setProgress({ step: "preparing" });
		try {
			const result = await prepare(controller.signal);
			if (controller.signal.aborted) return;
			if (result.success) onInsert({ ...result.value, name });
			else setError(result.error);
		} catch (cause) {
			if (controller.signal.aborted) return;
			setError(
				cause instanceof Error && !("digest" in cause)
					? cause.message
					: GENERIC_ERROR,
			);
		} finally {
			if (abortRef.current === controller) {
				abortRef.current = null;
				setProgress(null);
			}
		}
	};

	const handleFile = (file: File) => {
		const contentType = getVideoContentType(file);
		void run(file.name, async (signal) => {
			const started = await startInsertUpload(videoId, {
				size: file.size,
				contentType,
			});
			if (!started.success) return started;
			setProgress({ step: "uploading", percent: 0 });
			await uploadFile(
				started.value.uploadUrl,
				file,
				contentType,
				signal,
				(percent) => setProgress({ step: "uploading", percent }),
			);
			setProgress({ step: "preparing" });
			return finishInsertUpload(videoId, started.value.insertId);
		});
	};

	const handleOpenChange = (nextOpen: boolean) => {
		if (!nextOpen) {
			abortRef.current?.abort();
			abortRef.current = null;
			setProgress(null);
			setError(null);
			setSearch("");
		}
		onOpenChange(nextOpen);
	};

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogContent className="max-w-md p-0">
				<DialogHeader
					icon={<Film className="size-5" />}
					description={`It goes in at ${position}, where the playhead is.`}
				>
					<DialogTitle>Insert a video</DialogTitle>
				</DialogHeader>
				<div className="flex flex-col gap-3 p-5">
					<input
						ref={fileInputRef}
						type="file"
						accept="video/*,.mkv"
						aria-label="Video file"
						className="hidden"
						onChange={(event) => {
							const file = event.target.files?.[0];
							event.target.value = "";
							if (file) handleFile(file);
						}}
					/>
					<Button
						variant="dark"
						size="md"
						className="w-full"
						spinner={progress !== null}
						disabled={progress !== null}
						onClick={() => fileInputRef.current?.click()}
					>
						{progress === null && <Upload className="mr-2 size-4" />}
						{progress === null
							? "Upload a file"
							: progress.step === "uploading"
								? `Uploading ${progress.percent}%`
								: "Preparing the video"}
					</Button>
					{error && (
						<p role="alert" className="text-[13px] text-red-500">
							{error}
						</p>
					)}
					<Input
						type="search"
						aria-label="Search your videos"
						placeholder="Or pick one of your videos"
						value={search}
						onChange={(event) => setSearch(event.target.value)}
					/>
					<div className="-mx-2 max-h-72 overflow-y-auto">
						{videos?.map((video) => (
							<ListedVideoButton
								key={video.id}
								video={video}
								disabled={progress !== null}
								onSelect={() =>
									void run(video.name, () =>
										insertExistingVideo(videoId, video.id),
									)
								}
							/>
						))}
						{videos?.length === 0 && (
							<p className="px-2 py-6 text-center text-[13px] text-gray-10">
								{search ? "No videos match" : "You have no other videos yet"}
							</p>
						)}
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
