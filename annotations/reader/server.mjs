import {
  recordQuestion,
  knowledgeBase,
  optionalKnowledge,
  adjustKnowledge,
  viewKnowledge,
  guestFilter,
} from "../lib/knowledge.mjs";
import { assetRoots, resources } from "./assets.mjs";
import { transfer } from "../lib/export.mjs";
import { edit } from "../lib/edit.mjs";
import { guard } from "./access.mjs";
import { taskBoard } from "./tasks.mjs";
import { documents, resolveResults } from "./results.mjs";
import { registerWithNotice } from "./control.mjs";
import {
  allowedRequest,
  loopback,
  readerAddress,
  verifyInterface,
} from "./address.mjs";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  transaction,
  read,
  stats,
  change,
  typeOf,
  side,
  hasLiveWaiter,
} from "../lib/sidecar.mjs";
import { render } from "../lib/anchor.mjs";
const here = fileURLToPath(new URL(".", import.meta.url));
export async function open(
  file,
  port,
  noBrowser,
  remote = false,
  ip = loopback,
  allowUnsafeHost = false,
  commentsOnly = false,
) {
  const address = readerAddress(ip, port, allowUnsafeHost);
  verifyInterface(address);
  const { host, origin } = address;
  const connect = () => registerWithNotice(address, file, commentsOnly);
  let registration = await connect();
  if (registration === null) {
    spawn(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        String(port),
        host,
        ...(allowUnsafeHost ? ["--allow-unsafe-host"] : []),
        ...(commentsOnly ? ["--comments-only"] : []),
      ],
      { detached: true, stdio: "ignore" },
    ).unref();
    const deadline = Date.now() + 4000;
    while (registration === null && Date.now() < deadline) {
      await delay(80);
      registration = await connect();
    }
  }
  if (registration === null) throw Error("Reader unavailable on " + origin);
  const { body: key, notice } = registration;
  if (notice) console.error(notice);
  console.error(
    commentsOnly
      ? `Comments only on ${origin}. Only this opened path and its linked results are visible. / 仅批注，只能查看所打开的文档或目录及其关联成果。`
      : `Private link for ${origin}: holders can read, edit, request work and approve costs for this opened path. Stays open while wait runs; idle limit 2h, 24h with pending tasks. / 持链接者可读写所打开的文档或目录、派活和同意费用。等待批注时保持开启，闲置两小时后关闭，任务待处理时为 24 小时。`,
  );
  const url =
    origin +
    "/unlock" +
    "?file=" +
    encodeURIComponent(file) +
    (remote ? "&remote=1" : "") +
    "#k=" +
    key;
  console.log(url);
  if (!noBrowser)
    spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], {
      stdio: "ignore",
    }).on("error", () => console.error("Open the URL above"));
}
function folder(root, allow) {
  const files = [];
  let visited = 0,
    limited = false;
  function scan(dir, depth) {
    if (depth > 12) {
      limited = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++visited > 20000 || files.length >= 2000) {
        limited = true;
        return;
      }
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const file = path.join(dir, entry.name);
      if (!allow(file)) continue;
      if (entry.isDirectory()) scan(file, depth + 1);
      else if (entry.isFile() && /\.(md|html?)$/i.test(file)) {
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (!stat) continue;
        let open = "?";
        try {
          open = stats(read(file)).open;
        } catch {
          /* Keep other documents accessible. */
        }
        files.push({
          file,
          relative: path.relative(root, file),
          mtime: stat.mtimeMs,
          open,
        });
      }
    }
  }
  scan(root, 0);
  return { files: files.sort((a, b) => b.mtime - a.mtime), limited };
}
function events(file, res, verify, root, streams) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "X-Annotations-Heartbeat": "1",
    "Cache-Control": "no-cache",
  });
  res.write(": ready\n\n");
  streams.add(res);
  // A silent network loss may leave a half-open response after device sleep.
  // Comments carry no state and never cause an activity or refresh request.
  const pulse = setInterval(() => res.write(": alive\n\n"), 15000);
  const timers = {};
  function notify(target, name) {
    const event =
      target === file && name === path.basename(file)
        ? "doc-changed"
        : name === path.basename(side(target))
          ? "sidecar-changed"
          : null;
    if (!event) return;
    clearTimeout(timers[event]);
    timers[event] = setTimeout(async () => {
      try {
        if (event === "doc-changed" && fs.existsSync(side(file)))
          await transaction(file, () => {}, { verify });
        res.write("event: " + event + "\ndata: changed\n\n");
      } catch {
        res.end();
      }
    }, 300);
  }
  // A linked result sees waits on the original and writes on the result.
  const watchers = [];
  res.on("close", () => {
    streams.delete(res);
    clearInterval(pulse);
    for (const watcher of watchers) watcher.close();
    Object.values(timers).forEach(clearTimeout);
  });
  for (const target of new Set([file, root])) {
    const watcher = fs.watch(path.dirname(target), (_, name) =>
      notify(target, name),
    );
    watcher.on("error", () => res.end());
    watchers.push(watcher);
  }
}
async function body(req) {
  let s = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    s += chunk;
    if (s.length > 2000000) throw Error("Request too large");
  }
  return s;
}
const surface =
  fs
    .readFileSync(here + "../lib/text.mjs", "utf8")
    .replaceAll("export function", "function") +
  "\n" +
  fs.readFileSync(here + "surface.js", "utf8");
// Native stylesheet/script loads cannot set an application header. Bundle
// the offline UI and fonts in one authenticated response for all tabs.
let bundle;
function clientBundle() {
  if (bundle) return bundle;
  const read = (name) => fs.readFileSync(here + name, "utf8");
  const math = read("vendor/katex.min.css").replace(
    /url\(fonts\/([\w-]+\.woff2)\) format\("woff2"\)[^}]+/g,
    (_, name) =>
      "url(data:font/woff2;base64," +
      fs.readFileSync(here + "vendor/fonts/" + name).toString("base64") +
      ') format("woff2")',
  );
  bundle = JSON.stringify({
    styles: math + "\n" + read("reader.css"),
    scripts: [surface, read("vendor/diff.js"), read("reader.js")],
  });
  return bundle;
}
function htmlDoc(source) {
  const script =
    "<script>(()=>{" +
    surface +
    '\naddEventListener("DOMContentLoaded",()=>mount(document.body))})();</script>';
  const head =
    source.match(/<head\b[^>]*>/i) || source.match(/<!doctype[^>]*>/i);
  const pos = head ? head.index + head[0].length : 0;
  return source.slice(0, pos) + script + source.slice(pos);
}
export function serve(
  port,
  ip = loopback,
  allowUnsafeHost = false,
  commentsOnly = false,
  idleMs = 2 * 60 * 60 * 1000,
) {
  const tasks = taskBoard(commentsOnly);
  // A private-store failure must not turn a committed question into a failed
  // POST. Retain only original full-link submissions, never reconstructed IDs.
  const pending = new Map();
  let lastBase;
  function record(file, item, base) {
    const key = item.thread.at(-1).requestId;
    try {
      recordQuestion(file, item, base);
      pending.delete(key);
    } catch {
      pending.set(key, { file, item, base });
    }
  }
  function knowledge({ base, retry }) {
    for (const job of pending.values())
      if (retry && job.base === base) record(job.file, job.item, base);
    return [...pending.values()].filter((job) => job.base === base).length;
  }
  const address = readerAddress(ip, port, allowUnsafeHost);
  verifyInterface(address);
  const { host, origin } = address;
  const allowed = () =>
    commentsOnly ? optionalKnowledge(guestFilter, () => false) : () => true;
  const assets = assetRoots(allowed);
  const streams = new Set(),
    files = new Set(),
    dirs = new Set(),
    follows = new Map();
  function resolveOpened(input) {
    if (!input || !fs.existsSync(input)) return null;
    const file = fs.realpathSync(input);
    if (!allowed()(file)) return null;
    const owners = [];
    if (dirs.has(file)) owners.push(file);
    else {
      if (!/\.(md|html?)$/i.test(file) || !fs.statSync(file).isFile())
        return null;
      if (files.has(file)) owners.push(file);
      for (const dir of dirs) {
        const parts = path.relative(dir, file).split(path.sep);
        if (
          parts.length <= 13 &&
          parts.every(
            (part) => part && !part.startsWith(".") && part !== "node_modules",
          ) &&
          path.resolve(input) === file
        )
          owners.push(dir);
      }
    }
    return owners.length ? { file, owners } : null;
  }
  function livePid(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === "EPERM";
    }
  }
  function fileHasWaiter(root) {
    if (!fs.existsSync(side(root))) return false;
    try {
      for (const { data } of documents(root))
        if (hasLiveWaiter(data.watch)) return true;
    } catch {
      /* Ignore unreadable or removed files while checking idle status. */
    }
    return false;
  }
  function followed(raw = "") {
    const text = raw.trim();
    if (!text) {
      if (files.size || dirs.size)
        follows.set("", { pid: null, at: Date.now() });
      return;
    }
    const nl = text.indexOf("\n");
    const pid = nl > 0 ? Number(text.slice(0, nl)) : null;
    const target = nl > 0 ? text.slice(nl + 1) : text;
    const resolved = resolveOpened(target);
    if (!resolved || dirs.has(resolved.file)) return;
    follows.set(resolved.file, {
      pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
      at: Date.now(),
    });
  }
  function waiting() {
    for (const file of files) if (fileHasWaiter(file)) return true;
    const nowMs = Date.now();
    for (const [doc, info] of follows) {
      if (nowMs - info.at >= 30000 || (info.pid && !livePid(info.pid))) {
        follows.delete(doc);
        continue;
      }
      if (!doc) {
        if (files.size || dirs.size) return true;
        follows.delete(doc);
        continue;
      }
      if (resolveOpened(doc)) return true;
      follows.delete(doc);
    }
    return false;
  }
  function add(input) {
    const file = fs.realpathSync(input);
    if (!allowed()(file)) throw Error("File unavailable / 文件不可用");
    if (fs.statSync(file).isDirectory()) dirs.add(file);
    else {
      typeOf(file);
      files.add(file);
    }
    return file;
  }
  function clear() {
    for (const stream of streams) stream.end("event: ended\ndata: closed\n\n");
    follows.clear();
    files.clear();
    dirs.clear();
    assets.clear();
  }
  const server = http.createServer(async (req, res) => {
    const send = (s, type = "text/plain", code = 200) => {
      res.writeHead(code, {
        "Content-Type":
          type + (type.startsWith("font") ? "" : "; charset=utf-8"),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      res.end(s);
    };
    const deny = () => send("File not opened", undefined, 403);
    const json = (value) => send(JSON.stringify(value), "application/json");
    try {
      const { pathname: url, searchParams } = new URL(req.url, origin);
      const asset = url.startsWith("/asset/") && req.method === "GET";
      if (!allowedRequest(address, req.headers, asset)) return deny();
      if (!(await authorize(req, res, url, send, deny))) return;
      if (url === "/activity") return send("", "text/plain", 204);
      if (asset) return assets.serve(url, res, send, deny);
      const input = searchParams.get("file");
      if (url === "/client") {
        if (input !== null) {
          const opened = resolveOpened(input);
          if (!opened || !authorize.allows(req, opened.owners)) return deny();
        }
        return send(clientBundle(), "application/json");
      }
      if (url === "/open") return deny();
      const opened = resolveOpened(input);
      if (!opened || !authorize.allows(req, opened.owners)) return deny();
      let { file } = opened;
      if (dirs.has(file) && url === "/events")
        return send("", "text/event-stream", 204);
      if (dirs.has(file) && url === "/state")
        return json(folder(file, allowed()));
      const root = file,
        ids = searchParams.getAll("result");
      let parent;
      const verify = () => {
        try {
          const resolved = resolveResults(root, ids);
          if (!allowed()(resolved.file)) throw Error();
          if (parent && file !== resolved.file) throw Error();
          file = resolved.file;
          parent = resolved.origin;
        } catch {
          throw Error("Result unavailable / 成果不可用");
        }
      };
      verify();
      typeOf(file);
      if (url === "/events") return events(file, res, verify, root, streams);
      if (url === "/doc" && typeOf(file) === "html") {
        const source = fs.readFileSync(file, "utf8");
        // The sandbox receives the report and embedded assets, never the key.
        return send(htmlDoc(resources(file, source, true, allowed()).html));
      }
      if (url === "/state") {
        const knowledge = commentsOnly
          ? undefined
          : optionalKnowledge(() =>
              viewKnowledge(file, (base) => {
                lastBase = base;
              }),
            );
        return json(
          await transaction(
            file,
            (data, source, doc) => ({
              ...data,
              document: path.basename(file),
              parent: parent ?? null,
              rootWatch: parent ? read(root).watch : null,
              commentsOnly,
              serverTime: Date.now(),
              activityInterval: Math.min(180000, idleMs / 3),
              items: data.items
                .filter((i) => !i.deleted)
                .map((i, row) => ({
                  ...i,
                  knowledge: optionalKnowledge(() => knowledge?.(i)),
                  thread: i.thread.map((m, index) =>
                    m.role === "agent"
                      ? {
                          ...m,
                          task: tasks.view(file, i, m, data),
                          html: render(m.text, `reply-${row}-${index}`),
                          detailHtml: m.detail
                            ? render(m.detail, `detail-${row}-${index}`)
                            : null,
                        }
                      : m,
                  ),
                })),
              ...(searchParams.get("digest") === data.documentHash
                ? {}
                : {
                    source,
                    assetRoot: assets.base(file, doc().html),
                    plain: doc().plain,
                    tags:
                      data.documentType === "html"
                        ? doc().segments.map((s) => [
                            s.start,
                            s.end,
                            s.node.parentNode.tagName,
                          ])
                        : undefined,
                    html: data.documentType === "markdown" ? doc().html : null,
                  }),
            }),
            { readOnly: true, verify },
          ),
        );
      }
      if (
        url === "/change" &&
        req.method === "POST" &&
        req.headers.origin === origin &&
        req.headers["content-type"] === "application/json"
      ) {
        const payload = JSON.parse(await body(req));
        if (
          commentsOnly &&
          ["edit", "accept", "revert", "export", "clean", "knowledge"].includes(
            payload.action,
          )
        )
          return deny();
        if (["export", "clean"].includes(payload.action))
          return json(await transfer(file, payload.action, verify));
        return json(
          await transaction(
            file,
            (data, source, doc, disk, afterSave) => {
              if (data.documentType === "markdown" && data.export)
                throw Error("Clean the export first / 请先清除导出");
              if (
                ["approve", "decline", "retry", "review"].includes(
                  payload.action,
                )
              )
                return tasks.decide(file, data, payload, afterSave);
              if (payload.action === "knowledge") {
                const item = data.items.find(
                  (i) => i.id === payload.id && !i.deleted,
                );
                if (!item) throw Error("Unknown question / 未找到问题");
                adjustKnowledge(
                  file,
                  item,
                  payload.action,
                  payload.field,
                  payload.value,
                );
                return { id: item.id };
              }
              // A POST may have committed before its response was lost. Check
              // inside the same lock as the append and never reissue a receipt.
              const submission = ["ask", "reply", "note", "highlight"].includes(
                payload.action,
              )
                ? payload.submissionId
                : undefined;
              if (submission !== undefined) {
                if (
                  typeof submission !== "string" ||
                  !/^[a-f0-9]{32}$/.test(submission)
                )
                  throw Error("Invalid submission ID");
                for (const item of data.items) {
                  if (item.submissionId === submission) return { id: item.id };
                  const previous = item.thread.find(
                    (m) => m.submissionId === submission,
                  );
                  if (previous) {
                    const job = pending.get(previous.requestId);
                    if (
                      job &&
                      job.file === file &&
                      previous.submissionId ===
                        job.item.thread.at(-1).submissionId
                    )
                      afterSave(() => record(file, job.item, job.base));
                    return {
                      id: item.id,
                      savedEarlier: previous.text !== payload.text,
                    };
                  }
                }
              }
              const result = ["edit", "accept", "reject", "revert"].includes(
                payload.action,
              )
                ? edit(file, data, source, doc, payload)
                : change(data, doc, payload);
              if (submission)
                (result.thread.at(-1) ?? result).submissionId = submission;
              if (
                ["ask", "reply"].includes(payload.action) ||
                (commentsOnly && payload.action === "note")
              )
                tasks.mark(
                  file,
                  result,
                  parent ? verify : undefined,
                  afterSave,
                );
              if (!commentsOnly && ["ask", "reply"].includes(payload.action)) {
                afterSave(() => {
                  lastBase = optionalKnowledge(knowledgeBase, lastBase);
                  if (lastBase) record(file, result, lastBase);
                });
              }
              if (!commentsOnly && ["delete", "undo"].includes(payload.action))
                afterSave(() =>
                  optionalKnowledge(() =>
                    adjustKnowledge(file, result, payload.action),
                  ),
                );
              return result;
            },
            { verify },
          ),
        );
      }
      deny();
    } catch (e) {
      send(e.message, undefined, 400);
    }
  });
  const authorize = guard(server, address, add, clear, body, idleMs, {
    commentsOnly,
    task: tasks.command,
    knowledge,
    pending: tasks.pending,
    poll: tasks.poll,
    waiting,
    followed,
  });
  return server.listen(port, host);
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  serve(
    Number(process.argv[2]),
    process.argv[3],
    process.argv.includes("--allow-unsafe-host"),
    process.argv.includes("--comments-only"),
  );
