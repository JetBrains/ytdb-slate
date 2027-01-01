import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Limit routine display updates to one per second. */
export class ThreadProgress<T> {
	private timer?: ReturnType<typeof setTimeout>;
	private pending?: () => T;
	private next = -Infinity;
	private closed = false;
	private readonly send: (value: T) => void;
	private readonly warn: (error: unknown, value?: T) => void;
	private readonly now: () => number;

	constructor(send: (value: T) => void, warn: (error: unknown, value?: T) => void, now = () => performance.now()) {
		this.send = send;
		this.warn = warn;
		this.now = now;
	}

	update(snapshot: () => T, final = false, immediate = false): void {
		if (this.closed) return;
		if (final) this.close();
		else if (immediate) this.clear();
		else {
			const remaining = this.next - this.now();
			if (remaining > 0 || this.timer !== undefined) {
				this.pending = snapshot;
				this.timer ??= setTimeout(() => {
					const newest = this.pending;
					this.clear();
					if (newest) this.update(newest);
				}, Math.max(1, Math.ceil(remaining))).unref();
				return;
			}
		}
		this.next = this.now() + 1000;
		let value: T | undefined;
		try {
			value = snapshot();
			this.send(value);
		} catch (error) {
			this.warn(error, value);
		}
	}

	private clear(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.pending = undefined;
	}

	close(): void {
		this.closed = true;
		this.clear();
	}
}

const MODE_MARK = "slate-thread-regular-mode-warning";
const MODE_WARNING = 'pi uses the regular display mode. When a part of a thread row outside the visible area changes, pi clears the terminal history and prints the session again. The screen can flicker and the scroll position can move. To avoid this, set "tuiMode" to "fullscreen" in the pi settings.';
const unsavedMarks = new Set<string>();

export function threadModeWarning(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (!ctx.hasUI || ctx.mode !== "tui") return;
	let sessionId: string;
	try {
		sessionId = ctx.sessionManager.getSessionId();
		if (!sessionId || unsavedMarks.has(sessionId) || ctx.sessionManager.getEntries().some(entry =>
			entry.type === "custom" && entry.customType === MODE_MARK && entry.data === sessionId)) return;
		let mode: unknown;
		try {
			// Pi calls the factory synchronously. The component draws no lines.
			ctx.ui.setWidget(MODE_MARK, tui => {
				mode = tui.mode;
				return { render: () => [], invalidate() {} };
			});
		} finally {
			ctx.ui.setWidget(MODE_MARK, undefined);
		}
		if (mode !== "regular") return;
	} catch { return; }
	try { pi.appendEntry(MODE_MARK, sessionId); } catch { unsavedMarks.add(sessionId); }
	try { ctx.ui.notify(MODE_WARNING, "warning"); } catch { /* The call can still run. */ }
}
