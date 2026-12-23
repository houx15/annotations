// A card is a receipt for a particular local Markdown file. It is never
// permission to run work, and carries neither the Reader key nor a target URL.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac, randomBytes } from "node:crypto";
import { hash, read, required, side } from "../lib/sidecar.mjs";

function localKey(create) {
  const dir = path.join(os.homedir(), ".local/share/annotations");
  const file = path.join(dir, "result-key");
  if (create) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(file, randomBytes(32), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const stat = fs.lstatSync(file);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid() ||
    stat.mode & 0o077 ||
    stat.size !== 32
  )
    throw Error(
      `Unsafe local result key: ${file} (expected owner-only regular file, mode 0600) / 请检查密钥文件和权限 0600`,
    );
  return fs.readFileSync(file);
}
function directory(parent, create) {
  const stem = path.parse(parent).name;
  if (!stem || stem.startsWith("."))
    throw Error("Expected a visible document name");
  const dir = path.join(path.dirname(parent), stem + "-notes");
  if (create) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir)
    throw Error("Unsafe notes directory");
  return dir;
}
function identity(stat) {
  if (!stat.isFile() || stat.nlink !== 1n)
    throw Error("Expected one regular result file");
  return [stat.dev, stat.ino, stat.birthtimeNs].join("-");
}
function sign(key, parent, item, task, result) {
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        parent,
        item.id,
        task.id,
        task.requestId,
        result.name,
        result.title,
        result.summary,
        result.quote,
        result.identity,
        result.digest,
      ]),
    )
    .digest("hex");
}
// Identity and digest are creation metadata in the signed v1 record.
// A card follows edits and atomic replacement at the authenticated name.
export function authenticCard(parent, item, task) {
  try {
    return (
      task.state === "done" &&
      task.result &&
      sign(localKey(false), parent, item, task, task.result) === task.result.id
    );
  } catch {
    return false;
  }
}
export function line(value, limit = 180) {
  const text = required(value).trim();
  if (text.length > limit || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text))
    throw Error(
      `Use one short line (max ${limit} characters) / 请用一行，最多 ${limit} 字`,
    );
  return text;
}
export function createResult(parent, item, task, { title, summary, markdown }) {
  title = line(title, 70).normalize("NFC");
  summary = line(summary);
  required(markdown);
  if (
    /[/\\:*?"<>|]|^\.|\.$/u.test(
      title.replace(/[：？]/g, "_").normalize("NFKC"),
    ) ||
    Buffer.byteLength(title) > 210 ||
    markdown.includes("\0")
  )
    throw Error(
      "Use plain Markdown and a title up to 70 characters without path characters / 标题最多 70 字，请勿使用路径符号",
    );
  const key = localKey(true);
  const dir = directory(parent, true);
  for (let n = 1; n <= 1000; n++) {
    const name = title + (n === 1 ? "" : "-" + n) + ".md";
    const file = path.join(dir, name);
    if (
      [side(file), side(file) + ".lock", file + ".pre-export"].some((f) =>
        fs.lstatSync(f, { throwIfNoEntry: false }),
      )
    )
      continue;
    let fd;
    try {
      fd = fs.openSync(file, "wx", 0o600);
    } catch (e) {
      if (e.code === "EEXIST") continue;
      throw e;
    }
    try {
      if (directory(parent, false) !== dir)
        throw Error("Notes directory changed");
      fs.writeFileSync(fd, markdown);
      const result = {
        name,
        title,
        summary,
        quote: item.anchor.quote,
        identity: identity(fs.fstatSync(fd, { bigint: true })),
        digest: hash(markdown),
      };
      result.id = sign(key, parent, item, task, result);
      return result;
    } finally {
      fs.closeSync(fd);
    }
  }
  throw Error("Too many results with this title");
}

// Follow only authenticated edges from an already registered root. Recheck
// them after waiting for a sidecar lock, including for subsequent page loads.
export function resolveResults(root, ids) {
  if (!ids.length) return { file: root };

  let file = root,
    origin;
  const key = localKey(false);
  for (const id of ids) {
    const parent = file;
    const items = read(parent).items.filter((i) => !i.deleted);
    const item = items.find((i) =>
      i.thread.some((m) => m.task?.result?.id === id),
    );
    const task = item?.thread.find(
      (m) => m.role === "agent" && m.task?.result?.id === id,
    )?.task;
    const result = task?.result;
    if (
      task?.state !== "done" ||
      !result ||
      typeof result.name !== "string" ||
      path.basename(result.name) !== result.name ||
      !result.name.endsWith(".md") ||
      sign(key, parent, item, task, result) !== id
    )
      throw Error("Invalid result");
    file = path.join(directory(parent, false), result.name);
    identity(fs.lstatSync(file, { bigint: true }));
    if (fs.realpathSync(file) !== file) throw Error("Invalid result path");
    origin = {
      document: path.basename(parent),
      id: item.id,
      quote: result.quote,
    };
  }
  return { file, origin };
}

// Only follow signed cards. A missing result must not hide sibling questions.
export function* documents(root) {
  const pending = [{ file: root, ids: [] }],
    seen = new Set();
  for (const { file, ids } of pending) {
    if (seen.has(file)) continue;
    seen.add(file);
    let items;
    const verify = () => {
      if (resolveResults(root, ids).file !== file)
        throw Error("Invalid result");
    };
    try {
      verify();
      items = read(file).items;
    } catch (error) {
      if (!ids.length) throw error;
      continue;
    }
    yield { file, items, verify };
    for (const item of items) {
      if (item.deleted) continue;
      for (const m of item.thread) {
        const id = m.task?.result?.id;
        if (!id || m.role !== "agent") continue;
        try {
          const result = resolveResults(file, [id]);
          pending.push({ file: result.file, ids: [...ids, id] });
        } catch {
          /* Invalid or unavailable card. */
        }
      }
    }
  }
}
