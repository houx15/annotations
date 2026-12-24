import fs from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { tailnetIP } from "./address.mjs";
import { listenControl } from "./control.mjs";
import { resolveKey, revokeKeys } from "./keys.mjs";

const read = (name) => fs.readFileSync(new URL(name, import.meta.url), "utf8");
const unlock = read("unlock.js");
const shell = read("index.html");
const ended = `<section id="ended" hidden style="margin:12vh auto;padding:24px;max-width:32rem;font:17px/1.6 system-ui;color:#263841">
<small style="color:#47695c;font-weight:600">Annotations · 本地批注</small>
<h1 style="margin:12px 0;font-size:30px">Session ended</h1>
<p>Ask your agent to open the report again and send you a new private link.</p>
<p lang="zh">阅读已结束。请让智能体重新打开报告，发送新的私密链接。</p></section>`;

// Two public, data-free shells. The report frame keeps its own CSP and
// opaque origin. The parent sends the fetched HTML, never its credential.
function bootstrap(req, res, send, origin) {
  const params = new URL(req.url, origin).searchParams;
  const https = params.get("remote") === "1" ? " https:" : "";
  if (params.has("frame")) {
    res.setHeader(
      "Content-Security-Policy",
      `sandbox allow-scripts; default-src 'none'; base-uri 'none'; script-src 'unsafe-inline' data:${https}; style-src 'unsafe-inline' data:${https}; img-src data: blob:${https}; font-src data:${https}; frame-ancestors 'self'`,
    );
    return send(
      `<!doctype html><meta charset="utf-8"><script>
      addEventListener("message", e => {
        if (e.source !== parent || e.origin !== ${JSON.stringify(origin)} || typeof e.data?.report !== "string") return;
        document.open();
        document.write(e.data.report);
        document.close();
      });
    </script>`,
      "text/html",
    );
  }
  const nonce = randomBytes(18).toString("base64");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-src 'self'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:${https}; frame-ancestors 'none'; base-uri 'none'`,
  );
  return send(
    shell
      .replace("<body>", "<body hidden>" + ended)
      .replace(
        "</body>",
        () => `<script nonce="${nonce}">${unlock}</script></body>`,
      ),
    "text/html",
  );
}

const matchesToken = (value, token) =>
  typeof value === "string" &&
  typeof token === "string" &&
  Buffer.byteLength(value) === token.length &&
  timingSafeEqual(Buffer.from(value), Buffer.from(token));

export function guard(
  server,
  address,
  register,
  clear,
  body,
  idleMs = 2 * 60 * 60 * 1000,
  options = {},
) {
  const active = new Map();
  const matchesAny = (value) => {
    let ok = false;
    for (const { key } of active.values())
      if (matchesToken(value, key)) ok = true;
    return ok;
  };
  let timer,
    waitTimer,
    control,
    waiting = false,
    closing = false,
    stopped = false;
  const sockets = new Set();
  function drop() {
    closing = true;
    active.clear();
  }
  function scheduleIdle() {
    clearTimeout(timer);
    if (stopped || closing || waiting) return;
    timer = setTimeout(() => {
      if (syncWaiters()) return;
      const limit = options.taskIdleMs ?? 24 * 60 * 60 * 1000;
      if (options.pending?.() && limit > idleMs)
        timer = setTimeout(() => {
          if (!syncWaiters()) stop();
        }, limit - idleMs);
      else stop();
    }, idleMs);
  }
  function syncWaiters() {
    if (stopped || closing || !options.waiting) return false;
    const live = Boolean(options.waiting());
    if (live) {
      waiting = true;
      clearTimeout(timer);
    } else if (waiting) {
      waiting = false;
      scheduleIdle();
    }
    return live;
  }
  function reset() {
    if (!syncWaiters()) scheduleIdle();
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    drop();
    clearTimeout(timer);
    clearInterval(waitTimer);
    clear();
    control?.close();
    if (server.listening) server.close();
    // Flush the final event on open streams before closing their sockets.
    // Bound the drain time even for a client that stopped reading.
    for (const socket of sockets) {
      socket.setTimeout(1000, () => socket.destroy());
      socket.destroySoon();
    }
  }
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    control?.ensure?.();
  });
  server.once("close", stop);
  server.once("listening", () => {
    control = listenControl(
      address,
      async (file) => {
        const registered = register(file);
        const target = typeof registered === "string" ? registered : file;
        let entry = active.get(target);
        if (!entry || !entry.saved) {
          const resolved = await resolveKey(
            address,
            Boolean(options.commentsOnly),
            target,
          );
          if (entry && !resolved.saved)
            entry = { ...entry, warning: resolved.warning };
          else {
            entry = resolved;
            active.set(target, entry);
          }
        }
        reset();
        return { key: entry.key, warning: entry.warning };
      },
      stop,
      body,
      {
        ...options,
        drop,
        follow: (payload) => {
          options.followed?.(payload);
          syncWaiters();
        },
        revoke: () => revokeKeys(address.host, address.port),
        task:
          options.task &&
          (async (payload) => {
            const result = await options.task(payload);
            reset();
            return result;
          }),
      },
    );
    if (options.waiting) {
      waitTimer = setInterval(
        syncWaiters,
        Math.min(1000, Math.max(50, Math.floor(idleMs / 5))),
      );
      waitTimer.unref();
    }
    reset();
  });
  async function authorize(req, res, url, send, deny) {
    if (
      stopped ||
      closing ||
      (address.tailnet && !tailnetIP(req.socket.remoteAddress))
    )
      return deny();
    if (url === "/unlock" && req.method === "GET")
      return bootstrap(req, res, send, address.origin);
    if (!active.size) return send("Reader starting", "text/plain", 503);
    if (!matchesAny(req.headers["x-annotations-key"])) {
      res.setHeader("X-Annotations-Expired", "1");
      if (url === "/" && req.method === "GET")
        return send(
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
            ended.replace(" hidden", ""),
          "text/html",
          403,
        );
      return deny();
    }
    // Background refreshes caused by wait heartbeats are not user activity.
    if (
      !["/state", "/events"].includes(url) ||
      req.headers["x-annotations-passive"] !== "1"
    )
      reset();
    return true;
  }
  authorize.allows = (req, targets) => {
    const value = req.headers["x-annotations-key"];
    let ok = false;
    for (const target of targets)
      if (matchesToken(value, active.get(target)?.key)) ok = true;
    return ok;
  };
  authorize.checkWaiters = syncWaiters;
  return authorize;
}
