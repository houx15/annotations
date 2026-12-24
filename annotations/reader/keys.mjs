// Owner-only persistent keys: one 0600 file per (port, mode, path hash, host)
// inside a 0700 reader-keys/ directory. Created exclusively, never rewritten.
// Only the process that owns the port reads or creates its keys.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

const deny = (reason) => {
  throw Object.assign(Error(reason), { reason });
};
const keyDir = () =>
  path.join(
    process.env.ANNOTATIONS_STATE_DIR ||
      path.join(os.homedir(), ".local/share/annotations"),
    "reader-keys",
  );
function ownFolder(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.uid !== process.getuid()))
    deny(
      "The key folder is damaged or not yours / 密钥目录已损坏或不属于当前用户",
    );
  return stat;
}

export function resolveKey(address, commentsOnly, targetPath) {
  const key = randomBytes(32).toString("base64url");
  if (!address.local && !address.tailnet) return { key };
  const dir = keyDir();
  const mode = commentsOnly ? "comments" : "full";
  const digest = createHash("sha256").update(String(targetPath)).digest("hex");
  const file = path.join(
    dir,
    `${address.port}-${mode}-${digest}-${address.host}`,
  );
  try {
    if (!ownFolder(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (ownFolder(dir).mode & 0o077)
      deny(
        "Other users can access the key folder (expected mode 0700) / 其他用户可访问密钥目录（权限应为 0700）",
      );
    // Never reuse a saved key that close would be unable to delete.
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
      try {
        fs.writeFileSync(file, key + "\n", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if (error.code !== "EEXIST") fs.rmSync(file, { force: true });
        throw error;
      }
      return { key };
    }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid())
      deny(
        "The saved key is a link or not yours / 已保存的密钥是链接或不属于当前用户",
      );
    if (stat.mode & 0o077)
      deny(
        "Other users can access the saved key (expected mode 0600) / 其他用户可访问已保存的密钥（权限应为 0600）",
      );
    const saved = fs.readFileSync(file, "utf8").trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(saved))
      deny("The saved key is damaged / 已保存的密钥已损坏");
    return { key: saved };
  } catch (error) {
    const [en, zh] = (
      error.reason || "The key folder cannot be written / 无法写入密钥目录"
    ).split(" / ");
    return {
      key,
      warning: `${en}; this link will not survive a restart. / ${zh}，此链接在重启后失效。`,
    };
  }
}

export function savedKeys(host, port) {
  const dir = keyDir();
  if (!ownFolder(dir)) return [];
  return fs.readdirSync(dir).flatMap((name) => {
    const m = name.match(/^(\d+)-(?:full|comments)-[0-9a-f]{64}-(.+)$/);
    if (!m || (port && Number(m[1]) !== port) || (host && m[2] !== host))
      return [];
    return { file: path.join(dir, name), host: m[2], port: Number(m[1]) };
  });
}

export function revokeKeys(host, port) {
  let failed;
  try {
    for (const { file } of savedKeys(host, port)) {
      try {
        fs.rmSync(file, { force: true });
      } catch (error) {
        failed = error;
      }
    }
    if (failed) throw failed;
  } catch (error) {
    const [en, zh] = (
      error.reason || "Check its permissions / 请检查目录权限"
    ).split(" / ");
    throw Error(
      `Could not delete saved Reader keys. ${en}. / 无法删除已保存的密钥。${zh}。`,
    );
  }
  try {
    fs.rmdirSync(keyDir());
  } catch {
    /* Missing, or other Readers still keep keys here. */
  }
}
