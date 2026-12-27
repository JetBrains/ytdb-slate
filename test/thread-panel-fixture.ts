import { Container, type Component, Text } from "@earendil-works/pi-tui";

const pi = import.meta.resolve("@earendil-works/pi-coding-agent");
const { createChatViewport } = await import(new URL("modes/interactive/chat-viewport.js", pi).href);
const { ThemedText } = await import(new URL("modes/interactive/components/themed-text.js", pi).href);
export const { renderLayoutFrame } = await import(new URL("layout.js", import.meta.resolve("@earendil-works/pi-tui")).href);

export function panelViewport(editor?: Component) {
	const regions = Array.from({ length: 5 }, () => new Container());
	const replace = () => {
		for (const [i, region] of regions.entries()) {
			region.clear();
			region.addChild(new ThemedText(() => `Pi region ${i}`, 0, 0));
		}
	};
	replace();
	const view = createChatViewport({
		document: new Text("transcript", 0, 0), pendingMessages: new Container(),
		status: regions[0], editor: editor ?? regions[1], footer: regions[2],
		widgetsAbove: regions[3], widgetsBelow: regions[4], scrollbar: "none",
	}) as { root: Component; transcript: Component };
	return { ...view, replace };
}
