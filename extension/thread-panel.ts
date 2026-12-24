import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, Container, Spacer, Text, VStack, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { prepareRowLine, protectDisplay } from "./render.ts";
import type { ThreadOccupancy } from "./threads.ts";

export const THREAD_PANEL_WIDGET = "slate-thread-panel";
const EMPTY = "No threads are running. This panel shows running threads and their tasks.";
const LTR = "\u200e";
const ISOLATE = "\u2066";
const END_ISOLATE = "\u2069";
const VERTICAL = new RegExp(`[${[
	// Box Drawing, including corners, junctions and short vertical ends.
	"2502-2503 2506-2507 250a-254b 254e-254f 2551-2570 2575 2577 2579 257b 257d 257f",
	// Block Elements and Symbols for Legacy Computing.
	"2588-2590 2595 1fb70-1fb75 1fb7c-1fb7f 1fb87-1fb8b 1fb94 1fbaf 1fbb7-1fbb8 1cc90 1ce13-1ce15",
	// Miscellaneous Technical, including brackets built from pieces.
	"237f 2385 239b-23ae 23b8-23b9 23be-23cc 23d0 23ed-23ef 23f8 23fd",
	// Mathematical Operators, Supplemental Mathematical Operators and Miscellaneous Mathematical Symbols.
	"2223-2226 22a2-22a3 22a6-22af 22d5 22f3-22f4 22fb-22fc",
	"2ade 2ae2-2ae6 2aef-2af0 2af2-2af6 2afc 2afe-2aff",
	"2980 298b-2990 2999-299a 29b6-29b7 29cf-29d0 29de",
	// Dingbats, CJK brackets, vertical forms and width variants.
	"2758-275a 2772-2773 2e20-2e21 2e3e 2e55-2e58 2f01 2f05 300c-300f 31d1 31da 4e28 4e85 fe31-fe34 ff3b ff3d ff5c ff62-ff63 ffe8",
	// Hangul letter I, Latin clicks, Hebrew paseq and other single strokes.
	"007c 00a6 01c0-01c3 02c8 02cc 05c0 07ca 1175 16c1 2016 20d2-20d3 3163 ffdc",
].join(" ").replace(/[0-9a-f]+/gu, hex => `\\u{${hex}}`).replaceAll(" ", "")}]`, "gu");
const segments = new Intl.Segmenter();
const emoji = /[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\ufe0e\ufe0f]/u;
const panelSpace = /^[\p{White_Space}\u2800]$/u;
const standardEmoji = new RegExp(String.raw`^\p{RGI_Emoji}$`, "v");
const labelSpecial = new RegExp(String.raw`\p{RGI_Emoji}|[\p{White_Space}\u2800\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]`, "gv");

type Dim = (text: string) => string;
const plain: Dim = (text) => text;
const cut = (text: string, width: number) => stripTerminalSequences(truncateToWidth(text, width, "…"));

function splitSpacing(text: string): string {
	if (/^[\x20-\x7e]*$/u.test(text)) return text;
	let result = "";
	for (const { segment } of segments.segment(text)) {
		const points = [...segment];
		const widths = points.map(visibleWidth);
		if (points.length > 1 && !emoji.test(segment) && widths.reduce((sum, width) => sum + width, 0) > visibleWidth(segment)) {
			// End a group only before a spacing character. Keep its accents attached.
			result += points.map((point, i) => i > 0 && widths[i] ? LTR + point : point).join("");
		} else result += segment;
	}
	return result;
}

function label(value: string | undefined): string {
	// Keep format characters only inside standard emoji sequences.
	const plainText = (value ?? "").normalize("NFC")
		.replace(labelSpecial, point => panelSpace.test(point) ? " " : standardEmoji.test(point) ? point : "")
		.replace(/ +/gu, " ").trim();
	if (!/[^\p{White_Space}\p{Mark}]/u.test(plainText)) return "";
	const text = prepareRowLine(protectDisplay(plainText, true), " ").replace(VERTICAL, "/");
	return splitSpacing(text);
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

function describeLayout(component: Component): LayoutNode | undefined {
	return (component as Component & { [LAYOUT_NODE]?: () => LayoutNode })[LAYOUT_NODE]?.();
}

function search(root: Component, part?: Component, prior?: ReadonlySet<Component>) {
	const pending = [root];
	const seen = new Set<Component>();
	let opaque = false;
	while (pending.length) {
		const component = pending.pop()!;
		if (component === part) return { present: true, opaque, seen };
		if (seen.has(component) || prior?.has(component)) continue;
		seen.add(component);
		const node = describeLayout(component);
		if (node) {
			if (node.type === "scroll" && node.component) pending.push(node.component);
			else if ((node.type === "vstack" || node.type === "hstack") && node.entries) {
				for (let i = node.entries.length - 1; i >= 0; i--) pending.push(node.entries[i]!.component);
			} else opaque = true;
		} else if (component instanceof Container && component.render === Container.prototype.render) {
			for (const child of component.children) pending.push(child);
		} else if (component.render !== Text.prototype.render && component.render !== Spacer.prototype.render) opaque = true;
	}
	return { present: false, opaque, seen };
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
		let restore: { wrapper: VStack; root: Component; part: Component; entries: readonly unknown[]; prior: ReadonlySet<Component> } | undefined;
		let renderer: Component | undefined;
		let stopped = false;
		let notified = false;
		let snapshot: ThreadOccupancy;
		let now: number;
		let lastDraw: { width: number; columns: number } | undefined;
		let lastText = "";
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
					const { wrapper, root, entries } = restore;
					const currentEntries = describeLayout(wrapper)?.entries;
					const released = currentEntries?.length === entries.length && currentEntries.every((entry, i) => entry === entries[i]);
					if (host.layoutRoot === wrapper && released) host.setLayoutRoot?.(root);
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
						lastDraw = { width, columns };
						lastText = lines.map(stripTerminalSequences).join("\n");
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
			const { present, opaque, seen } = search(root, restore?.part);
			if (present) return false;
			// A new renderer cannot inherit Slate's wrapper. On the same renderer,
			// only an opaque branch outside the prior layout can hide the part.
			if (restore && opaque && renderer === host.implicitScrollView && search(root, restore.part, restore.prior).opaque) {
				throw new Error(NOTICE);
			}
			renderer = host.implicitScrollView;
			const part = createPart();
			const wrapper = new VStack([
				{ component: part, shrink: 0 },
				{ component: root, basis: 0, grow: 1, minSize: 0 },
			]);
			// A parent can measure this stack through render. On the normal screen,
			// the part returns no lines and Pi still gets the original transcript.
			wrapper.render = (width) => wrapper.children.flatMap(child => child.render(width));
			restore = { wrapper, root, part, entries: describeLayout(wrapper)!.entries!.slice(), prior: seen };
			lastDraw = undefined;
			lastText = "";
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
				if (text !== lastText) {
					lastText = text;
					host!.requestRender();
				}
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
