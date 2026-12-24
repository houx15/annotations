// Owner-only persistent keys per opened path, endpoint and mode.
// Never store keys in temporary directories, sidecars or logs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

function stateDir(create) {
  const dir =
    process.env.ANNOTATIONS_STATE_DIR ||
    path.join(os.homedir(), ".local/share/annotations");
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.uid !== process.getuid()))
    throw Error(
      `Unsafe local Reader state directory: ${dir} / 请检查状态目录权限`,
    );
  return dir;
}

function keyFile(create) {
  return path.join(stateDir(create), "reader-keys");
}

function checkKeyFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid() ||
    stat.mode & 0o077
  )
    throw Error(
      `Unsafe local Reader keys: ${file} (expected owner-only regular file, mode 0600) / 请检查密钥文件和权限 0600`,
    );
  return true;
}

function readEntries(file) {
  if (!checkKeyFile(file)) return [];
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (parsed?.version !== 1 || !Array.isArray(parsed.keys))
    throw Error("Unsupported Reader key store");
  return parsed.keys.filter(
    (e) =>
      typeof e?.host === "string" &&
      Number.isInteger(e.port) &&
      (e.mode === "full" || e.mode === "comments") &&
      typeof e.target === "string" &&
      /^[0-9a-f]{64}$/.test(e.target) &&
      typeof e.key === "string" &&
      /^[A-Za-z0-9_-]{43}$/.test(e.key),
  );
}

function writeEntries(file, keys) {
  if (!keys.length) {
    fs.rmSync(file, { force: true });
    return;
  }
  const temp = path.join(path.dirname(file), "." + randomUUID() + ".tmp");
  try {
    fs.writeFileSync(
      temp,
      JSON.stringify({ version: 1, keys }, null, 2) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function withKeyLock(create, fn) {
  const dir = stateDir(create);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return fn(null);
  const file = path.join(dir, "reader-keys");
  const lock = file + ".lock";
  while (true) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > 10000)
        fs.rmSync(lock, { force: true });
      else await delay(8 + Math.random() * 12);
    }
  }
  try {
    return fn(file);
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

export async function documentKey(address, commentsOnly, targetPath) {
  // Unsafe non-tailnet, non-loopback interfaces may carry plaintext HTTP
  // over untrusted networks; never persist their keys across restarts.
  if (!address.local && !address.tailnet)
    return randomBytes(32).toString("base64url");

  const mode = commentsOnly ? "comments" : "full";
  const target = createHash("sha256").update(String(targetPath)).digest("hex");
  return withKeyLock(true, (file) => {
    const entries = readEntries(file);
    const existing = entries.find(
      (e) =>
        e.host === address.host &&
        e.port === address.port &&
        e.mode === mode &&
        e.target === target,
    );
    if (existing) return existing.key;
    const key = randomBytes(32).toString("base64url");
    entries.push({ host: address.host, port: address.port, mode, target, key });
    writeEntries(file, entries);
    return key;
  });
}

export async function revokeKeys(host, port) {
  return withKeyLock(false, (file) => {
    if (!file || !checkKeyFile(file)) return 0;
    const entries = readEntries(file);
    const kept = entries.filter(
      (e) => !((!host || e.host === host) && (!port || e.port === port)),
    );
    if (kept.length !== entries.length) writeEntries(file, kept);
    return entries.length - kept.length;
  });
}
