/** A run of plain text, or a web address to render as a link. */
export type TextSegment = { kind: "text"; text: string } | { kind: "link"; href: string };

const HTTPS_URL = /https:\/\/[^\s<>"'`]+/g;
/** Sentence punctuation that ends a URL written in prose rather than belonging to it. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/;

/**
 * Splits text so its `https://` addresses can render as links: an error's remedy names
 * where to go (ChatGPT's usage page, OpenAI's billing page), and a plain-text address is
 * one the user has to copy by hand. Only `https://` is recognised.
 */
export function splitLinks(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(HTTPS_URL)) {
    const href = match[0].replace(TRAILING_PUNCTUATION, "");
    const start = match.index ?? 0;
    if (start > last) segments.push({ kind: "text", text: text.slice(last, start) });
    segments.push({ kind: "link", href });
    last = start + href.length;
  }
  if (last < text.length) segments.push({ kind: "text", text: text.slice(last) });
  return segments;
}

/** Replaces the element's content with the text, its `https://` addresses as links. */
export function setTextWithLinks(el: HTMLElement, text: string): void {
  el.empty();
  for (const segment of splitLinks(text)) {
    if (segment.kind === "text") el.appendText(segment.text);
    else el.createEl("a", { text: segment.href, href: segment.href });
  }
}
