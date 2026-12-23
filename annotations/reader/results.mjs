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
    throw Error("Unsafe local result key");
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
// Check even historical cards before projecting them into the Reader. File
// identity and content are checked separately when the card is opened.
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
    throw Error("Use one short line");
  return text;
}
export function createResult(parent, item, task, { title, summary, markdown }) {
  title = line(title, 70).normalize("NFC");
  summary = line(summary);
  required(markdown);
  if (
    /[/\\:*?"<>|]|^\.|\.$/u.test(title.normalize("NFKC")) ||
    Buffer.byteLength(title) > 180 ||
    markdown.includes("\0")
  )
    throw Error("Use a short title without path characters and plain Markdown");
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
  if (ids.length > 16) throw Error("Too many nested results");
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
    if (
      identity(fs.lstatSync(file, { bigint: true })) !== result.identity ||
      fs.realpathSync(file) !== file ||
      hash(fs.readFileSync(file)) !== result.digest
    )
      throw Error("Result changed");
    origin = {
      document: path.basename(parent),
      id: item.id,
      quote: result.quote,
    };
  }
  return { file, origin };
}
