import fs from "node:fs";
import { transaction, atomic, hash, refresh } from "./sidecar.mjs";
import { block, escapeHTML, htmlSpans, markdownRange } from "./range.mjs";
import { Diff } from "../reader/vendor/libraries.mjs";
const compact = (s) =>
  escapeHTML(s.replaceAll("\0", "�").replace(/\s+/g, " "))
    .replaceAll("![", "!&#91;")
    .replaceAll("~~}", "~&#126;}")
    .replaceAll("{==", "&#123;==")
    .replaceAll("==}", "==&#125;");
const highlights = {
  sage: "#b5c4a8",
  sand: "#d9c9a8",
  rose: "#d4b2ad",
  lavender: "#bdb5cc",
  blue: "#9fb1c2",
};

function containerBoundary(source, doc, a) {
  const [start, end] = a.sourceLines;
  const containers = doc.containers.filter(
    (c) => c.first <= end && c.last >= start,
  );
  if (!containers.length) return;
  const last = Math.max(end, ...containers.map((c) => c.last));
  const lines = source.split("\n");
  for (const c of containers)
    if (c.fence && c.last >= lines.length - 1) {
      const closing = lines[c.last - 1].trim().replace(/^(?:>\s*)+/, "");
      if (
        c.first === c.last ||
        !closing.startsWith(c.fence) ||
        closing.split("").some((ch) => ch !== c.fence[0])
      )
        return block(source, { sourceLines: [c.first, c.first] }).pos;
    }
  const b = block(source, { sourceLines: [last, last] });
  return b.pos + b.text.length;
}
const heading = "Annotations whose passage was not found";
function messages(item) {
  return item.thread.map((m) => {
    const prefix =
      m.role === "agent"
        ? "A" + item.id.slice(1) + " | " + m.agent + " | " + m.at.slice(0, 10)
        : item.id + (item.kind === "question" ? " | User" : "");
    return {
      label: prefix + ": " + m.text,
      detail: m.detail,
      suggestion: m.suggestion?.state === "pending" ? m.suggestion : null,
    };
  });
}
function htmlThread(item, quote = false) {
  return (
    '<aside class="annot-thread" data-annot="' +
    escapeHTML(item.id) +
    '">' +
    (quote
      ? "<blockquote>" + escapeHTML(item.anchor.quote) + "</blockquote>"
      : "") +
    messages(item)
      .map(
        ({ label, detail, suggestion }) =>
          "<p>" +
          escapeHTML(label) +
          "</p>" +
          (detail ? "<p>" + escapeHTML(detail) + "</p>" : "") +
          (suggestion
            ? "<del>" +
              escapeHTML(suggestion.old) +
              "</del> <ins>" +
              escapeHTML(suggestion.new) +
              "</ins>"
            : ""),
      )
      .join("") +
    "</aside>"
  );
}
// Keep every detail in its own single-line comment, even when the
// reply contains blank lines, block syntax or literal marker delimiters.
function comments(item) {
  return messages(item)
    .map(
      ({ label, detail, suggestion }) =>
        "{>>" +
        compact(label) +
        "<<}" +
        (detail
          ? "{>>**A" +
            item.id.slice(1) +
            " detail** " +
            detail
              .split(/\r\n?|\n/)
              .map(compact)
              .join("<br>") +
            "<<}"
          : "") +
        (suggestion
          ? "{>>Suggest: " +
            compact(suggestion.old) +
            " → " +
            compact(suggestion.new) +
            "<<}"
          : ""),
    )
    .join("");
}
function additions(source, doc, data) {
  const html = data.documentType === "html";
  const patches = [],
    orphans = [],
    used = [];
  function insert(pos, text, order = 1) {
    if (text) patches.push({ pos, text, order });
  }
  if (html) {
    const style =
      '<style id="annot-style">mark.annot{background:#d9e3eb}.annot-thread{border-left:3px solid #9fb1c2;font:14px/1.5 system-ui;color:#354957;padding:0 1em;margin:1em 0}</style>';
    const head = source.match(/<head\b[^>]*>/i);
    insert(
      head
        ? head.index + head[0].length
        : source.search(/<body\b/i) >= 0
          ? source.search(/<body\b/i)
          : 0,
      style,
      0,
    );
  }
  for (const item of data.items) {
    if (item.deleted || item.kind === "edit") continue;
    const a = item.anchor;
    if (a.state === "orphaned") {
      orphans.push(item);
      continue;
    }
    if (html) {
      const spans = htmlSpans(source, doc, a);
      if (!spans.length) {
        orphans.push(item);
        continue;
      }
      const protectedRange = spans.some((s) => s.containerEnd != null);
      if (!protectedRange)
        for (const span of spans)
          used.push({ ...span, id: item.id, color: item.color });
      const last = spans.at(-1);
      if (item.thread.length || protectedRange)
        insert(
          last.containerEnd ?? last.block ?? last.end,
          htmlThread(item, protectedRange),
        );
    } else {
      if (!a.sourceLines) {
        orphans.push(item);
        continue;
      }
      const b = block(source, a),
        boundary = containerBoundary(source, doc, a);
      const end = boundary ?? b.pos + b.text.length;
      const span = boundary == null && markdownRange(source, doc, a);
      if (
        span &&
        !used.some((x) => x.pos < span.end && x.end > span.pos) &&
        !/[\[\]\n`]/.test(a.quote)
      ) {
        used.push(span);
        insert(span.pos, "{==", 3);
        insert(span.end, "==}" + comments(item), 0);
      } else
        insert(
          end,
          (boundary == null ? "" : "\n\n") +
            "{>>" +
            item.id +
            " | " +
            compact(a.quote) +
            "<<}" +
            comments(item) +
            (boundary == null ? "" : "\n\n"),
        );
    }
  }
  if (html) {
    // Split overlapping ranges at each boundary so every mark is properly nested.
    const edges = [...new Set(used.flatMap((s) => [s.pos, s.end]))].sort(
      (a, b) => a - b,
    );
    for (let i = 1; i < edges.length; i++) {
      const l = edges[i - 1],
        r = edges[i],
        active = used.filter((s) => s.pos <= l && s.end >= r);
      for (const s of active) {
        insert(
          l,
          '<mark class="annot" data-annot="' +
            escapeHTML(s.id) +
            '"' +
            (Object.hasOwn(highlights, s.color)
              ? ' style="background:' + highlights[s.color] + '"'
              : "") +
            ">",
          3,
        );
        insert(r, "</mark>", 0);
      }
    }
  }
  if (orphans.length) {
    const end = source.search(/<\/body\s*>/i);
    if (html)
      insert(
        end < 0 ? source.length : end,
        "<h2>" +
          heading +
          "</h2>" +
          orphans
            .map(
              (i) =>
                "<blockquote>" +
                escapeHTML(i.anchor.quote) +
                "</blockquote>" +
                htmlThread(i),
            )
            .join(""),
      );
    else
      insert(
        source.length,
        "\n\n## " +
          heading +
          "\n\n" +
          orphans
            .map((i) => compact(i.anchor.quote) + " " + comments(i))
            .join("\n\n") +
          "\n",
        4,
      );
  }
  return patches.sort((a, b) => a.pos - b.pos || a.order - b.order);
}
function apply(source, patches) {
  let out = "",
    offset = 0;
  for (const { pos, text } of patches) {
    out += source.slice(offset, pos) + text;
    offset = pos;
  }
  return out + source.slice(offset);
}
function clean(source, backup, record) {
  const exported = apply(backup, record.patches);
  if (hash(exported) !== record.digest)
    throw Error("Backup or export record changed");
  if (hash(source) === record.digest) return backup;
  const diff = new Diff(),
    changes = diff.diff_main(exported, source);
  let offset = 0;
  const removals = record.patches.map(({ pos, text }) => {
    const start = diff.diff_xIndex(changes, pos + offset);
    offset += text.length;
    if (source.slice(start, start + text.length) !== text)
      throw Error(
        "Exported markup was edited. Review the backup before cleaning.",
      );
    return { start, text };
  });
  for (const { start, text } of removals.reverse())
    source = source.slice(0, start) + source.slice(start + text.length);
  return source;
}
export function transfer(file, action, verify) {
  return transaction(
    file,
    (data, source, doc, diskSource) => {
      const path = file + ".pre-export";
      let next;
      if (action === "export") {
        if (data.export) throw Error("Clean the previous export first");
        const patches = additions(source, doc(), data);
        next = apply(source, patches);
        atomic(path, source);
        data.export = {
          digest: hash(next),
          patches,
          anchors: Object.fromEntries(data.items.map((i) => [i.id, i.anchor])),
        };
      } else {
        if (!data.export) throw Error("Nothing to clean");
        next = clean(diskSource, fs.readFileSync(path, "utf8"), data.export);
        for (const i of data.items)
          i.anchor = data.export.anchors[i.id] || i.anchor;
        delete data.export;
      }
      // Markdown anchors refer to the unmarked view throughout the export.
      if (data.documentType === "markdown" && data.export)
        data.documentHash = data.export.digest;
      else refresh(data, next);
      if (fs.readFileSync(file, "utf8") !== diskSource)
        throw Error("File changed, try again");
      atomic(file, next);
      return { action, file, backup: path };
    },
    { verify },
  );
}
