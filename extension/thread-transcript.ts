import { getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, matchesKey, truncateToWidth, type Component, type EditorComponent,
	type OverlayHandle, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { createTranscriptClick, formatThreadContext, formatThreadCost, formatThreadModel, formatThreadTime } from "./render.ts";
import type { SlateStore, ThreadRecord } from "./state.ts";
import type { ThreadManager } from "./threads.ts";
import { isMissingTranscript, TranscriptReader } from "./transcript-file.ts";
import { transcriptText, TranscriptRow, TranscriptRows, wrapTranscript } from "./transcript-rows.ts";

const statusLabel = {
	queued: "Waiting", running: "Running", successful: "Done", failed: "Failed", cancelled: "Stopped",
};

type Cursor = { row: TranscriptRow; line: number };
const WIDGET = "slate-thread-transcript-host";

type FocusTUI = TUI & {
	getFocusedComponent(): Component | null;
	readonly stopped?: boolean;
	getScreenLines?(): readonly string[];
};

function focusedEditor(tui: FocusTUI, ctx: ExtensionContext): EditorComponent | undefined {
	const component = tui.getFocusedComponent() as Partial<EditorComponent> | null;
	if (typeof component?.setText !== "function" || typeof component.getText !== "function" ||
		typeof component.onSubmit !== "function") return undefined;
	// Pi reads its main editor through this method even when a question has focus.
	const key = typeof component.getExpandedText === "function" ? "getExpandedText" : "getText";
	const original = component[key]!;
	const descriptor = Object.getOwnPropertyDescriptor(component, key);
	let read = false;
	try {
		Object.defineProperty(component, key, { configurable: true, value() {
			read = true;
			return original.call(component);
		} });
		try { ctx.ui.getEditorText(); }
		finally {
			if (descriptor) Object.defineProperty(component, key, descriptor);
			else Reflect.deleteProperty(component, key);
		}
	} catch { return undefined; }
	return read ? component as EditorComponent : undefined;
}

export class TranscriptDialog implements Component {
	private focus = false;
	private closed = false;
	private running = true;
	private status: ThreadRecord["status"] = "running";
	private reader = new TranscriptReader();
	private rows: TranscriptRows;
	private task: TranscriptRow;
	private position?: Cursor & { fromEnd?: number };
	private painted: Cursor[] = [];
	private noticeText = "";
	private notice = new TranscriptRow(({ width }) => this.noticeText ? wrapTranscript(this.noticeText, width) : []);
	private overrides = new Set<TranscriptRow>();
	private unread = false;
	private expanded: boolean;
	private thinking: boolean;
	private version = 0;
	private width = 1;
	private page = 1;
	private timer?: ReturnType<typeof setInterval>;
	private fileSeen = false;
	private keys = getKeybindings();

	constructor(privateArgs: {
		tui: TUI; ctx: ExtensionContext; theme: Theme; thread: ThreadRecord; store: SlateStore;
		manager: ThreadManager; close: (reason?: string) => void;
	}) {
		this.args = privateArgs;
		const { ctx, tui, theme, thread } = privateArgs;
		const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
		this.expanded = ctx.ui.getToolsExpanded();
		this.thinking = !settings.getHideThinkingBlock();
		const task = (thread.episodeId && privateArgs.store.episodes?.get(thread.episodeId)?.task) || thread.task;
		this.rows = new TranscriptRows(tui, theme, ctx.cwd, settings, task, thread.taskPrefixLength);
		this.task = new TranscriptRow(({ width }) => this.rows.taskRow || !task ? [] :
			this.rows.taskLines(width, task));
	}

	private args: {
		tui: TUI; ctx: ExtensionContext; theme: Theme; thread: ThreadRecord; store: SlateStore;
		manager: ThreadManager; close: (reason?: string) => void;
	};

	get focused(): boolean { return this.focus; }
	set focused(value: boolean) {
		if (this.focus && !value) queueMicrotask(() => {
			if (!this.closed) this.args.close("Transcript closed because another component took input.");
		});
		this.focus = value;
	}

	invalidate(): void { this.version++; }

	read(): void {
		const { ctx, thread, store, manager } = this.args;
		this.status = manager.inspectionStatus(thread);
		this.running = this.status === "running";
		const ref = manager.inspectionTranscript(thread);
		if (ref && (this.running || !this.fileSeen || this.reader.pendingFinalRead)) {
			try {
				const taskRow = this.rows.taskRow;
				this.reader.read(ctx.cwd, ref, entry => {
					if (this.rows.append(entry) && this.position) this.unread = true;
				}, !this.running);
				if (this.rows.taskRow !== taskRow) this.task.refresh();
				this.fileSeen = true;
			} catch (error) {
				if (!isMissingTranscript(error) || this.fileSeen || thread.transcript) throw error;
			}
		}
		this.rows.setSettled(!this.running && (!ref || !this.reader.pendingFinalRead));
		this.task.next = this.rows.first;
		if (this.rows.first) this.rows.first.prev = this.task;
		if (this.rows.taskRow && this.position?.row === this.task) this.position.row = this.rows.taskRow;
		const notes = [
			...(!this.running && store.threads.get(thread.id) !== thread ? ["Slate no longer has this thread."] : []),
			...(!this.running && thread.outcomeReason ? [thread.outcomeReason] : []),
			...(this.reader.damaged || this.rows.damaged ? ["Warning: The transcript contains a damaged record."] : []),
			...manager.inspectionWarnings(thread).map(warning => `Warning: ${warning}`),
		].map(line => transcriptText(line, true)).join("\n");
		const last = this.rows.last ?? this.task;
		if (notes) { last.next = this.notice; this.notice.prev = last; }
		if (notes !== this.noticeText) {
			this.noticeText = notes;
			this.notice.refresh();
		}
	}

	start(): void {
		this.timer = setInterval(() => {
			if (this.closed) return;
			try { this.read(); this.args.tui.requestRender(); }
			catch { this.args.close("Slate could not read the linked transcript."); }
		}, 150);
		this.timer.unref();
	}

	dispose(): void {
		this.closed = true;
		clearInterval(this.timer);
	}

	private get drawStyle() {
		return { width: this.width, thinking: this.thinking, expanded: this.expanded, version: this.version };
	}

	private lines(row: TranscriptRow): string[] { return row.lines(this.drawStyle); }

	private collect(start: Cursor, amount: number): Cursor[] {
		const result: Cursor[] = [];
		let row: TranscriptRow | undefined = start.row;
		let line = start.line;
		while (row && result.length < amount) {
			const lines = this.lines(row);
			for (; line < lines.length && result.length < amount; line++) result.push({ row, line });
			row = row.next;
			line = 0;
		}
		return result;
	}

	private backwards(row: TranscriptRow | undefined, line: number, amount: number): Cursor[] {
		const result: Cursor[] = [];
		while (row && result.length < amount) {
			for (let i = Math.min(line, this.lines(row).length - 1); i >= 0 && result.length < amount; i--) {
				result.push({ row, line: i });
			}
			row = row.prev;
			line = Infinity;
		}
		return result;
	}

	private tail(): Cursor[] {
		return this.backwards(this.noticeText ? this.notice : this.rows.last ?? this.task, Infinity, this.page).reverse();
	}

	private pending(amount: number): Cursor[] | undefined {
		const cursor = this.position;
		if (!cursor) return undefined;
		const index = cursor.fromEnd === undefined ? cursor.line : cursor.row.content(this.drawStyle).lines.length - cursor.fromEnd;
		const line = Math.max(0, Math.min(index, this.lines(cursor.row).length - 1));
		return this.collect({ row: cursor.row, line }, amount);
	}

	private remember(cursor: Cursor | undefined): void {
		const content = cursor?.row.content(this.drawStyle);
		this.position = cursor && content && cursor.line >= content.textEnd ?
			{ ...cursor, fromEnd: content.lines.length - cursor.line } : cursor;
	}

	private keepNoteIndex(row?: TranscriptRow): void {
		if (this.position?.fromEnd === undefined || (row && row !== this.position.row)) return;
		const top = this.pending(1)?.[0];
		if (top?.row === this.position.row && transcriptText(this.lines(top.row)[top.line] ?? "").trim()) this.position = top;
	}

	private move(delta: number): void {
		const pending = this.pending(this.page + 1);
		const start = pending && pending.length > this.page ? pending[0] : this.tail()[0];
		if (!start) return;
		if (delta < 0) {
			const lines = this.backwards(start.row, start.line, 1 - delta);
			if (lines.length > 1) this.remember(lines.at(-1));
		} else if (delta > 0) {
			const lines = this.collect(start, delta + this.page + 1);
			this.remember(lines.length <= delta + this.page ? undefined : lines[delta]);
			if (!this.position) this.unread = false;
		}
	}

	handleInput(data: string): void {
		if (!this.focus || this.closed) return;
		if (matchesKey(data, "escape")) return;
		if (matchesKey(data, "q")) { this.args.close(); return; }
		if (matchesKey(data, "up")) this.move(-1);
		else if (matchesKey(data, "down")) this.move(1);
		else if (matchesKey(data, "pageDown") || matchesKey(data, "space")) this.move(this.page);
		else if (matchesKey(data, "pageUp") || matchesKey(data, "b")) this.move(-this.page);
		else if (matchesKey(data, "g")) this.position = { row: this.task, line: 0 };
		else if (matchesKey(data, "shift+g") || data === "G") { this.position = undefined; this.unread = false; }
		else if (matchesKey(data, "t")) { this.thinking = !this.thinking; this.invalidate(); }
		else if (matchesKey(data, "o") || this.keys.matches(data, "app.tools.expand")) {
			this.keepNoteIndex();
			this.expanded = !this.expanded;
			for (const row of this.overrides) row.expanded = undefined;
			this.overrides.clear();
			this.invalidate();
		}
		this.args.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (!this.focus || this.args.tui.mode !== "fullscreen") return;
		if (event.type === "wheel") {
			this.move(Math.sign(event.wheelDelta ?? 0));
			return { handled: true };
		}
		const target = this.painted[event.y - 1];
		const row = target?.row;
		if (event.type === "click" && event.button === "left" && target && row?.tool && this.lines(row)[target.line] !== "") {
			this.keepNoteIndex(row);
			row.expanded = !(row.expanded ?? this.expanded);
			this.overrides.add(row);
			row.refresh();
			return { handled: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		if (this.closed || !this.focus) return [];
		try {
			const { tui, thread, theme, manager } = this.args;
			this.width = width;
			const height = tui.terminal.rows;
			const { timeMs, costUsd, contextTokens } = manager.inspectionValues(thread);
			const scripts = this.running ? this.rows.backgroundCount : 0;
			const header = [`Slate thread ${thread.id}`, statusLabel[this.status],
				scripts ? `${scripts} background script${scripts === 1 ? "" : "s"}` : "",
				timeMs === undefined ? "" : formatThreadTime(timeMs),
				formatThreadModel(transcriptText(thread.selectedModel ?? "", true), transcriptText(thread.selectedEffort ?? "", true)),
				formatThreadCost(costUsd), formatThreadContext(contextTokens)].filter(Boolean).join(" | ");
			const limit = (text: string) => truncateToWidth(text, width);
			const keys = this.keys.getKeys("app.tools.expand").join("/");
			if (height >= 3) {
				this.page = height - 2;
				const visible = this.pending(this.page + 1);
				if (visible && visible.length > this.page) {
					this.painted = visible.slice(0, this.page);
					this.remember(this.painted[0]);
				} else {
					this.position = undefined;
					this.unread = false;
					this.painted = this.tail();
				}
			}
			const footer = `${this.unread ? "New messages | " : ""}q Back  o${keys ? "/" + keys : ""} Output  t Thinking  ↑↓ Line  Space/b Page  g/G Start/End`;
			if (height < 3) return [theme.fg("accent", limit(transcriptText(header, true))), limit(footer)].slice(0, height);
			const body = this.painted.map(({ row, line }) => this.lines(row)[line] ?? "");
			const fill = " ".repeat(width);
			return [
				theme.fg("accent", limit(transcriptText(header, true))),
				...body.map(limit), ...Array<string>(this.page - body.length).fill(""),
				theme.fg("accent", limit(footer)),
			].map(line => line || fill);
		} catch {
			queueMicrotask(() => { if (!this.closed) this.args.close("Slate could not draw the transcript dialog."); });
			return [];
		}
	}
}

export function registerThreadTranscript(pi: ExtensionAPI, store: SlateStore, currentManager: () => ThreadManager) {
	let host: { tui: FocusTUI; theme: Theme } | undefined;
	let context: ExtensionContext | undefined;
	let close: ((reason?: string) => void) | undefined;
	let epoch = 0;
	const click = createTranscriptClick(id => { if (context) open(id, context); });
	const stop = () => {
		epoch++;
		click.clear();
		close?.();
		host = undefined;
	};
	const bindHost = (ctx: ExtensionContext) => {
		// A widget supplies the current renderer without adding a wait for input.
		ctx.ui.setWidget(WIDGET, (tui, theme) => {
			const surface = tui as FocusTUI;
			if (typeof surface.getFocusedComponent === "function") host = { tui: surface, theme };
			return { render: () => [], invalidate() {}, dispose: stop };
		});
		return host;
	};

	const interactive = (ctx: ExtensionContext) => {
		if (ctx.hasUI && ctx.mode === "tui") return true;
		const message = "Thread inspection needs an interactive terminal.";
		if (ctx.hasUI) ctx.ui.notify(message, "info");
		else console.warn(message);
		return false;
	};
	const description = (thread: ThreadRecord) => transcriptText(thread.description || "No description", true);
	pi.registerCommand("threads", {
		description: "List active Slate threads",
		handler: async (_args, ctx) => {
			if (!interactive(ctx)) return;
			const manager = currentManager();
			const sessionId = ctx.sessionManager.getSessionId();
			const active = manager.inspectionThreads().flatMap(thread => {
				if (!sessionId || thread.sessionId !== sessionId) return [];
				const status = manager.inspectionStatus(thread);
				return status === "queued" || status === "running"
					? [transcriptText(`${thread.id}  ${statusLabel[status]}  ${description(thread)}`, true)] : [];
			});
			ctx.ui.notify(active.length ? ["Active threads", ...active].join("\n") : "No active threads.", "info");
		},
	});
	pi.registerCommand("thread", {
		description: "Read a Slate thread transcript",
		getArgumentCompletions: prefix => {
			const sessionId = context?.sessionManager.getSessionId();
			if (!sessionId) return [];
			const threads = currentManager().inspectionThreads()
				.filter(thread => thread.sessionId === sessionId && thread.id.startsWith(prefix));
			return threads.some(thread => thread.id === prefix) ? [] :
				threads.map(thread => ({ value: thread.id, label: thread.id, description: description(thread) }));
		},
		handler: async (args, ctx) => open(args.trim(), ctx),
	});

	function open(id: string, ctx: ExtensionContext) {
		if (!interactive(ctx)) return;
		const notify = (text: string) => ctx.ui.notify(transcriptText(text, true), "info");
		if (!id) return notify("Use /thread followed by a thread ID, such as /thread t42.");
		const manager = currentManager();
		const thread = manager.inspectionThread(id);
		if (!thread) return notify(`Unknown thread ${id}.`);
		const sessionId = ctx.sessionManager.getSessionId();
		if (!sessionId || thread.sessionId !== sessionId) return notify(`Thread ${id} belongs to an earlier session.`);
		const status = manager.inspectionStatus(thread);
		if (status === "queued") return notify(`Thread ${id} waits for a free slot and has no messages yet.`);
		if (status === "cancelled" && thread.status === "queued") return notify(`Thread ${id} stopped while waiting.`);
		if (status !== "running" && !manager.inspectionTranscript(thread)) return notify(`No saved transcript is available for thread ${id}.`);
		if (close) return notify("A thread transcript is already open.");
		const surface = bindHost(ctx);
		const editor = surface && focusedEditor(surface.tui, ctx);
		const busy = "The transcript did not open because the editor does not have input.";
		if (!editor || !surface) return notify(busy);
		const ticket = ++epoch;
		setImmediate(() => {
			if (epoch !== ticket || close || host !== surface) return;
			if (manager.inspectionThread(id) !== thread) return notify(`Unknown thread ${id}.`);
			const { tui, theme } = surface;
			if (tui.getFocusedComponent() !== editor) return notify(busy);
			let handle: OverlayHandle | undefined;
			let dialog: TranscriptDialog | undefined;
			const finish = (reason?: string) => {
				if (close === finish) close = undefined;
				dialog?.dispose();
				handle?.hide();
				if (reason) notify(reason);
			};
			try {
				if (manager.inspectionStatus(thread) !== "running" && !manager.inspectionTranscript(thread)) {
					return notify(`No saved transcript is available for thread ${id}.`);
				}
				dialog = new TranscriptDialog({ tui, ctx, theme, thread, manager, store, close: finish });
				dialog.read();
				if (tui.getFocusedComponent() !== editor) return finish(busy);
				handle = tui.showOverlay(dialog, { anchor: "top-left", width: "100%", maxHeight: "100%" });
				close = finish;
				dialog.start();
			} catch (error) {
				finish(isMissingTranscript(error) ? `The linked transcript file for thread ${id} is missing.`
					: `Slate could not open the linked transcript for thread ${id}.`);
			}
		});
	}
	return {
		visible: () => context !== undefined && host?.tui.mode === "fullscreen" && host.tui.stopped === false,
		paintedLine: (row: number) => host?.tui.getScreenLines?.()[row],
		click,
		start(ctx: ExtensionContext) {
			stop();
			context = ctx;
			if (ctx.hasUI && ctx.mode === "tui" && typeof ctx.ui.setWidget === "function") {
				bindHost(ctx);
			}
		},
		shutdown() { context = undefined; stop(); },
	};
}
