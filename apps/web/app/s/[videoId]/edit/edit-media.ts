import type { VideoTimelinePiece } from "@/lib/video-edits";
import { isMediaTimeHeld } from "../_components/media-source-refresh";

const PIECE_END_LEAD_SECONDS = 0.02;
const SEEK_TOLERANCE_SECONDS = 0.04;
const FORWARDED_EVENTS = [
	"timeupdate",
	"seeking",
	"seeked",
	"loadedmetadata",
	"play",
	"pause",
	"ended",
] as const;

/**
 * Plays a timeline made of several files as if it were one video: the current
 * video plus one element per inserted file, switched as the time crosses from
 * one piece to the next. It has the part of HTMLVideoElement the editor uses.
 */
export class EditMedia extends EventTarget {
	private pieces: VideoTimelinePiece[] = [];
	private readonly inserts = new Map<string, HTMLVideoElement>();
	private readonly detachers = new Map<HTMLVideoElement, () => void>();
	private index = 0;
	private frameId = 0;

	constructor(readonly base: HTMLVideoElement) {
		super();
		this.listen(base);
		const syncVolume = () => {
			for (const insert of this.inserts.values()) this.copyVolume(insert);
		};
		base.addEventListener("volumechange", syncVolume);
		const detach = this.detachers.get(base);
		this.detachers.set(base, () => {
			detach?.();
			base.removeEventListener("volumechange", syncVolume);
		});
	}

	setInsertElement(insertId: string, element: HTMLVideoElement | null) {
		const previous = this.inserts.get(insertId);
		if (previous === element) return;
		if (previous) {
			this.detachers.get(previous)?.();
			this.detachers.delete(previous);
			this.inserts.delete(insertId);
		}
		if (!element) return;
		this.inserts.set(insertId, element);
		this.copyVolume(element);
		this.listen(element);
	}

	setPieces(pieces: VideoTimelinePiece[]) {
		if (JSON.stringify(pieces) === JSON.stringify(this.pieces)) return;
		this.active?.pause();
		this.pieces = pieces;
		this.index = 0;
		this.dispatchEvent(new Event("piecechange"));
	}

	dispose() {
		cancelAnimationFrame(this.frameId);
		for (const detach of this.detachers.values()) detach();
		this.detachers.clear();
		for (const insert of this.inserts.values()) insert.pause();
		this.inserts.clear();
	}

	get activeInsertId() {
		return this.pieces[this.index]?.insert?.id ?? null;
	}

	get isTimeHeld() {
		return this.activeInsertId === null && isMediaTimeHeld(this.base);
	}

	get duration() {
		return this.pieces.reduce(
			(total, piece) => total + piece.end - piece.start,
			0,
		);
	}

	get paused() {
		return this.active?.paused ?? true;
	}

	get ended() {
		return this.index === this.pieces.length - 1 && !!this.active?.ended;
	}

	get seeking() {
		return this.active?.seeking ?? false;
	}

	get muted() {
		return this.base.muted;
	}

	set muted(value: boolean) {
		this.base.muted = value;
		for (const insert of this.inserts.values()) insert.muted = value;
	}

	get currentTime() {
		const piece = this.pieces[this.index];
		const element = this.active;
		if (!piece || !element) return 0;
		const played = element.currentTime - piece.start;
		return (
			this.getOffset(this.index) +
			Math.min(Math.max(played, 0), piece.end - piece.start)
		);
	}

	set currentTime(time: number) {
		let offset = 0;
		let index = 0;
		for (const [candidate, piece] of this.pieces.entries()) {
			index = candidate;
			const pieceEnd = offset + piece.end - piece.start;
			if (time < pieceEnd || candidate === this.pieces.length - 1) break;
			offset = pieceEnd;
		}
		const piece = this.pieces[index];
		if (!piece) return;
		this.show(index, piece.start + Math.max(0, time - offset), 0);
	}

	async play() {
		await this.active?.play();
	}

	pause() {
		this.active?.pause();
	}

	private get active() {
		const piece = this.pieces[this.index];
		if (!piece) return null;
		return piece.insert
			? (this.inserts.get(piece.insert.id) ?? null)
			: this.base;
	}

	private getOffset(index: number) {
		let offset = 0;
		for (const piece of this.pieces.slice(0, index))
			offset += piece.end - piece.start;
		return offset;
	}

	private show(index: number, mediaTime: number, tolerance: number) {
		const previous = this.active;
		const wasPlaying = previous !== null && !previous.paused;
		const changed = index !== this.index;
		this.index = index;
		const next = this.active;
		if (next && Math.abs(next.currentTime - mediaTime) > tolerance)
			next.currentTime = mediaTime;
		if (previous !== next) {
			previous?.pause();
			if (wasPlaying) void next?.play().catch(() => {});
		}
		if (changed) this.dispatchEvent(new Event("piecechange"));
	}

	private continueToNextPiece(element: HTMLVideoElement) {
		const piece = this.pieces[this.index];
		const next = this.pieces[this.index + 1];
		if (!piece || !next) return false;
		if (
			!element.ended &&
			element.currentTime < piece.end - PIECE_END_LEAD_SECONDS
		)
			return false;
		const wasEnded = element.ended;
		this.show(this.index + 1, next.start, SEEK_TOLERANCE_SECONDS);
		if (wasEnded) void this.active?.play().catch(() => {});
		return true;
	}

	private readonly followPlayback = () => {
		const element = this.active;
		if (!element || element.paused) return;
		if (!element.seeking) this.continueToNextPiece(element);
		this.frameId = requestAnimationFrame(this.followPlayback);
	};

	private listen(element: HTMLVideoElement) {
		const handle = (event: Event) => {
			if (element !== this.active) return;
			if (
				(event.type === "pause" || event.type === "ended") &&
				element.ended &&
				this.pieces[this.index + 1]
			) {
				if (event.type === "ended") this.continueToNextPiece(element);
				return;
			}
			if (event.type === "play") {
				cancelAnimationFrame(this.frameId);
				this.frameId = requestAnimationFrame(this.followPlayback);
			}
			this.dispatchEvent(new Event(event.type));
		};
		for (const type of FORWARDED_EVENTS) element.addEventListener(type, handle);
		this.detachers.set(element, () => {
			for (const type of FORWARDED_EVENTS)
				element.removeEventListener(type, handle);
		});
	}

	private copyVolume(element: HTMLVideoElement) {
		element.volume = this.base.volume;
		element.muted = this.base.muted;
	}
}
