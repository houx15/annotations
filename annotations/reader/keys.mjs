// Owner-only persistent keys: one 0600 file per (port, mode, path hash, host)
// inside a 0700 reader-keys/ directory. Created exclusively, never rewritten.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const entryPattern = /^(\d+)-(full|comments)-([0-9a-f]{64})-(.+)$/;
const keyPattern = /^[A-Za-z0-9_-]{43}$/;
const memoryKey = () => randomBytes(32).toString("base64url");
const fallback = (reason) => ({
  key: memoryKey(),
  saved: false,
  warning: `${reason}; this link will not survive a restart.`,
});
const deny = (reason) => {
  throw Object.assign(Error(reason), { reason });
};
const baseDir = () =>
  process.env.ANNOTATIONS_STATE_DIR ||
  path.join(os.homedir(), ".local/share/annotations");

export async function resolveKey(address, commentsOnly, targetPath) {
  if (!address.local && !address.tailnet)
    return { key: memoryKey(), saved: false };
  const uid = process.getuid();
  const base = baseDir();
  const dir = path.join(base, "reader-keys");
  const mode = commentsOnly ? "comments" : "full";
  const digest = createHash("sha256").update(String(targetPath)).digest("hex");
  const file = path.join(
    dir,
    `${address.port}-${mode}-${digest}-${address.host}`,
  );
  try {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const bStat = fs.lstatSync(base);
    if (!bStat.isDirectory() || bStat.uid !== uid)
      deny("State folder is not an owner-only directory");
    if (bStat.mode & 0o022) deny("State folder is writable by other users");
    fs.accessSync(base, fs.constants.W_OK | fs.constants.X_OK);

    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const dStat = fs.lstatSync(dir);
    if (!dStat.isDirectory() || dStat.uid !== uid)
      deny("Key folder is damaged or not an owner-only directory");
    if (dStat.mode & 0o077)
      deny("Key folder is accessible to other users (expected mode 0700)");
    fs.accessSync(
      dir,
      fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK,
    );

    for (let attempt = 0; attempt < 2; attempt++) {
      let fd;
      try {
        fd = fs.openSync(file, "wx", 0o600);
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      if (fd !== undefined) {
        const key = memoryKey();
        try {
          fs.writeFileSync(fd, key + "\n");
        } catch (e) {
          try {
            fs.unlinkSync(file);
          } catch {}
          throw e;
        } finally {
          fs.closeSync(fd);
        }
        return { key, saved: true };
      }
      const fStat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!fStat) continue;
      if (!fStat.isFile() || fStat.nlink !== 1 || fStat.uid !== uid)
        deny("Saved key file is a link or not owned by this user");
      if (fStat.mode & 0o077)
        deny(
          "Saved key file is accessible to other users (expected mode 0600)",
        );
      let raw = fs.readFileSync(file, "utf8").trim();
      if (!raw && Date.now() - fStat.mtimeMs < 200) {
        await delay(15);
        raw = fs.readFileSync(file, "utf8").trim();
      }
      if (!keyPattern.test(raw)) deny("Saved key file is damaged");
      return { key: raw, saved: true };
    }
    return fallback("Key file could not be created");
  } catch (error) {
    return fallback(
      error.reason ||
        (error.path === dir ||
        String(error.path || "").startsWith(dir + path.sep)
          ? "Key folder cannot be written"
          : "State folder cannot be written"),
    );
  }
}

export const documentKey = async (address, commentsOnly, targetPath) =>
  (await resolveKey(address, commentsOnly, targetPath)).key;

export function savedEndpoints(host, port) {
  const dir = path.join(baseDir(), "reader-keys");
  try {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.uid !== process.getuid()) return [];
    const seen = new Set(),
      endpoints = [];
    for (const name of fs.readdirSync(dir)) {
      const m = name.match(entryPattern);
      if (!m) continue;
      const p = Number(m[1]),
        h = m[4],
        id = p + "-" + h;
      if ((!port || p === port) && (!host || h === host) && !seen.has(id)) {
        seen.add(id);
        endpoints.push({ host: h, port: p });
      }
    }
    return endpoints;
  } catch {
    return [];
  }
}

export function revokeKeys(host, port) {
  const dir = path.join(baseDir(), "reader-keys");
  let stat;
  try {
    stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  } catch {
    throw Error(
      "Could not check saved Reader keys; check permissions on the state folder.",
    );
  }
  if (!stat) return 0;
  if (!stat.isDirectory() || stat.uid !== process.getuid())
    throw Error(
      "Saved Reader key folder is not an owner-only directory; remove or fix it manually.",
    );
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    throw Error(
      "Could not list saved Reader keys; check permissions on the state folder.",
    );
  }
  let removed = 0,
    failed = false;
  for (const name of names) {
    if (host || port) {
      const m = name.match(entryPattern);
      if (!m || (port && Number(m[1]) !== port) || (host && m[4] !== host))
        continue;
    }
    try {
      fs.unlinkSync(path.join(dir, name));
      removed++;
    } catch (e) {
      if (e.code !== "ENOENT") failed = true;
    }
  }
  try {
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  } catch {}
  if (failed)
    throw Error(
      "Could not delete saved Reader keys; check permissions on the state folder.",
    );
  return removed;
}
