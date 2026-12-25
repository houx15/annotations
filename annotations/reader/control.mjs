// Local CLI control for all listeners. Socket files contain no credentials.
// The per-user directory keeps other local users out, even before accept().
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { revokeKeys, savedKeys } from "./keys.mjs";

function directoryInfo() {
  const dir =
    process.env.ANNOTATIONS_RUNTIME_DIR ||
    "/tmp/annotations-" + process.getuid();
  const existed = fs.lstatSync(dir, { throwIfNoEntry: false }) !== undefined;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw Error("Unsafe Reader socket directory");
  return { dir, existed };
}
function directory() {
  return directoryInfo().dir;
}
function socketName({ host, port }) {
  return directory() + "/" + port + "-" + host + ".sock";
}

function wakeReader({ host, port }) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (alive) => {
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(300, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const oldReader =
  "This Reader is from an older version. Close it and open again. / 阅读器版本较旧，请关闭后重新打开。";
function rawRequest(socketPath, path, file) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path,
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(
          ["/task", "/knowledge"].includes(path)
            ? 15000
            : path === "/follow"
              ? 5000
              : 1500,
        ),
      },
      (res) => {
        let value = "";
        res.setEncoding("utf8");
        res.on("data", (s) => (value += s));
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode !== 200)
            return reject(
              Error(
                value ||
                  ([
                    "/task",
                    "/open-tasks",
                    "/open-comments",
                    "/follow",
                  ].includes(path)
                    ? oldReader
                    : "Reader refused " + path),
              ),
            );
          const rawNotice = res.headers["x-annotations-notice"];
          resolve({
            body: value,
            instance: res.headers["x-annotations-instance"],
            notice: rawNotice ? decodeURIComponent(rawNotice) : "",
          });
        });
      },
    );
    req.on("error", (e) => {
      if (["ENOENT", "ECONNREFUSED"].includes(e.code)) resolve(null);
      else reject(e);
    });
    req.end(file);
  });
}

async function requestMeta(socketPath, path, file, address) {
  const first = await rawRequest(socketPath, path, file);
  if (first !== null || !address || !(await wakeReader(address))) return first;
  for (let i = 0; i < 12; i++) {
    await delay(50);
    const retry = await rawRequest(socketPath, path, file);
    if (retry !== null) return retry;
  }
  return null;
}

async function request(socketPath, path, file, address) {
  return (await requestMeta(socketPath, path, file, address))?.body ?? null;
}

export const registerWithNotice = (address, file, commentsOnly = false) =>
  requestMeta(
    socketName(address),
    commentsOnly ? "/open-comments" : "/open-tasks",
    file,
    address,
  );

export const register = async (address, file, commentsOnly = false) =>
  (await registerWithNotice(address, file, commentsOnly))?.body ?? null;

export async function taskRequest(address, payload) {
  const result = await request(
    socketName(address),
    "/task",
    JSON.stringify(payload),
    address,
  );
  if (!result)
    throw Error(
      "No active Reader here. Use the same --host and --port as open.",
    );
  return JSON.parse(result);
}

// Probe capabilities without resetting idle time. Older Readers count
// heartbeat-driven page refreshes as activity and cannot safely be followed.
export function followReader(address, file = "") {
  const payload = file ? process.pid + "\n" + file : "";
  let expectedInstance,
    attached = false;
  return async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await requestMeta(
          socketName(address),
          "/follow",
          payload,
          address,
        );
        if (response === null) return false;
        if (!response.body) throw Error(oldReader);
        const parsed = JSON.parse(response.body);
        if (!attached) {
          expectedInstance = response.instance;
          attached = true;
        } else if (response.instance !== expectedInstance) return false;
        return { commentsOnly: Boolean(parsed.commentsOnly) };
      } catch (error) {
        if (attempt >= 2 || !["ABORT_ERR", "ECONNRESET"].includes(error.code))
          throw error;
      }
    }
  };
}

// Match live jobs, never trust a listener address supplied by a sidecar.
export async function readyTasks(address, file, ids) {
  const { dir, existed } = directoryInfo();
  if (!address && !existed) await delay(500);
  const sockets = address
    ? [socketName(address)]
    : fs
        .readdirSync(dir)
        .filter((name) => name.endsWith(".sock"))
        .map((name) => dir + "/" + name);
  const matches = (
    await Promise.all(
      sockets.map(async (path) => {
        try {
          const result = await request(
            path,
            "/ready",
            JSON.stringify({ file, ids }),
            address,
          );
          if (result) return JSON.parse(result);
        } catch (error) {
          if (address) throw error;
        }
      }),
    )
  ).filter(Boolean);
  if (matches.length !== 1)
    throw Error(
      matches.length
        ? "Multiple Readers have ready tasks. Specify --host and --port."
        : "No active Reader for this task. Check --host and --port.",
    );
  return matches[0];
}

export async function closeReaders(host, port) {
  const targets = new Map(),
    failed = [];
  let count = 0,
    notice = "";
  const add = (h, p) => {
    if ((!host || h === host) && (!port || p === port))
      targets.set(p + "-" + h, { host: h, port: p });
  };
  try {
    const { dir } = directoryInfo();
    if (host && port) add(host, port);
    else {
      try {
        for (const saved of savedKeys(host, port)) add(saved.host, saved.port);
      } catch {
        /* revokeKeys reports an unusable key folder below. */
      }
      // Give running Readers time to recreate a deleted socket.
      await delay(500);
      for (const name of fs.readdirSync(dir)) {
        const m = name.match(/^(\d+)-(.+)\.sock$/);
        if (m) add(m[2], Number(m[1]));
      }
    }
    for (const [name, address] of targets) {
      try {
        const reply = await requestMeta(
          socketName(address),
          "/close",
          "",
          address,
        );
        if (!reply) continue;
        count++;
        notice ||= reply.notice;
      } catch (error) {
        failed.push(name + ": " + error.message);
      }
    }
  } catch (error) {
    failed.push(error.message);
  }
  try {
    revokeKeys(host, port);
  } catch (error) {
    notice ||= error.message;
  }
  if (notice) console.error(notice);
  if (failed.length)
    throw Error(
      `Closed ${count}. Cannot check or stop other Readers (${failed.join(", ")}). / 已关闭 ${count} 个，无法检查或停止其他阅读器。`,
    );
  return count;
}

// Only the local CLI may inspect a live Reader's unsaved receipt count.
export async function pendingQuestions(base, retry) {
  const dir = directory();
  const payload = JSON.stringify({ base, retry });
  const sockets = fs.readdirSync(dir).filter((name) => name.endsWith(".sock"));
  const counts = await Promise.all(
    sockets.map(async (name) => {
      try {
        return (
          Number(await request(dir + "/" + name, "/knowledge", payload)) || 0
        );
      } catch {
        return 0;
      } // A closed or older Reader has no queue.
    }),
  );
  return counts.reduce((a, b) => a + b, 0);
}

export function listenControl(
  address,
  open,
  close,
  body,
  { commentsOnly = false, task, poll, follow, revoke, drop, knowledge } = {},
) {
  const instance = randomUUID();
  let control = null,
    currentIno = null,
    binding = false,
    closed = false;

  const handler = async (req, res) => {
    res.setHeader("X-Annotations-Instance", instance);
    try {
      if (
        req.method === "POST" &&
        ["/open", "/open-tasks", "/open-comments"].includes(req.url)
      ) {
        if ((req.url === "/open-comments") !== commentsOnly)
          return res
            .writeHead(409)
            .end(
              "Reader mode differs. Use another port or close this listener first.",
            );
        const result = await open(await body(req));
        if (result && typeof result === "object") {
          if (result.warning)
            res.setHeader(
              "X-Annotations-Notice",
              encodeURIComponent(result.warning),
            );
          return res.end(result.key);
        }
        return res.end(result);
      }
      if (
        req.method === "POST" &&
        req.url === "/knowledge" &&
        knowledge &&
        !commentsOnly
      )
        return res.end(String(knowledge(JSON.parse(await body(req)))));
      if (req.method === "POST" && req.url === "/follow") {
        follow?.(await body(req));
        return res.end(JSON.stringify({ commentsOnly }));
      }
      if (req.method === "POST" && req.url === "/ready" && poll) {
        const { file, ids } = JSON.parse(await body(req));
        const ready = await poll(file, ids);
        const { host, port } = address;
        return res.end(
          ready ? JSON.stringify(ready.map((t) => ({ ...t, host, port }))) : "",
        );
      }
      if (req.method === "POST" && req.url === "/task" && task) {
        try {
          return res.end(
            JSON.stringify(await task(JSON.parse(await body(req)))),
          );
        } catch (error) {
          return res.writeHead(400).end(error.message);
        }
      }
      if (req.method === "POST" && req.url === "/close") {
        drop?.();
        setImmediate(close);
        let warning = "";
        try {
          await revoke?.();
        } catch (error) {
          warning = error.message;
        }
        if (warning)
          res.setHeader("X-Annotations-Notice", encodeURIComponent(warning));
        return res.end("closed", close);
      }
    } catch {
      /* Send no paths or secrets on failure. */
    }
    res.writeHead(400).end();
  };

  function bindFresh(initial) {
    if (closed || binding) return;
    let path;
    try {
      path = socketName(address);
    } catch (error) {
      if (initial) throw error;
      return;
    }
    // Only the process which has already bound this exact TCP endpoint gets here.
    if (initial) fs.rmSync(path, { force: true });
    const next = http.createServer(handler);
    binding = true;
    control = next;
    next.on("error", () => {
      binding = false;
    });
    next.listen(path, () => {
      binding = false;
      currentIno = fs.lstatSync(path, { throwIfNoEntry: false })?.ino ?? null;
    });
    currentIno = fs.lstatSync(path, { throwIfNoEntry: false })?.ino ?? null;
  }

  function ensure() {
    if (closed || binding) return;
    let path;
    try {
      path = socketName(address);
    } catch {
      return;
    }
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });
    if (
      control &&
      stat &&
      stat.isSocket() &&
      (currentIno === null || stat.ino === currentIno)
    )
      return;
    if (!control) {
      bindFresh(false);
      return;
    }
    // Close the unlinked Unix socket server before rebinding the same path so
    // libuv pipe cleanup never unlinks the newly bound socket file.
    const previous = control;
    control = null;
    currentIno = null;
    binding = true;
    previous.close(() => {
      binding = false;
      if (!closed) bindFresh(false);
    });
    previous.closeAllConnections?.();
  }

  bindFresh(true);
  const heal = setInterval(ensure, 400);
  heal.unref();

  return {
    ensure,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(heal);
      control?.close();
    },
  };
}
