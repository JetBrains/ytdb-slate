import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, type TuiMouseEvent, Container, VStack, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type createTranscriptClick, prepareRowLine, protectDisplay } from "./render.ts";
import type { ThreadOccupancy } from "./threads.ts";

export const THREAD_PANEL_WIDGET = "slate-thread-panel";
const EMPTY = "No running threads. Click a thread here or [transcript] in its row to read it.";
const LTR = "\u200e";
const ISOLATE = "\u2066";
const END_ISOLATE = "\u2069";
const VERTICAL = new RegExp(`[${[
	// Box Drawing forms with only vertical strokes or a full-height vertical stroke.
	"2502-2503 2506-2507 250a-250b 251c-252b 253c-254b 254e-254f 2551 255e-2563 256a-256c 2575 2577 2579 257b 257d 257f 1fbaf",
	// Vertical blocks, including blocks that fill only part of the column.
	"2588-2590 2595 1fb70-1fb75 1fb87-1fb8b",
	// Standalone bars and strokes across the character blocks.
	"007c 00a6 01c0 01c1 02c8 02cc 05c0 07ca 1175 16c1 2016 20d2-20d3 2223 2225 239c 239f 23a2 23a5 23aa 23ae 23b8-23b9 23d0 23fd",
	"2758-275a 2980 2999 2af4 2afc 2afe-2aff 2e3e 2f01 3163 31d1 4e28 fe31-fe33 ff5c ffdc ffe8",
].join(" ").replace(/[0-9a-f]+/gu, hex => `\\u{${hex}}`).replaceAll(" ", "")}]`, "gu");
const segments = new Intl.Segmenter();
const hangulTail = /^[\u1160-\u11ff\ud7b0-\ud7ff]$/u;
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
		if (points.length === 1 || standardEmoji.test(segment)) {
			result += segment;
			continue;
		}
		// Hangul vowels and final letters occupy no extra cells after a leading letter.
		const widths = points.map(point => hangulTail.test(point) ? 0 : visibleWidth(point));
		if (widths.reduce((sum, width) => sum + width, 0) > visibleWidth(segment)) {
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

type PanelTarget = { row: number; start: number; end: number; id: string };

export function renderThreadPanel(state: ThreadOccupancy, now: number, width: number, rows: number, dim = plain,
	targets?: PanelTarget[], border = dim): string[] {
	const lineLimit = Math.min(3, Math.floor(rows / 5));
	if (width < 1 || lineLimit < 1) return [];
	const lines = renderPanelContent(state, now, width, lineLimit, dim, targets);
	while (lines.length < lineLimit) lines.push("");
	if (rows >= 6) lines.push(border("─".repeat(width)));
	return lines;
}

type PanelEntry = { id: string; label: string; time: string };

function fitEntries(entries: PanelEntry[], shown: number, lines: number, width: number): PanelEntry[] {
	const widths = new Set(entries.map(entry => entry.id.length));
	const fitted: PanelEntry[] = [];
	let first = 0;
	while (fitted.length < shown) {
		const size = Math.min(lines, shown - fitted.length);
		let end = entries.length + 1;
		let column: PanelEntry[] = [];
		for (const idWidth of widths) {
			const candidate: PanelEntry[] = [];
			for (let i = first; i < end - 1; i++) {
				const entry = entries[i]!;
				if (entry.id.length > idWidth || idWidth + 1 + entry.time.length > width) continue;
				candidate.push(entry);
				if (candidate.length === size) {
					end = i + 1;
					column = candidate;
					break;
				}
			}
			// Finish each column as early as possible to leave more entries for the next.
			if (end === first + size) break;
		}
		if (!column.length) return [];
		fitted.push(...column);
		first = end;
	}
	return fitted;
}

function renderPanelContent(state: ThreadOccupancy, now: number, width: number, lineLimit: number, dim: Dim,
	targets?: PanelTarget[]): string[] {
	if (!state.running.length && !state.waiting) return [dim(cut(EMPTY, width))];
	const count = `${state.running.length} running${state.waiting ? `, ${state.waiting} waiting` : ""}`;
	const summary = () => [dim(cut(count, width))];
	const entries = state.running.map(({ id, label, started }) => ({ id, label, time: duration(now - started) }));
	const maxColumns = width >= 78 ? 3 : width >= 51 ? 2 : 1;
	let best: { width: number; lines: number; entries: PanelEntry[]; withCount: boolean } | undefined;
	for (let columns = 1; columns <= maxColumns; columns++) {
		const cellWidth = Math.floor((width - 3 * (columns - 1)) / columns);
		const capacity = columns * lineLimit;
		for (let shown = Math.min(entries.length, capacity); shown > (best?.entries.length ?? 0); shown--) {
			const withCount = state.waiting > 0 || shown < entries.length;
			if (withCount && (shown === capacity || (columns > 1 && visibleWidth(count) > cellWidth))) continue;
			const lines = Math.ceil((shown + Number(withCount)) / columns);
			const fitted = fitEntries(entries, shown, lines, cellWidth);
			if (!fitted.length) continue;
			best = { width: cellWidth, lines, entries: fitted, withCount };
			break;
		}
		if (best?.entries.length === entries.length) break;
	}
	if (!best) return summary();
	const { width: cellWidth, lines, entries: shown, withCount } = best;
	const cells = shown.length + Number(withCount);
	const output = Array.from({ length: lines }, () => "");
	const entriesDrawn: PanelTarget[] = [];
	for (let i = 0; i < cells; i++) {
		const row = i % lines;
		const entry = shown[i];
		let text = count;
		if (entry) {
			const start = i - row;
			const idWidth = Math.max(...shown.slice(start, start + lines).map(({ id }) => id.length));
			const prefix = `${entry.id.padStart(idWidth)} ${entry.time}`;
			const description = label(entry.label);
			const space = cellWidth - prefix.length - 1;
			text = space > 0 && description ? `${prefix} ${cut(description, space)}` : prefix;
		} else if (visibleWidth(text) > cellWidth) {
			text = cut(text, cellWidth);
		}
		const textWidth = visibleWidth(text);
		const padding = i + lines < cells ? " ".repeat(Math.max(0, cellWidth - textWidth)) : "";
		if (targets && entry) {
			const start = Math.floor(i / lines) * (cellWidth + 3);
			entriesDrawn.push({ row, start: start + text.length - text.trimStart().length,
				end: start + textWidth, id: entry.id });
		}
		const cell = entry ? text : dim((i >= lines ? LTR : "") + text);
		output[row] = output[row]! + (i >= lines ? ` ${LTR}${dim("|")} ` : "") + ISOLATE + cell + END_ISOLATE + padding;
	}
	if (!output.every((line) => visibleWidth(prepareRowLine(line, " ")) <= width)) return summary();
	targets?.push(...entriesDrawn);
	return output;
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
	readonly stopped?: boolean;
	readonly currentLayout?: { width: number; height: number; renderCache?: Map<Component, Map<number, string[]>> };
	setLayoutRoot?(root: Component): void;
}

function describeLayout(component: Component): LayoutNode | undefined {
	return (component as Component & { [LAYOUT_NODE]?: () => LayoutNode })[LAYOUT_NODE]?.();
}

function containsPart(root: Component, part: Component): boolean {
	const pending = [root];
	const seen = new Set<Component>();
	while (pending.length) {
		const component = pending.pop()!;
		if (component === part) return true;
		if (seen.has(component)) continue;
		seen.add(component);
		const node = describeLayout(component);
		if (node?.type === "scroll" && node.component) pending.push(node.component);
		else if ((node?.type === "vstack" || node?.type === "hstack") && node.entries) {
			for (const { component: child } of node.entries) pending.push(child);
		} else if (!node && component instanceof Container && component.render === Container.prototype.render) {
			for (const child of component.children) pending.push(child);
		}
	}
	return false;
}

const NOTICE = "slate: The running thread panel is unavailable in this session.";

export function createThreadPanelSession(read: () => ThreadOccupancy,
	click?: ReturnType<typeof createTranscriptClick>) {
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
		let restore: { wrapper: VStack; root: Component; part: Component; entries: readonly unknown[] } | undefined;
		let misses = 0;
		let stopped = false;
		let notified = false;
		let snapshot: ThreadOccupancy;
		let now: number;
		let lastDraw: { width: number; columns: number } | undefined;
		let lastText = "";
		const targetsByLines = new WeakMap<string[], PanelTarget[]>();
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
				handleMouse(event: TuiMouseEvent) {
					const frame = host?.currentLayout;
					if (!visible() || restore?.part !== part || !frame ||
						frame.width !== host!.terminal.columns || frame.height !== host!.terminal.rows) return;
					// Measurement can render new lines before Pi paints them.
					const lines = frame.renderCache?.get(part)?.get(event.width);
					const target = lines && targetsByLines.get(lines)?.find(({ row, start, end }) =>
						event.y === row && event.x >= start && event.x < end);
					return click?.(event, part, target?.id);
				},
				render(width) {
					try {
						if (!visible() || restore?.part !== part) return [];
						const { rows, columns } = host!.terminal;
						const targets: PanelTarget[] = [];
						const lines = renderThreadPanel(snapshot, now, width, rows, (text) => theme!.fg("dim", text), targets,
							(text) => (ctx.ui.theme ?? theme!).fg("borderMuted", text));
						targetsByLines.set(lines, targets);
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
			if (restore) {
				if (containsPart(root, restore.part)) {
					misses = 0;
					return false;
				}
				if (++misses === 10) throw new Error(NOTICE);
			}
			const part = createPart();
			const wrapper = new VStack([
				{ component: part, shrink: 0 },
				{ component: root, basis: 0, grow: 1, minSize: 0 },
			]);
			// A parent can measure this stack through render. On the normal screen,
			// the part returns no lines and Pi still gets the original transcript.
			wrapper.render = (width) => wrapper.children.flatMap(child => child.render(width));
			restore = { wrapper, root, part, entries: describeLayout(wrapper)!.entries!.slice() };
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
