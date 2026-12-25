// Tests can construct these components without a terminal.
// The hyperlink functions report no hyperlink support and leave text unchanged.
export class Container {}
export class Markdown {}
export class Spacer {}
export class Text {}
export class VStack { constructor() { throw new Error("Use the real pi-tui to lay out components."); } }

// Tests preloading this stub do not draw rows.
export function getKeybindings() { throw new Error("Use the real pi-tui to read key bindings."); }
export function matchesKey() { throw new Error("Use the real pi-tui to read keys."); }
export function wrapTextWithAnsi() { throw new Error("Use the real pi-tui to wrap transcript text."); }
export function visibleWidth() { throw new Error("Use the real pi-tui to measure text."); }
export function truncateToWidth() { throw new Error("Use the real pi-tui to fit text."); }
export function stripTerminalSequences() { throw new Error("Use the real pi-tui to read terminal text."); }
export function sliceByColumn() { throw new Error("Use the real pi-tui to slice terminal text."); }

export function getCapabilities() {
  return { images: null, trueColor: false, hyperlinks: false };
}

export function hyperlink(text, url) {
  return text;
}
