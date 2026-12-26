// A finished recording in several qualities, each one a single fragmented MP4
// read in two-second byte ranges. The server hands over this compact index and
// the player writes the HLS playlists itself: nothing but media travels between
// opening the page and the first frame, and each quality needs one signed URL.
export type AdaptiveRendition = {
	name: string;
	file: string;
	width: number;
	height: number;
	codecs: string;
	init: string;
	durations: number[];
	sizes: number[];
};

export type AdaptiveIndex = {
	version: 1;
	source: { key: string; etag: string };
	folder: string;
	renditions: AdaptiveRendition[];
};

export type AdaptiveStream = {
	renditions: (AdaptiveRendition & { url: string })[];
};

const PEAK_WINDOW_SEGMENTS = 3;

const isPositiveNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value > 0;

function isRendition(value: unknown): value is AdaptiveRendition {
	if (typeof value !== "object" || value === null) return false;
	const rendition = value as Record<string, unknown>;
	const { durations, sizes } = rendition;
	return (
		typeof rendition.name === "string" &&
		typeof rendition.file === "string" &&
		/^[a-z0-9-]+\.mp4$/.test(rendition.file) &&
		typeof rendition.codecs === "string" &&
		/^[\w.,-]+$/.test(rendition.codecs) &&
		typeof rendition.init === "string" &&
		/^[A-Za-z0-9+/]+=*$/.test(rendition.init) &&
		isPositiveNumber(rendition.width) &&
		isPositiveNumber(rendition.height) &&
		Array.isArray(durations) &&
		Array.isArray(sizes) &&
		durations.length > 0 &&
		durations.length === sizes.length &&
		durations.every(isPositiveNumber) &&
		sizes.every(isPositiveNumber)
	);
}

export function parseAdaptiveIndex(text: string): AdaptiveIndex | null {
	try {
		const value = JSON.parse(text) as Partial<AdaptiveIndex> | null;
		if (value?.version !== 1 || !Array.isArray(value.renditions)) return null;
		if (value.renditions.length === 0 || !value.renditions.every(isRendition))
			return null;
		if (
			typeof value.source?.key !== "string" ||
			typeof value.source.etag !== "string" ||
			typeof value.folder !== "string" ||
			!/^[a-z0-9-]+$/.test(value.folder)
		)
			return null;
		return {
			version: 1,
			source: { key: value.source.key, etag: value.source.etag },
			folder: value.folder,
			renditions: value.renditions,
		};
	} catch {
		return null;
	}
}

const initLength = (init: string) =>
	(init.length / 4) * 3 - (init.match(/=+$/)?.[0].length ?? 0);

export function measureBandwidth(
	rendition: Pick<AdaptiveRendition, "durations" | "sizes">,
): { average: number; peak: number } {
	const { durations, sizes } = rendition;
	const rate = (from: number, to: number) => {
		let bytes = 0;
		let seconds = 0;
		for (let index = from; index < to; index++) {
			bytes += sizes[index] ?? 0;
			seconds += durations[index] ?? 0;
		}
		return seconds > 0 ? (bytes * 8) / seconds : 0;
	};
	const average = rate(0, sizes.length);
	let peak = average;
	for (let from = 0; from + PEAK_WINDOW_SEGMENTS <= sizes.length; from++)
		peak = Math.max(peak, rate(from, from + PEAK_WINDOW_SEGMENTS));
	return { average: Math.ceil(average), peak: Math.ceil(peak) };
}

export function renditionPlaylist(
	rendition: AdaptiveRendition & { url: string },
	initUrl: string,
): string {
	const { durations, init, sizes, url } = rendition;
	const lines = [
		"#EXTM3U",
		"#EXT-X-VERSION:7",
		`#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(Math.max(...durations)))}`,
		"#EXT-X-MEDIA-SEQUENCE:0",
		"#EXT-X-PLAYLIST-TYPE:VOD",
		"#EXT-X-INDEPENDENT-SEGMENTS",
		`#EXT-X-MAP:URI="${initUrl}"`,
	];
	let offset = initLength(init);
	sizes.forEach((size, index) => {
		lines.push(
			`#EXTINF:${(durations[index] ?? 0).toFixed(6)},`,
			`#EXT-X-BYTERANGE:${size}@${offset}`,
			url,
		);
		offset += size;
	});
	lines.push("#EXT-X-ENDLIST", "");
	return lines.join("\n");
}

export function masterPlaylist(
	stream: AdaptiveStream,
	playlistUrl: (rendition: AdaptiveRendition & { url: string }) => string,
): string {
	const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS"];
	for (const rendition of stream.renditions) {
		const { average, peak } = measureBandwidth(rendition);
		lines.push(
			`#EXT-X-STREAM-INF:BANDWIDTH=${peak},AVERAGE-BANDWIDTH=${average},RESOLUTION=${rendition.width}x${rendition.height},CODECS="${rendition.codecs}",NAME="${rendition.name}"`,
			playlistUrl(rendition),
		);
	}
	return `${lines.join("\n")}\n`;
}

export function createAdaptivePlaylists(stream: AdaptiveStream): {
	masterUrl: string;
	revoke: () => void;
} {
	const urls: string[] = [];
	const publish = (
		content: BlobPart,
		type = "application/vnd.apple.mpegurl",
	) => {
		const url = URL.createObjectURL(new Blob([content], { type }));
		urls.push(url);
		return url;
	};
	const masterUrl = publish(
		masterPlaylist(stream, (rendition) =>
			publish(
				renditionPlaylist(
					rendition,
					publish(
						Uint8Array.from(atob(rendition.init), (char) => char.charCodeAt(0)),
						"video/mp4",
					),
				),
			),
		),
	);
	return {
		masterUrl,
		revoke: () => {
			for (const url of urls) URL.revokeObjectURL(url);
		},
	};
}
