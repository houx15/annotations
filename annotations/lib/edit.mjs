import fs from "node:fs";
import { decodeHTML } from "../reader/vendor/libraries.mjs";
import { add, atomic, now, hash } from "./sidecar.mjs";
import { anchorAt, extract, mapEdit } from "./anchor.mjs";
const stale = "The file changed, reopen to edit";
import { block, escapeHTML, uniqueHTML, suggestionRange } from "./range.mjs";
export function edit(file, data, source, doc, p) {
  const item = data.items.find((i) => i.id === p.id && !i.deleted);
  const suggestion = item?.thread[p.index]?.suggestion;
  if (["accept", "reject"].includes(p.action)) {
    if (suggestion?.state !== "pending")
      throw Error("Suggestion already reviewed");
    if (p.action === "reject") {
      suggestion.state = "rejected";
      return item;
    }
  }
  if (data.documentHash !== p.digest) throw Error(stale);
  const html = data.documentType === "html";
  let pos,
    before,
    after = p.text,
    a;
  if (p.action === "revert") {
    if (item?.kind !== "edit" || item.status !== "applied") throw Error(stale);
    pos = item.pos;
    before = item.after;
    after = item.before;
    if (!before && item.afterHash !== data.documentHash) throw Error(stale);
    item.status = "reverted";
  } else {
    a = suggestion ? item.anchor : anchorAt(doc(), p.start, p.end);
    if (a.state === "orphaned") throw Error(stale);
    if (suggestion) {
      const range = suggestionRange(source, doc(), a, suggestion.old, html);
      a = range.a;
      pos = range.pos;
      before = source.slice(pos, range.end);
      after = html ? escapeHTML(suggestion.new) : suggestion.new;
      suggestion.state = "accepted";
    } else if (html) {
      const span = uniqueHTML(source, doc(), a);
      pos = span.pos;
      before = source.slice(pos, span.end);
      after = escapeHTML(after);
    } else {
      ({ pos, text: before } = block(source, a));
      if (before !== p.before) throw Error(stale);
      if (source.includes("\r\n")) after = after.replace(/\r?\n/g, "\r\n");
    }
  }
  if (
    typeof after !== "string" ||
    source.slice(pos, pos + before.length) !== before ||
    fs.readFileSync(file, "utf8") !== source
  )
    throw Error(stale);
  const next = source.slice(0, pos) + after + source.slice(pos + before.length);
  const parsed = extract(next, data.documentType);
  // A Markdown block editor may change several independent words. Its whole
  // source block is not a single replacement in the rendered document.
  const span =
    p.action === "revert"
      ? item.blockEdit
        ? null
        : item.anchor
      : html || suggestion
        ? a
        : null;
  mapEdit(data.items, doc(), parsed, span, html ? decodeHTML(after) : after);
  data.documentHash = hash(next);
  let result = item;
  if (a) {
    const replacement = html ? decodeHTML(after) : after;
    const ix = parsed.plain.indexOf(replacement, a.start);
    if (replacement.trim() && ix === a.start) {
      a = anchorAt(parsed, ix, ix + replacement.length);
    } else if (!html && !suggestion) {
      const segs = parsed.segments.filter(
        (s) =>
          s.lines?.[0] >= a.sourceLines[0] &&
          s.lines[1] < a.sourceLines[0] + after.split("\n").length,
      );
      if (segs.length) a = anchorAt(parsed, segs[0].start, segs.at(-1).end);
      else a = { ...a, state: "orphaned" };
    } else a = { ...a, state: "orphaned" };
    result = add(data, "edit", a, {
      blockEdit: !html && !suggestion,
      before,
      after,
      pos,
      by: "user",
      at: now(),
      afterHash: hash(next),
    });
  }
  atomic(file, next);
  return result;
}
