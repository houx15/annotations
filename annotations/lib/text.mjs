const blocks =
  /^(p|div|section|article|li|h[1-6]|pre|blockquote|tr|td|th|header|footer|main|aside|br|hr|dt|dd|figcaption|address|nav|summary|caption)$/;
export function walk(body) {
  let plain = "",
    pending = "",
    section = "",
    segments = [];
  function visit(node, lines, block) {
    const tag = node.nodeName.toLowerCase();
    if (/^(script|style|template|noscript)$/.test(tag)) return;
    const boundary = blocks.test(tag);
    if (boundary) {
      pending = "\n";
      block = node;
    }
    const map =
      node.getAttribute?.("data-lines") ||
      node.attrs?.find((a) => a.name === "data-lines")?.value;
    if (map) lines = map.split(",").map(Number);
    const from = plain.length,
      index = segments.length;
    if (tag === "#text") {
      const raw = node.nodeValue ?? node.value;
      const offsets = [];
      let start;
      for (let i = 0; i < raw.length; i++) {
        if (/\s/.test(raw[i])) {
          pending ||= " ";
          continue;
        }
        if (plain && pending) {
          if (start !== undefined) offsets.push(i - 1);
          plain += pending;
        }
        pending = "";
        start ??= plain.length;
        offsets.push(i);
        plain += raw[i];
      }
      if (start !== undefined)
        segments.push({
          start,
          end: plain.length,
          raw,
          offsets,
          node,
          lines,
          section,
          block,
        });
    } else
      for (const child of node.childNodes || []) visit(child, lines, block);
    if (/^h[1-6]$/.test(tag)) {
      section = plain.slice(from).trim();
      for (let i = index; i < segments.length; i++)
        segments[i].section = section;
    }
    if (boundary) pending = "\n";
  }
  visit(body);
  return { plain, segments };
}
// Count overlaps as well, matching the candidate search in relocate().
export function occurrences(text, quote) {
  if (!quote) throw Error("Expected a nonempty quote");
  let count = 0;
  for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1))
    count++;
  return count;
}
export function anchorAt(doc, start, end) {
  const { plain, segments } = doc;
  while (start < end && /\s/.test(plain[start])) start++;
  while (end > start && /\s/.test(plain[end - 1])) end--;
  if (start < 0 || end > plain.length || !(start < end))
    throw Error("Select a passage");
  const first = segments.find((s) => s.end > start),
    last = segments.find((s) => s.end >= end);
  const quote = plain.slice(start, end).replace(/\s+/g, " ");
  const count = occurrences(plain.replace(/\s/g, " "), quote);
  return {
    quote,
    repeated: count > 1,
    ...(count > 1 ? { occurrences: count } : {}),
    prefix: plain.slice(Math.max(0, start - 32), start),
    suffix: plain.slice(end, end + 32),
    start,
    end,
    ...(first.lines && last.lines
      ? { sourceLines: [first.lines[0], last.lines[1]] }
      : {}),
    section: first.section,
    state: "anchored",
  };
}
