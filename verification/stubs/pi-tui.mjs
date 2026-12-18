// Tests can construct these components without a terminal.
// The hyperlink functions report no hyperlink support and leave text unchanged.
export class Container {}
export class Markdown {}
export class Spacer {}
export class Text {}

export function getCapabilities() {
  return { images: null, trueColor: false, hyperlinks: false };
}

export function hyperlink(text, url) {
  return text;
}
