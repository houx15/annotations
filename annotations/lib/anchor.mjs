import {
  MarkdownIt,
  footnote,
  tasks,
  math,
  parse,
  Diff,
} from "../reader/vendor/libraries.mjs";
import { walk, anchorAt, occurrences } from "./text.mjs";
export { anchorAt };
const md = new MarkdownIt().use(footnote).use(tasks).use(math);
// Recognize just these attribute-free tags in documents. Agent replies and
// all other literal HTML remain escaped by markdown-it.
md.inline.ruler.before("html_inline", "reader_tags", (state, silent) => {
  if (!state.env.document || state.src[state.pos] !== "<") return false;
  const tag = state.src
    .slice(state.pos)
    .match(/^<(?:br\s*\/?|\/?(?:details|summary|kbd|sub|sup|mark))>/i)?.[0];
  if (!tag) return false;
  if (!silent) state.push("html_inline", "", 0).content = tag;
  state.pos += tag.length;
  return true;
});
md.core.ruler.push("lines", ({ tokens, env }) => {
  // The innermost row or list paragraph is useful for editing. Export must
  // also know where the outer syntax ends, including any closing fence.
  env.containers = tokens
    .filter(
      (t) =>
        t.map &&
        /^(fence|code_block|math_block.*|table_open|bullet_list_open|ordered_list_open|blockquote_open)$/.test(
          t.type,
        ),
    )
    .map((t) => ({
      first: t.map[0] + 1,
      last: t.map[1],
      fence: t.type === "fence" ? t.markup : null,
    }));
  for (const token of tokens)
    if (token.map && token.type !== "inline") {
      const [a, b] = token.map;
      token.attrSet("data-lines", [a + 1, b].join(","));
    }
});
for (const type of ["code_block", "fence", "math_block"]) {
  const render = md.renderer.rules[type];
  if (render)
    md.renderer.rules[type] = (tokens, i, ...args) =>
      render(tokens, i, ...args).replace(
        /^<(\w+)/,
        '<$1 data-lines="' + tokens[i].attrGet("data-lines") + '"',
      );
}
// Reply formatting must never affect document offsets or inherit the
// document's HTML exceptions and permission to load remote assets.
const replies = new MarkdownIt({ breaks: true })
  .use(footnote)
  .use(tasks)
  .use(math, { maxSize: 10, maxExpand: 100 });
replies.renderer.rules.image = (tokens, i) =>
  replies.utils.escapeHtml(tokens[i].content);
export const render = (source, docId) => replies.render(source, { docId });
export function extract(source, type = "markdown") {
  const env = { document: true };
  const html = type === "markdown" ? md.render(source, env) : source;
  const body = parse(html, { sourceCodeLocationInfo: type === "html" })
    .childNodes.find((n) => n.tagName === "html")
    .childNodes.find((n) => n.tagName === "body");
  const doc = walk(body);
  if (type === "html") for (const s of doc.segments) delete s.lines;
  return { ...doc, html, containers: env.containers };
}
const diff = new Diff();
diff.Match_Threshold = 0.25;
function shared(x, y) {
  let n = 0;
  while (n < x.length && x[n] === y[n]) n++;
  return n;
}
function fuzzy(text, anchor) {
  const q = anchor.quote,
    n = q.length;
  if (n < 4) return;
  const pattern = q.slice(0, 32);
  diff.Match_Distance = Math.max(1000, text.length * 10);
  const pos = diff.match_main(
    text,
    pattern,
    Math.min(anchor.start, text.length),
  );
  if (pos < 0) return;
  // Extend the seed through the quote, stopping before unrelated trailing text.
  const changes = diff.diff_main(
    q,
    text.slice(pos, pos + n + Math.ceil(n / 4)),
    false,
  );
  if (changes.at(-1)?.[0] === 1) changes.pop();
  const found = diff.diff_text2(changes).trimEnd();
  if (diff.diff_levenshtein(changes) <= n / 4 && found)
    return [pos, pos + found.length];
}
// A duplicate needs evidence from the same paragraph. Identical punctuation
// or a common heading carried over from the preceding block is not enough.
function context(plain, a, start, end) {
  const before = plain.slice(Math.max(0, start - 32), start),
    after = plain.slice(end, end + 32);
  const left = a.prefix.split("\n").at(-1),
    right = a.suffix.split("\n")[0];
  const reverse = (s) => s.split("").reverse().join("");
  const l = shared(reverse(before), reverse(a.prefix)),
    r = shared(after, a.suffix);
  const localL = Math.min(l, left.length),
    localR = Math.min(r, right.length);
  const score = 2 * (localL + localR) + l + r;
  const enough = l + r >= Math.min(8, a.prefix.length + a.suffix.length);
  const sameLeft = localL >= Math.min(16, left.length);
  const sameRight = localR >= Math.min(16, right.length);
  const oneSide =
    (sameLeft && /[\p{L}\p{N}]/u.test(left.slice(-16))) ||
    (sameRight && /[\p{L}\p{N}]/u.test(right.slice(0, 16)));
  return { score, enough, sameBlock: sameLeft && sameRight, oneSide };
}
function contextualReplacement(doc, a) {
  const left = a.prefix.slice(-16),
    right = a.suffix.slice(0, 16);
  if (left.length + right.length < 10) return;
  const candidates = [];
  for (
    let i = doc.plain.indexOf(left);
    i >= 0;
    i = left ? doc.plain.indexOf(left, i + 1) : -1
  ) {
    const start = i + left.length;
    const end = right ? doc.plain.indexOf(right, start) : doc.plain.length;
    if (end <= start || end - start > Math.max(24, a.quote.length * 2))
      continue;
    const found = doc.plain.slice(start, end);
    if (found.includes("\n") || found.trim() !== found || found === a.quote)
      continue;
    // Surrounding text alone cannot justify attaching to a replacement sentence.
    const changes = diff.diff_main(a.quote, found, false);
    const equal = changes
      .filter(([op]) => op === 0)
      .map(([, s]) => s)
      .join("")
      .trim();
    if (
      equal.length < Math.min(2, a.quote.length) ||
      diff.diff_levenshtein(changes) >
        Math.max(found.length, a.quote.length) * 0.8
    )
      continue;
    candidates.push([start, end]);
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}
export function relocate(doc, a) {
  const text = doc.plain.replace(/\s/g, " "),
    q = a.quote;
  const first = text.indexOf(q);
  // Legacy v1 anchors lack repeated. Infer it from the current document,
  // but keep the stricter rule if we know a duplicate has disappeared.
  const count = occurrences(text, q);
  const repeated = a.repeated || count > 1;
  let range,
    best = -Infinity,
    tie = false;
  for (let i = first; i >= 0; i = text.indexOf(q, i + 1)) {
    const j = i + q.length,
      c = context(doc.plain, a, i, j);
    // At an unchanged offset a nearby edit can spoil one side. Do not
    // relax the check when a deletion could have shifted a sibling here.
    const stable =
      i === a.start &&
      j === a.end &&
      count > 1 &&
      (a.occurrences === undefined || count === a.occurrences) &&
      c.oneSide;
    if (repeated && !c.sameBlock && !stable) continue;
    if (
      !stable &&
      !c.enough &&
      !(c.sameBlock && c.score >= 6) &&
      !(i === a.start && c.sameBlock)
    )
      continue;
    const score = c.score - Math.abs(i - a.start) / Math.max(1, text.length);
    if (score > best) {
      range = [i, j];
      best = score;
      tie = false;
    } else if (score === best) tie = true;
  }
  if (tie) range = undefined;
  if (!range && !repeated) {
    range = contextualReplacement(doc, a);
    if (!range && first < 0) {
      const candidate = fuzzy(text, a);
      if (candidate && context(doc.plain, a, ...candidate).enough)
        range = candidate;
    }
  }
  if (!range) return { ...a, state: "orphaned" };
  const next = anchorAt(doc, ...range);
  if (next.start !== a.start || next.quote !== a.quote) next.state = "moved";
  return next;
}

// Map offsets in rendered text, never byte positions in Markdown/HTML.
// For a known replacement use its exact bounds (also when the two strings
// share letters). For a block edit, align multiple disjoint changes once.
export function mapEdit(items, old, doc, span, replacement) {
  const before = old.plain,
    after = doc.plain;
  let changes;
  if (
    span &&
    before.slice(0, span.start) + replacement + before.slice(span.end) === after
  ) {
    changes = [
      [0, before.slice(0, span.start)],
      [-1, before.slice(span.start, span.end)],
      [1, replacement],
      [0, before.slice(span.end)],
    ];
  } else {
    changes = diff.diff_main(before, after);
    diff.diff_cleanupSemantic(changes);
  }
  const edits = [];
  let x = 0,
    y = 0;
  for (const [op, s] of changes) {
    if (!op) {
      x += s.length;
      y += s.length;
      continue;
    }
    let e = edits.at(-1);
    if (!e || e.end !== x || e.nextEnd !== y) {
      e = { start: x, end: x, next: y, nextEnd: y };
      edits.push(e);
    }
    if (op < 0) x += s.length;
    else y += s.length;
    e.end = x;
    e.nextEnd = y;
  }
  function offset(i, right) {
    let delta = 0;
    for (const e of edits) {
      if (i < e.start || (i === e.start && right)) break;
      if (i < e.end) return right ? e.nextEnd : e.next;
      delta = e.nextEnd - e.end;
    }
    return i + delta;
  }
  for (const item of items) {
    const a = item.anchor;
    if (a.state === "orphaned") {
      item.anchor = relocate(doc, a);
      continue;
    }
    const start = offset(a.start, false),
      end = offset(a.end, true);
    if (start >= end || !after.slice(start, end).trim()) {
      item.anchor = { ...a, state: "orphaned" };
      continue;
    }
    const next = anchorAt(doc, start, end);
    if (next.start !== a.start || next.quote !== a.quote) next.state = "moved";
    item.anchor = next;
  }
}
