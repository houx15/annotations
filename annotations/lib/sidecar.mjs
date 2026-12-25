import { InvalidKnowledge, prepareAnswer } from "./knowledge.mjs";
import { occurrences } from "./text.mjs";
import { suggestionRange } from "./range.mjs";
import fs from "node:fs";
import { agentExitCheck } from "./wait-owner.mjs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { extract, relocate, anchorAt } from "./anchor.mjs";
export const now = () => new Date().toISOString();
export const hash = (s) =>
  "sha256:" + createHash("sha256").update(s).digest("hex");
export const side = (file) => file + ".annotations.json";
export const documentPath = (file) =>
  fs.realpathSync(file.replace(/\.annotations\.json$/, ""));
export function typeOf(file) {
  if (/\.md$/i.test(file)) return "markdown";
  if (/\.html?$/i.test(file)) return "html";
  throw Error("Expected a Markdown or HTML document");
}
export function atomic(file, text, unchanged) {
  const temp = path.join(path.dirname(file), "." + randomUUID() + ".tmp");
  try {
    fs.writeFileSync(temp, text, {
      flag: "wx",
      mode: fs.existsSync(file) ? fs.statSync(file).mode : 0o600,
    });
    if (unchanged && !unchanged()) return false;
    fs.renameSync(temp, file);
    return true;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
export function read(file) {
  const target = side(file);
  if (fs.existsSync(target)) {
    if (fs.lstatSync(target).isSymbolicLink())
      throw Error("Sidecar must be a regular file");
    const data = JSON.parse(fs.readFileSync(target, "utf8"));
    if (data.version !== 1 || data.documentType !== typeOf(file))
      throw Error("Unsupported sidecar");
    return data;
  }
  return {
    version: 1,
    document: path.basename(file),
    documentType: typeOf(file),
    documentHash: null,
    nextId: { Q: 1, H: 1, E: 1 },
    watch: null,
    items: [],
  };
}
export function refresh(data, source, doc) {
  const digest = hash(source);
  if (data.documentHash === digest) return;
  if (data.items.length) {
    doc ??= extract(source, data.documentType);
    for (const item of data.items) item.anchor = relocate(doc, item.anchor);
  }
  data.documentHash = digest;
}
// Export only inserts text. Reconstruct the original view from this exact
// export, without interpreting user-written CriticMarkup or opening the backup.
function beforeExport(source, patches) {
  let original = "",
    offset = 0;
  for (const { pos, text } of patches) {
    const start = pos + offset;
    if (
      !Number.isInteger(pos) ||
      pos < original.length ||
      typeof text !== "string" ||
      !source.startsWith(text, start)
    )
      throw Error("Invalid export record");
    original += source.slice(original.length + offset, start);
    offset += text.length;
  }
  return original + source.slice(original.length + offset);
}

// Both stores use short transactions. Only contention is retryable.
export function tryLock(file) {
  try {
    fs.writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (info && Date.now() - info.mtimeMs > 10000)
      fs.rmSync(file, { force: true });
    return false;
  }
}

// All mutations are synchronous while holding the lock. Never commit a cached snapshot.
export async function transaction(
  file,
  update,
  { readOnly = false, verify } = {},
) {
  typeOf(file);
  const lock = side(file) + ".lock";
  while (!tryLock(lock)) await delay(8 + Math.random() * 12);
  try {
    verify?.();
    const data = read(file),
      before = JSON.stringify(data),
      diskSource = fs.readFileSync(file, "utf8"),
      digest = hash(diskSource);
    let source = diskSource;
    if (data.documentType === "markdown" && data.export?.digest === digest) {
      source = beforeExport(diskSource, data.export.patches);
      // v1.0.0 may have relocated these anchors against the inserted markup.
      for (const item of data.items)
        item.anchor = data.export.anchors[item.id] ?? item.anchor;
      data.documentHash = digest;
    }
    data.items = data.items.filter(
      (i) => !i.deleted || Date.now() - i.deleted < 10000,
    );
    let parsed;
    const doc = () => (parsed ??= extract(source, data.documentType));
    if (data.documentHash !== digest)
      refresh(data, source, data.items.length ? doc() : undefined);
    else {
      // An unchanged source lets us record the original duplicate count for
      // older sidecars before a later edit removes one of the occurrences.
      let plain;
      for (const { anchor } of data.items) {
        if (
          anchor.state === "orphaned" ||
          anchor.repeated === false ||
          anchor.occurrences !== undefined
        )
          continue;
        plain ??= doc().plain.replace(/\s/g, " ");
        const count = occurrences(plain, anchor.quote);
        anchor.repeated = count > 1;
        if (count > 1) anchor.occurrences = count;
      }
    }
    const commits = [];
    const result = update(data, source, doc, diskSource, (fn) =>
      commits.push(fn),
    );
    if (data.writing) setBatches(data, batches(data));
    if (
      data.handoff &&
      (data.watch ||
        data.writing ||
        !recent(data.handoff, 25000) ||
        !data.items.some(openQuestion))
    )
      delete data.handoff;
    if (!readOnly && JSON.stringify(data) !== before)
      atomic(side(file), JSON.stringify(data, null, 2) + "\n");
    for (const commit of commits) commit();
    return result;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}
export function required(text) {
  if (typeof text !== "string" || !text.trim())
    throw Error("Expected nonempty text");
  return text;
}
export function add(data, kind, anchor, extra = {}) {
  const prefix = { question: "Q", highlight: "H", edit: "E" }[kind];
  const item = {
    id: prefix + data.nextId[prefix]++,
    kind,
    status: { Q: "open", H: "none", E: "applied" }[prefix],
    color: null,
    created: now(),
    anchor,
    thread: [],
    ...extra,
  };
  data.items.push(item);
  return item;
}
export function change(
  data,
  doc,
  { action, id, start, end, text, color, digest },
) {
  if (action === "ask" || action === "highlight") {
    if (digest !== data.documentHash)
      throw Error("The file changed, select again");
    const a = anchorAt(doc(), start, end);
    return action === "ask"
      ? add(data, "question", a, {
          thread: [{ role: "user", text: required(text), at: now() }],
        })
      : add(data, "highlight", a, { color });
  }
  const item = data.items.find((i) => i.id === id);
  if (!item) throw Error("Unknown annotation");
  switch (action) {
    case "delete":
      item.deleted = Date.now();
      break;
    case "undo":
      delete item.deleted;
      break;
    case "resolve":
      item.status = "resolved";
      break;
    case "color":
      item.color = color;
      break;
    case "note":
    case "reply":
      if (action === "note" && item.kind !== "highlight")
        throw Error("Notes require a highlight / 只能给高亮添加笔记");
      if (action === "reply") {
        if (item.kind === "highlight") {
          item.formerId = id;
          item.id = "Q" + data.nextId.Q++;
          item.kind = "question";
          item.color = null;
        }
        item.status = "open";
      }
      item.thread.push({ role: "user", text: required(text), at: now() });
      break;
    default:
      throw Error("Unknown action");
  }
  return item;
}
export function list(file, all = false, verify, writer) {
  return transaction(
    file,
    (data, source, doc) => {
      const items = writer
        ? available(data, writer)
        : data.items.filter((i) => !i.deleted && (all || i.status === "open"));
      if (writer && items.length) {
        const ids = items.map((i) => i.id);
        const claimed = new Set(ids);
        const keep = batches(data).map((batch) => ({
          ...batch,
          ids: batch.ids.filter((id) => !claimed.has(id)),
        }));
        setBatches(data, [...keep, { agent: writer, heartbeat: now(), ids }]);
      }
      return {
        document: file,
        type: data.documentType,
        ...(items.some((i) => i.thread.at(-1)?.commentsOnly)
          ? { commentsOnly: true }
          : {}),
        items: items.map((item) => {
          const { quote, section, start, end, state } = item.anchor;
          const { plain } = doc();
          return {
            ...item,
            revision: item.thread.length,
            quote,
            section,
            paragraph:
              state === "orphaned"
                ? ""
                : plain.slice(
                    plain.lastIndexOf("\n", start - 1) + 1,
                    plain.indexOf("\n", end) < 0
                      ? plain.length
                      : plain.indexOf("\n", end),
                  ),
          };
        }),
      };
    },
    { verify },
  );
}
export function answer(file, answers, agent) {
  if (!Array.isArray(answers)) throw Error("Expected an array of answers");
  for (const a of answers) {
    required(a.id);
    required(a.text);
    if (a.detail != null) required(a.detail);
    if (a.sources != null) {
      if (!Array.isArray(a.sources))
        throw Error("Expected sources to be an array of strings");
      a.sources.forEach(required);
    }
    if (a.suggestion) {
      required(a.suggestion.old);
      required(a.suggestion.new);
    }
  }
  return transaction(file, (data, source, doc, disk, afterSave) => {
    const answered = [],
      refused = [],
      result = { answered, refused };
    for (const {
      id,
      revision = 1,
      text,
      detail = null,
      sources = [],
      suggestion,
      knowledge,
      refine,
    } of answers) {
      const i = data.items.find((i) => i.id === id && !i.deleted);
      if (i?.status !== "open") {
        refused.push({ id, reason: "Not open" });
        continue;
      }
      // A re-list by another session (even one with the same display name)
      // must never move the revision of an answer already in flight. Threads
      // are append-only. Legacy answers can safely target the first turn.
      if (revision !== i.thread.length) {
        refused.push({
          id,
          reason: "Question changed, read it again",
          revision: i.thread.length,
          thread: i.thread,
          ...(i.thread.at(-1)?.commentsOnly ? { commentsOnly: true } : {}),
        });
        continue;
      }
      if (suggestion) {
        try {
          suggestionRange(
            source,
            doc(),
            i.anchor,
            suggestion.old,
            data.documentType === "html",
          );
        } catch (e) {
          refused.push({ id, reason: e.message });
          continue;
        }
      }
      i.thread.push({
        role: "agent",
        agent,
        text,
        detail,
        sources,
        suggestion: suggestion
          ? { old: suggestion.old, new: suggestion.new, state: "pending" }
          : null,
        at: now(),
      });
      const unavailable = () => (result.knowledgeUnavailable ??= []).push(id);
      const onCommit = (sync) =>
        afterSave(() => {
          try {
            sync();
          } catch {
            unavailable();
          }
        });
      try {
        if (prepareAnswer(file, i, knowledge, onCommit, refine))
          (result.missingKnowledge ??= []).push(id);
      } catch (error) {
        if (error instanceof InvalidKnowledge) {
          i.thread.pop();
          refused.push({ id, reason: error.message });
          continue;
        }
        unavailable();
      }
      i.status = "answered";
      answered.push(id);
    }
    // A saved reply is a fresh signal. Allow the next question in this
    // batch its own five minutes. For arrivals outside the batch, bridge
    // the short gap before the next wait without reserving another claim.
    for (const batch of batches(data)) {
      if (
        batch.agent !== agent ||
        !answered.some((id) => batch.ids.includes(id))
      )
        continue;
      if (data.items.some((i) => openQuestion(i) && batch.ids.includes(i.id)))
        batch.heartbeat = now();
      else if (data.items.some(openQuestion))
        data.handoff = { agent, heartbeat: now() };
    }
    return result;
  });
}
export function stats(data) {
  const counts = {
    question: 0,
    highlight: 0,
    edit: 0,
    open: 0,
    answered: 0,
    resolved: 0,
  };
  for (const i of data.items)
    if (!i.deleted) {
      counts[i.kind]++;
      if (i.status in counts) counts[i.status]++;
    }
  return counts;
}
const openQuestion = (i) =>
  !i.deleted && i.kind === "question" && i.status === "open";
function recent(mark, lifetime) {
  const age = Date.now() - Date.parse(mark?.heartbeat);
  return age >= 0 && age < lifetime;
}
// Keep the first batch in the original field for older Readers. A second
// writer can take new questions without invalidating an earlier batch.
function batches(data) {
  return [
    data.writing,
    ...(Array.isArray(data.otherWriters) ? data.otherWriters : []),
  ].filter((batch) => Array.isArray(batch?.ids));
}
function setBatches(data, marks) {
  const open = new Set(data.items.filter(openQuestion).map((i) => i.id));
  const pending = marks
    .map((mark) => ({ ...mark, ids: mark.ids.filter((id) => open.has(id)) }))
    .filter((mark) => mark.ids.length);
  if (pending.length) data.writing = pending[0];
  else delete data.writing;
  if (pending.length > 1) data.otherWriters = pending.slice(1);
  else delete data.otherWriters;
}
function available(data, agent) {
  const held = new Set(
    batches(data)
      .filter((b) => b.agent !== agent && recent(b, 300000))
      .flatMap((b) => b.ids),
  );
  return data.items.filter((i) => openQuestion(i) && !held.has(i.id));
}
export function hasLiveWaiter(mark) {
  const age = Date.now() - Date.parse(mark?.heartbeat);
  if (
    !(age > -5000 && age < 25000) ||
    !Number.isSafeInteger(mark?.pid) ||
    mark.pid <= 0
  )
    return false;
  try {
    process.kill(mark.pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}
function liveWaiter(mark) {
  return mark?.pid !== process.pid && hasLiveWaiter(mark);
}

export async function wait(file, agent, seconds, ready, alive) {
  const { documents } = await import("../reader/results.mjs");
  const agentGone = agentExitCheck();
  const until = Date.now() + seconds * 1000;
  let heartbeat = 0,
    stopped = false,
    mode = {};
  const stop = () => {
    stopped = true;
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    while (!stopped && Date.now() < until && !agentGone()) {
      if (Date.now() - heartbeat >= 10000) {
        if (alive) {
          const reader = await alive();
          if (!reader) return { closed: true };
          if (reader.commentsOnly) mode = { commentsOnly: true };
        }
        if (heartbeat && agentGone(true)) break;
        const acquired = await transaction(file, (d) => {
          if (liveWaiter(d.watch)) return false;
          d.watch = { agent, heartbeat: now(), pid: process.pid };
          return true;
        });
        if (!acquired) return { busy: true };
        heartbeat = Date.now();
      }
      for (const { file: target, data, verify } of documents(file)) {
        const ids = data.items.flatMap((i) =>
          i.deleted || i.status === "resolved"
            ? []
            : i.thread
                .filter((m) => m.task?.state === "ready")
                .map((m) => m.task.id),
        );
        if (ready && ids.length) {
          const tasks = await ready(target, ids);
          if (tasks.length) {
            if (agentGone(true)) break;
            const batch = await list(target, false, verify, agent);
            return { ...batch, ...mode, ready: tasks };
          }
        }
        if (
          available(data, agent).some(
            (i) => Date.now() - Date.parse(i.thread.at(-1).at) >= 2000,
          )
        ) {
          if (agentGone(true)) break;
          // Another writer may have claimed these while we took the lock.
          const batch = await list(target, false, verify, agent);
          if (batch.items.length) return { ...batch, ...mode };
        }
      }
      await delay(250);
    }
    return { timeout: true };
  } finally {
    if (heartbeat)
      await transaction(file, (d) => {
        if (d.watch?.pid === process.pid) d.watch = null;
      });
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
