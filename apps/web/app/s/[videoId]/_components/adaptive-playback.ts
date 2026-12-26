"use client";

import type { ErrorData } from "hls.js";
import Hls from "hls.js/light";
import { type RefObject, useEffect, useRef } from "react";
import {
	type AdaptiveStream,
	createAdaptivePlaylists,
} from "@/lib/adaptive-stream";
import {
	capturePlayback,
	restorePlaybackOnLoad,
	trackPlaybackIntent,
} from "./media-source-refresh";

const SECONDS_AHEAD_BEFORE_PLAY = 20;
const SECONDS_AHEAD = 900;
const RETRY_DELAY_MS = 1000;
const MAX_RETRY_DELAY_MS = 5000;
const MAX_MEDIA_RECOVERIES = 3;
const MAX_STREAM_REFRESHES = 5;
const MAX_FAILED_STARTS = 4;
const FAST_DOWNLINK_MBPS = 5;
const SLOW_ROUND_TRIP_MS = 200;

// Safari on iPhone only has ManagedMediaSource, where a segment playlist has
// been seen to freeze after a seek, so it keeps the MP4.
export const supportsAdaptivePlayback = () =>
	typeof window !== "undefined" &&
	typeof window.MediaSource !== "undefined" &&
	Hls.isSupported();

type NetworkEstimate = { downlink?: number; rtt?: number };

// Chrome tells how fast the connection has been lately. Where it is known to be
// fast, playback opens at full quality; otherwise on the lightest rendition,
// which puts a picture on screen soonest, and the next two seconds already come
// at whatever the connection can carry.
export function startingQuality(network: NetworkEstimate | undefined) {
	const { downlink = 0, rtt = 0 } = network ?? {};
	return downlink >= FAST_DOWNLINK_MBPS && rtt <= SLOW_ROUND_TRIP_MS
		? {
				startLevel: -1,
				testBandwidth: false,
				abrEwmaDefaultEstimate: downlink * 700_000,
			}
		: { startLevel: 0 };
}

export function adaptivePlayerConfig(started: boolean) {
	return {
		enableWorker: true,
		preferManagedMediaSource: false,
		...startingQuality(
			(navigator as Navigator & { connection?: NetworkEstimate }).connection,
		),
		// After a jump there is nothing buffered, so the rendition chosen has to
		// arrive within about a second rather than within the default four.
		maxStarvationDelay: 1,
		maxLoadingDelay: 1,
		abrBandWidthUpFactor: 0.85,
		// Once someone watches, keep loading ahead, also while paused, and keep
		// what was played: a drop in the connection is then not noticed and
		// going back needs no download.
		maxBufferLength: SECONDS_AHEAD_BEFORE_PLAY,
		maxMaxBufferLength: started ? SECONDS_AHEAD : SECONDS_AHEAD_BEFORE_PLAY,
		maxBufferSize: 100_000_000,
		backBufferLength: SECONDS_AHEAD,
		fragLoadPolicy: {
			default: {
				maxTimeToFirstByteMs: 8000,
				maxLoadTimeMs: 60_000,
				timeoutRetry: { maxNumRetry: 6, retryDelayMs: 0, maxRetryDelayMs: 0 },
				errorRetry: {
					maxNumRetry: 8,
					retryDelayMs: RETRY_DELAY_MS,
					maxRetryDelayMs: MAX_RETRY_DELAY_MS,
				},
			},
		},
	};
}

export async function fetchAdaptiveStream(
	url: string,
	fetchImpl: typeof fetch = fetch,
): Promise<AdaptiveStream | null> {
	try {
		const response = await fetchImpl(url);
		if (response.status !== 200) return null;
		const stream = (await response.json()) as AdaptiveStream | null;
		return stream?.renditions?.length ? stream : null;
	} catch {
		return null;
	}
}

export function useAdaptivePlayback({
	videoRef,
	stream,
	refreshUrl,
	onUnavailable,
}: {
	videoRef: RefObject<HTMLVideoElement | null>;
	stream: AdaptiveStream | null;
	refreshUrl: string | undefined;
	onUnavailable: () => void;
}) {
	const onUnavailableRef = useRef(onUnavailable);
	onUnavailableRef.current = onUnavailable;

	useEffect(() => {
		const video = videoRef.current;
		if (!video || !stream) return;

		const intent = trackPlaybackIntent(video);
		let started = !video.paused;
		let stopped = false;
		let hls: Hls | null = null;
		let revokePlaylists: (() => void) | null = null;
		let cancelRestore: (() => void) | null = null;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		let mediaRecoveries = 0;
		let refreshes = 0;
		let refreshing = false;
		let failedStarts = 0;
		let hasLoadedMedia = false;

		const clearRetry = () => {
			if (retryTimer) clearTimeout(retryTimer);
			retryTimer = null;
		};
		const detach = () => {
			clearRetry();
			hls?.destroy();
			hls = null;
			revokePlaylists?.();
			revokePlaylists = null;
		};
		const giveUp = () => {
			if (stopped) return;
			stopped = true;
			const snapshot = capturePlayback(video, intent.isPlaying());
			detach();
			// The hold outlives this effect on purpose: it carries the viewer's
			// position over to the MP4 that replaces the stream.
			restorePlaybackOnLoad(video, snapshot);
			onUnavailableRef.current();
		};

		const refresh = async () => {
			if (refreshing || stopped) return;
			if (!refreshUrl || refreshes >= MAX_STREAM_REFRESHES) {
				giveUp();
				return;
			}
			refreshing = true;
			refreshes += 1;
			const fresh = await fetchAdaptiveStream(refreshUrl);
			refreshing = false;
			if (stopped) return;
			if (!fresh) {
				giveUp();
				return;
			}
			const snapshot = capturePlayback(video, intent.isPlaying());
			const previousRestore = cancelRestore;
			cancelRestore = restorePlaybackOnLoad(video, snapshot);
			previousRestore?.();
			detach();
			attach(fresh, snapshot.time);
		};

		const handleError = (_event: string, data: ErrorData) => {
			const status = data.response?.code;
			if (status === 403 || status === 404 || status === 410) {
				void refresh();
				return;
			}
			if (!data.fatal) return;
			if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
				if (!hasLoadedMedia && ++failedStarts >= MAX_FAILED_STARTS) {
					giveUp();
					return;
				}
				clearRetry();
				retryTimer = setTimeout(() => hls?.startLoad(), RETRY_DELAY_MS);
				return;
			}
			if (
				data.type === Hls.ErrorTypes.MEDIA_ERROR &&
				mediaRecoveries++ < MAX_MEDIA_RECOVERIES
			) {
				hls?.recoverMediaError();
				return;
			}
			console.error("Adaptive playback failed, using the MP4", data.details);
			giveUp();
		};

		const attach = (next: AdaptiveStream, startPosition: number) => {
			const playlists = createAdaptivePlaylists(next);
			revokePlaylists = playlists.revoke;
			hls = new Hls({
				...adaptivePlayerConfig(started),
				startPosition: startPosition > 0 ? startPosition : -1,
			});
			hls.on(Hls.Events.ERROR, handleError);
			hls.on(Hls.Events.FRAG_BUFFERED, () => {
				hasLoadedMedia = true;
			});
			hls.loadSource(playlists.masterUrl);
			hls.attachMedia(video);
		};

		const handlePlay = () => {
			started = true;
			if (hls) hls.config.maxMaxBufferLength = SECONDS_AHEAD;
		};
		const handleOnline = () => {
			clearRetry();
			hls?.startLoad();
		};

		video.addEventListener("play", handlePlay);
		window.addEventListener("online", handleOnline);
		attach(stream, video.currentTime);

		return () => {
			stopped = true;
			video.removeEventListener("play", handlePlay);
			window.removeEventListener("online", handleOnline);
			intent.stop();
			cancelRestore?.();
			detach();
		};
	}, [stream, refreshUrl, videoRef]);
}
