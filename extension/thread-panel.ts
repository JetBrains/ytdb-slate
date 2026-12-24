import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, Container, Spacer, Text, VStack, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { prepareRowLine, protectDisplay } from "./render.ts";
import { displayLabel } from "./state.ts";
import type { ThreadOccupancy } from "./threads.ts";

export const THREAD_PANEL_WIDGET = "slate-thread-panel";
const EMPTY = "No threads are running. This panel shows running threads and their tasks.";
const LTR = "\u200e";
const ISOLATE = "\u2066";
const END_ISOLATE = "\u2069";
const VERTICAL = /[|¦ǀǁˈˌ\u030d\u030e\u0329\u0348׀ߊᅵᛁ‖\u20d2\u20d3∣∥⍿⎅⎜⎟⎢⎥⎪⎮⎸⎹⏐⏽│┃┆┇┊┋╎╏║╵╷╹╻╽╿❘❙❚⦀⫯⫰⫴⫵⫶⸾︱︲｜￨\u{1cc90}\u{1ce13}-\u{1ce15}]/gu;

type Dim = (text: string) => string;
const plain: Dim = (text) => text;
const cut = (text: string, width: number) => stripTerminalSequences(truncateToWidth(text, width, "…"));

function label(value: string | undefined): string {
	return prepareRowLine(protectDisplay(displayLabel(value), true), " ").replace(/ +/gu, " ").replace(VERTICAL, "/");
}

function duration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	const ss = String(seconds % 60).padStart(2, "0");
	return minutes < 60 ? `${minutes}:${ss}` : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${ss}`;
}

export function renderThreadPanel(state: ThreadOccupancy, now: number, width: number, rows: number, dim = plain): string[] {
	const lineLimit = Math.min(3, Math.floor(rows / 5));
	if (width < 1 || lineLimit < 1) return [];
	if (!state.running.length && !state.waiting) return [dim(cut(EMPTY, width))];
	const count = `${state.running.length} running${state.waiting ? `, ${state.waiting} waiting` : ""}`;
	const summary = () => [dim(cut(count, width))];
	const entries = state.running.slice(0, 8).map((thread) => ({ ...thread, time: duration(now - thread.started) }));
	let columns = width >= 78 ? 3 : width >= 51 ? 2 : 1;
	let cellWidth = width;
	let shown = 0;
	let withCount = false;
	for (; columns >= 1; columns--) {
		cellWidth = Math.floor((width - 3 * (columns - 1)) / columns);
		const capacity = columns * lineLimit;
		shown = Math.min(entries.length, capacity);
		while (shown > 0) {
			withCount = state.waiting > 0 || shown < state.running.length;
			const lines = Math.ceil((shown + Number(withCount)) / columns);
			if (shown + Number(withCount) <= capacity && entries.slice(0, shown).every((entry, i) => {
				const start = Math.floor(i / lines) * lines;
				const idWidth = Math.max(...entries.slice(start, Math.min(start + lines, shown)).map(({ id }) => id.length));
				return idWidth + 1 + entry.time.length <= cellWidth;
			})) break;
			shown--;
		}
		withCount = state.waiting > 0 || shown < state.running.length;
		if (columns === 1 || !withCount || visibleWidth(count) <= cellWidth) break;
	}
	if (!shown) return summary();
	const lines = Math.ceil((shown + Number(withCount)) / columns);
	const output = Array.from({ length: lines }, () => "");
	for (let i = 0; i < shown + Number(withCount); i++) {
		const row = i % lines;
		const entry = i < shown ? entries[i] : undefined;
		let text = count;
		let details = "";
		if (entry) {
			const start = i - row;
			const idWidth = Math.max(...entries.slice(start, Math.min(start + lines, shown)).map(({ id }) => id.length));
			const prefix = `${entry.id.padStart(idWidth)} ${entry.time}`;
			const description = label(entry.label);
			const full = description ? `${prefix} ${description}` : prefix;
			text = prefix.length === cellWidth ? prefix : cut(full, cellWidth);
			if (entry.model && entry.effort && text === full) {
				const suffix = ` ${label(entry.model)} ${label(entry.effort)}`;
				if (visibleWidth(full + suffix) <= cellWidth) details = suffix;
			}
		} else if (visibleWidth(text) > cellWidth) {
			text = cut(text, cellWidth);
		}
		const padding = i + lines < shown + Number(withCount) ? " ".repeat(Math.max(0, cellWidth - visibleWidth(text + details))) : "";
		const cell = entry ? text + (details ? dim(details) : "") : dim((i >= lines ? LTR : "") + text);
		output[row] = output[row]! + (i >= lines ? ` ${LTR}${dim("|")} ` : "") + ISOLATE + cell + END_ISOLATE + padding;
	}
	return output.every((line) => visibleWidth(prepareRowLine(line, " ")) <= width) ? output : summary();
}

// Pi uses this symbol to expose the children of its layout components.
const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");
interface LayoutNode {
	type: string;
	entries?: readonly { component: Component }[];
	component?: Component;
}
interface PanelTui extends TUI {
	readonly layoutRoot?: Component;
	readonly implicitScrollView?: Component;
	readonly stopped?: boolean;
	setLayoutRoot?(root: Component): void;
}

function search(root: Component, part: Component): { present: boolean; opaque: boolean } {
	const pending = [root];
	const seen = new Set<Component>();
	let opaque = false;
	while (pending.length) {
		const component = pending.pop()!;
		if (component === part) return { present: true, opaque };
		if (seen.has(component)) continue;
		seen.add(component);
		const describe = (component as Component & { [LAYOUT_NODE]?: () => LayoutNode })[LAYOUT_NODE];
		if (describe) {
			const node = describe.call(component);
			if (node.type === "scroll" && node.component) pending.push(node.component);
			else if ((node.type === "vstack" || node.type === "hstack") && node.entries) {
				for (let i = node.entries.length - 1; i >= 0; i--) pending.push(node.entries[i]!.component);
			} else opaque = true;
		} else if (component instanceof Container && component.render === Container.prototype.render) {
			for (const child of component.children) pending.push(child);
		} else if (component.render !== Text.prototype.render && component.render !== Spacer.prototype.render) opaque = true;
	}
	return { present: false, opaque };
}

const NOTICE = "slate: The running thread panel is unavailable in this session.";

export function createThreadPanelSession(read: () => ThreadOccupancy) {
	let ended = false;
	let current: { stop(removeWidget: boolean): void } | undefined;

	function setMode(on: boolean, ctx: ExtensionContext): void {
		if (!on) {
			current?.stop(true);
			return;
		}
		if (ended || current) return;
		let host: PanelTui | undefined;
		let theme: Theme | undefined;
		let timer: ReturnType<typeof setInterval> | undefined;
		let restore: { wrapper: VStack; root: Component; part: Component } | undefined;
		let renderer: Component | undefined;
		let stopped = false;
		let notified = false;
		let snapshot: ThreadOccupancy;
		let now: number;
		let lastDraw: { width: number; columns: number; text: string } | undefined;
		const notice = () => {
			if (notified) return;
			notified = true;
			try { ctx.ui.notify(NOTICE, "warning"); } catch { /* The session can already be gone. */ }
		};
		const stop = (removeWidget: boolean) => {
			if (stopped) return;
			stopped = true;
			current = undefined;
			clearInterval(timer);
			try {
				if (host?.mode === "fullscreen" && restore) {
					if (host.layoutRoot === restore.wrapper) host.setLayoutRoot?.(restore.root);
					else host.requestRender();
				}
			} catch {
				ended = true;
				notice();
			}
			host = undefined;
			theme = undefined;
			restore = undefined;
			if (removeWidget) {
				try { ctx.ui.setWidget(THREAD_PANEL_WIDGET, undefined); } catch {
					ended = true;
					notice();
				}
			}
		};
		const fail = () => {
			if (stopped) return;
			ended = true;
			stop(false);
			notice();
		};
		const sample = () => {
			snapshot = read();
			now = performance.now();
		};
		const visible = () => !stopped && host?.mode === "fullscreen" && host.stopped === false;
		const createPart = (): Component => {
			const part: Component = {
				invalidate() {},
				render(width) {
					try {
						if (!visible() || restore?.part !== part) return [];
						const { rows, columns } = host!.terminal;
						const lines = renderThreadPanel(snapshot, now, width, rows, (text) => theme!.fg("dim", text));
						lastDraw = { width, columns, text: lines.map(stripTerminalSequences).join("\n") };
						return lines;
					} catch {
						fail();
						return [];
					}
				},
			};
			return part;
		};
		const checkLayout = (): boolean => {
			if (host?.mode !== "fullscreen") return false;
			const root = host.layoutRoot;
			if (typeof host.setLayoutRoot !== "function" || !root || typeof root !== "object" ||
				typeof root.render !== "function" || typeof root.invalidate !== "function" || typeof host.stopped !== "boolean") {
				throw new Error(NOTICE);
			}
			if (restore) {
				const { present, opaque } = search(root, restore.part);
				if (present) return false;
				// A new renderer cannot inherit Slate's old wrapper from Pi.
				if (renderer === host.implicitScrollView && opaque) throw new Error(NOTICE);
			}
			renderer = host.implicitScrollView;
			const part = createPart();
			const wrapper = new VStack([
				{ component: part, shrink: 0 },
				{ component: root, basis: 0, grow: 1, minSize: 0 },
			]);
			// A parent can measure this stack through render. On the normal screen,
			// the part returns no lines and Pi still gets the original transcript.
			wrapper.render = (width) => [...part.render(width), ...root.render(width)];
			restore = { wrapper, root, part };
			lastDraw = undefined;
			host.setLayoutRoot(wrapper);
			return true;
		};
		const tick = () => {
			if (stopped) return;
			try {
				sample();
				if (checkLayout() || !visible()) return;
				const { columns, rows } = host!.terminal;
				const width = lastDraw?.columns === columns ? lastDraw.width : columns;
				const text = renderThreadPanel(snapshot, now, width, rows).join("\n");
				if (text !== (lastDraw?.text ?? "")) host!.requestRender();
			} catch { fail(); }
		};
		try {
			if (ctx.mode !== "tui") return;
			current = { stop };
			sample();
			ctx.ui.setWidget(THREAD_PANEL_WIDGET, (tui, colors) => {
				if (!stopped) {
					host = tui;
					theme = colors;
					try { checkLayout(); } catch { fail(); }
				}
				return { render: () => [], invalidate() {}, dispose() {
					if (stopped) return;
					ended = true;
					stop(false);
				} };
			}, { placement: "aboveEditor" });
			if (!stopped) {
				timer = setInterval(tick, 1000);
				timer.unref();
			}
		} catch { fail(); }
	}

	return { setMode, shutdown() {
		ended = true;
		current?.stop(false);
	} };
}
