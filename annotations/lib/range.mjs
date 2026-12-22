import { decodeHTML } from "../reader/vendor/libraries.mjs";
import { anchorAt } from "./anchor.mjs";
const ambiguous =
  "This passage can't be located uniquely in the HTML source — ask the agent to change it instead";
export const escapeHTML = (s) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export function block(source, anchor) {
  if (!anchor.sourceLines) throw Error("No source lines for this passage");
  const [a, b] = anchor.sourceLines,
    lines = source.split("\n");
  const pos = a === 1 ? 0 : lines.slice(0, a - 1).join("\n").length + 1;
  return {
    pos,
    text: lines
      .slice(a - 1, b)
      .join("\n")
      .replace(/\r$/, ""),
  };
}
// Map decoded UTF-16 offsets back to complete source entities, preserving raw bytes for undo.
export function htmlSpans(source, doc, { start, end }) {
  const spans = [];
  for (const s of doc.segments) {
    if (s.end <= start || s.start >= end) continue;
    const loc = s.node.sourceCodeLocation;
    if (!loc) throw Error(ambiguous);
    const raw = source.slice(loc.startOffset, loc.endOffset);
    const offsets = [loc.startOffset];
    for (let i = 0; i < raw.length;) {
      const token =
        raw.slice(i).match(/^(?:&(?:#x[\da-f]+|#\d+|[a-z]\w*);|\r\n)/i)?.[0] ||
        raw[i];
      i += token.length;
      const length = token === "\r\n" ? 1 : decodeHTML(token).length;
      for (let j = 0; j < length; j++) offsets.push(loc.startOffset + i);
    }
    if (offsets.length !== s.raw.length + 1) throw Error(ambiguous);
    let containerEnd;
    for (let node = s.node.parentNode; node; node = node.parentNode) {
      if (
        ["table", "ul", "ol", "dl", "pre", "svg", "math"].includes(
          node.tagName,
        ) ||
        (containerEnd != null && /^(p|h[1-6])$/.test(node.tagName))
      )
        containerEnd = node.sourceCodeLocation?.endOffset;
    }
    spans.push({
      containerEnd,
      pos: offsets[s.offsets[Math.max(start - s.start, 0)]],
      end: offsets[s.offsets[Math.min(end, s.end) - s.start - 1] + 1],
      block: s.block?.sourceCodeLocation?.endOffset,
    });
  }
  return spans;
}
export function markdownRange(source, doc, a) {
  const { pos, text } = block(source, a);
  const first = doc.segments.find((s) => s.end > a.start);
  const start =
    doc.segments.find((s) => s.lines?.[0] === a.sourceLines[0])?.start ??
    first.start;
  const prior = doc.plain.slice(start, a.start).split(a.quote).length - 1;
  let offset = -1;
  for (let i = 0; i <= prior; i++) {
    offset = text.indexOf(a.quote, offset + 1);
    if (offset < 0) return;
  }
  if (
    text.split(a.quote).length !==
    doc.plain
      .slice(
        start,
        doc.segments.filter((s) => s.lines?.[1] === a.sourceLines[1]).at(-1)
          ?.end,
      )
      .split(a.quote).length
  )
    return;
  return { pos: pos + offset, end: pos + offset + a.quote.length };
}

export function uniqueHTML(source, doc, a) {
  const spans = htmlSpans(source, doc, a);
  const decoded = decodeHTML(source);
  if (
    spans.length !== 1 ||
    decoded.indexOf(a.quote) !== decoded.lastIndexOf(a.quote)
  )
    throw Error(ambiguous);
  const { pos, end } = spans[0];
  if (decodeHTML(source.slice(pos, end)) !== a.quote) throw Error(ambiguous);
  return { pos, end };
}
export function suggestionRange(source, doc, anchor, old, html) {
  if (anchor.state === "orphaned") throw Error("Passage no longer found");
  const i = anchor.quote.indexOf(old);
  if (i < 0) throw Error("Suggestion outside quote");
  if (i !== anchor.quote.lastIndexOf(old))
    throw Error("Repeated suggestion text, quote a longer passage");
  const a = anchorAt(doc, anchor.start + i, anchor.start + i + old.length);
  if (a.quote !== old)
    throw Error("Quote exact words without surrounding whitespace");
  const span = html
    ? uniqueHTML(source, doc, a)
    : markdownRange(source, doc, a);
  if (!span)
    throw Error(
      "Suggestion spans formatting. Quote plain text within one source block.",
    );
  return { a, ...span };
}
