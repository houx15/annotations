import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import {
  readerAddress,
  verifyInterface,
} from "../../annotations/reader/address.mjs";
import { guard } from "../../annotations/reader/access.mjs";
import {
  register,
  taskRequest,
  readyTasks,
  followReader,
} from "../../annotations/reader/control.mjs";
import { assetRoots, resources } from "../../annotations/reader/assets.mjs";
import { serve } from "../../annotations/reader/server.mjs";

const cli = (...args) =>
  promisify(execFile)(
    process.execPath,
    ["annotations/bin/annotations.mjs", ...args],
    { env: { ...process.env, ANNOTATIONS_HOST: "" }, timeout: 4000 },
  );
const port = 30000 + (process.pid % 9000);
function temp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(os.tmpdir() + "/ann-listener-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Tailscale CIDR also requires a local interface and Tailscale ownership", () => {
  const addr = readerAddress("100.64.1.2", port);
  const interfaces = { en0: [{ address: addr.host }] };
  assert.throws(() => verifyInterface(addr, {}, () => [addr.host]), /assigned/);
  assert.throws(
    () => verifyInterface(addr, interfaces, () => ["100.64.1.3"]),
    /Tailscale/,
  );
  verifyInterface(addr, interfaces, () => [addr.host]);
});

test("Tailscale IPv6 fails before opening a socket or querying the CLI", async () => {
  const ip = "fd7a:115c:a1e0::1";
  assert.throws(() => serve(port, ip), /IPv6.*IPv4/);
  await assert.rejects(
    cli("open", "tests/fixtures/en-report.md", "--host", ip, "--no-browser"),
    /IPv6.*IPv4/,
  );
});

// Exercise the network gate and the real private control socket in isolation.
// Bind this test only to loopback, without requiring a Tailscale installation.
async function gated(t, idle, options) {
  const address = readerAddress("127.0.0.1", port);
  const files = new Set();
  const server = http.createServer(async (req, res) => {
    const send = (text, type, status = 200) => {
      res.writeHead(status, { "Content-Type": type }).end(text);
    };
    const deny = () => {
      res.writeHead(403).end();
    };
    if (await authorize(req, res, req.url, send, deny)) {
      if (req.url === "/events") return res.write(": open\n\n");
      res.end("authorized");
    }
  });
  const authorize = guard(
    server,
    address,
    (file) => files.add(file),
    () => files.clear(),
    async (req) => {
      let s = "";
      for await (const part of req) s += part;
      return s;
    },
    idle,
    options,
  );
  server.listen(port, address.host);
  t.after(() => {
    server.close();
    server.closeAllConnections?.();
  });
  await once(server, "listening");
  const token = await register(address, "sample.md");
  assert.ok(token && files.has("sample.md"));
  const request = (path, init) =>
    fetch(address.origin + path, {
      ...init,
      signal: AbortSignal.timeout(2000),
    });
  return {
    address,
    files,
    server,
    request,
    authorize,
    headers: { "x-annotations-key": token },
  };
}

test("network listener requires a secret for reads and writes, even with a matching Origin", async (t) => {
  const { address, request, headers, authorize } = await gated(t);
  for (const path of [
    "/",
    "/state",
    "/events",
    "/asset/anything",
    "/doc",
    "/open",
    "/change",
  ]) {
    const method = ["/change", "/open"].includes(path) ? "POST" : "GET";
    for (const key of ["", "wrong"]) {
      const res = await request(path, {
        method,
        headers: { "x-annotations-key": key, origin: address.origin },
      });
      assert.equal(res.status, 403);
    }
  }
  assert.equal((await request("/state", { headers })).status, 200);
  assert.equal(
    (await request("/change", { method: "POST", headers })).status,
    200,
  );
  address.tailnet = true;
  const peer = (remoteAddress) =>
    authorize(
      { socket: { remoteAddress }, headers },
      null,
      "/state",
      null,
      () => false,
    );
  assert.equal(await peer("192.0.2.2"), false);
  assert.equal(await peer("100.64.1.2"), true);
});

test("network listener never sets or accepts a session cookie and explains expiry", async (t) => {
  const { request, headers } = await gated(t);
  const cookie = "annotations_" + port + "=" + headers["x-annotations-key"];
  const state = await request("/state", { headers: { cookie } });
  assert.equal(state.status, 403);
  assert.equal(state.headers.get("x-annotations-expired"), "1");
  const stale = await request("/");
  assert.equal(stale.status, 403);
  assert.match(await stale.text(), /Ask your agent to open the report again/);
  for (const path of ["/unlock", "/client", "/state"]) {
    const response = await request(path, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.has("set-cookie"), false);
  }
});

test("close revokes opened files, cuts event streams and rotates the token", async (t) => {
  const { files, server, request, headers } = await gated(t);
  const stream = await request("/events", { headers });
  const stopped = once(server, "close");
  const result = await cli("close", "--port", port);
  assert.equal(JSON.parse(result.stdout).closed, 1);
  await stopped;
  assert.equal(files.size, 0);
  await assert.rejects(stream.text());
  const next = await gated(t);
  assert.equal((await next.request("/state", { headers })).status, 403);
});

test(
  "idle expiry clears registrations and closes the listener",
  { timeout: 3000 },
  async (t) => {
    const { files, server, request } = await gated(t, 250);
    const stopped = once(server, "close");
    assert.equal((await request("/state")).status, 403);
    await stopped;
    assert.equal(files.size, 0);
  },
);

test("only referenced assets and their local CSS dependencies are served", (t) => {
  const dir = temp(t),
    file = dir + "/report.html";
  fs.mkdirSync(dir + "/styles");
  fs.writeFileSync(
    dir + "/styles/main.css",
    "body { background: url('../used.png') }",
  );
  for (const name of ["used.png", "sibling.png", "pic.svg", "script.js"])
    fs.writeFileSync(dir + "/" + name, "asset");
  const html =
    '<link rel="stylesheet" href="styles/main.css"><img src="pic.svg"><script src="script.js"></script><!-- <img src="sibling.png"> -->';
  const roots = assetRoots();
  const base = roots.base(file, html);
  const status = (name) =>
    roots.serve(
      base + name,
      { setHeader() {} },
      () => 200,
      () => 403,
    );
  for (const name of ["used.png", "pic.svg", "script.js", "styles/main.css"])
    assert.equal(status(name), 200);
  assert.equal(status("sibling.png"), 403);
  assert.equal(status("../sibling.png"), 403);
  const embedded = resources(file, html, true).html;
  assert.match(embedded, /data:text\/css;base64,/);
  assert.match(embedded, /data:image\/svg\+xml;base64,/);
  roots.base(file, "<p>No images</p>");
  assert.equal(status("pic.svg"), 403);
});

test("folder GET excludes hidden, unsupported and missing paths and writes no sidecar", async (t) => {
  const dir = temp(t);
  for (const sub of [".hidden", "node_modules"]) {
    fs.mkdirSync(dir + "/" + sub);
    fs.writeFileSync(dir + "/" + sub + "/test.md", "hidden");
  }
  fs.writeFileSync(dir + "/test.md", "read me");
  fs.writeFileSync(dir + "/image.png", "asset");
  const server = serve(port);
  t.after(() => {
    server.close();
    server.closeAllConnections?.();
  });
  await once(server, "listening");
  await assert.rejects(
    cli("open", dir, "--host=100.64.1.2", "--no-browser"),
    /with a space/,
  );
  const { stdout } = await cli("open", dir, "--port", port, "--no-browser");
  const { origin, hash } = new URL(stdout);
  const headers = {
    "x-annotations-key": new URLSearchParams(hash.slice(1)).get("k"),
  };
  assert.equal(origin, "http://127.0.0.1:" + port);
  const get = (name) =>
    fetch(origin + "/state?file=" + encodeURIComponent(dir + "/" + name), {
      headers,
    });
  for (const name of [
    ".hidden/test.md",
    "node_modules/test.md",
    "image.png",
    "missing.md",
  ])
    assert.equal((await get(name)).status, 403);
  assert.equal((await get("test.md")).status, 200);
  assert.equal(fs.existsSync(dir + "/test.md.annotations.json"), false);
});

test("loopback uses private registration, authenticated reads and writes, and targeted CLI shutdown", async (t) => {
  const dir = temp(t),
    file = dir + "/sample.md",
    other = dir + "/other.md";
  fs.writeFileSync(file, "Document");
  fs.writeFileSync(other, "Other");
  const server = serve(port);
  t.after(() => {
    server.close();
    server.closeAllConnections?.();
  });
  await once(server, "listening");
  const open = async () =>
    new URL((await cli("open", file, "--port", port, "--no-browser")).stdout);
  const { origin, hash, search } = await open();
  const key = new URLSearchParams(hash.slice(1)).get("k");
  assert.ok(key && (await open()).hash === hash);
  const headers = { "x-annotations-key": key };
  assert.equal(
    (await fetch(origin + "/state" + search, { headers })).status,
    200,
  );
  for (const auth of [{}, headers]) {
    const registration = await fetch(origin + "/open", {
      method: "POST",
      headers: { ...auth, "x-annotations-cli": "1" },
      body: other,
    });
    assert.equal(registration.status, 403);
  }
  assert.equal(
    (
      await fetch(origin + "/state?file=" + encodeURIComponent(other), {
        headers,
      })
    ).status,
    403,
  );
  for (const route of ["/state", "/doc", "/client", "/events", "/change"]) {
    const response = await fetch(
      origin + route + search,
      route === "/change"
        ? {
            method: "POST",
            headers: { origin, "content-type": "application/json" },
            body: JSON.stringify({ action: "export" }),
          }
        : {},
    );
    assert.equal(response.status, 403);
  }
  assert.equal(fs.existsSync(file + ".pre-export"), false);
  const stopped = once(server, "close");
  const result = await cli("close", "--host", "127.0.0.1", "--port", port);
  assert.equal(JSON.parse(result.stdout).closed, 1);
  await stopped;
  assert.equal(server.listening, false);
});

test(
  "Task commands reset idle expiry and pending work extends it only to the task limit",
  { timeout: 4000 },
  async (t) => {
    const { address, server, files } = await gated(t, 350, {
      task: ({ op }) => ({ op }),
      pending: () => true,
      taskIdleMs: 850,
    });
    const closed = once(server, "close");
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal((await taskRequest(address, { op: "step" })).op, "step");
    await new Promise((resolve) => setTimeout(resolve, 690));
    assert.ok(server.listening);
    await closed;
    assert.equal(files.size, 0);
  },
);

test("A wait without flags uses a unique local owner and refuses ambiguity", async (t) => {
  const options = { poll: async () => [{ taskId: "test" }] };
  const { address } = await gated(t, 5000, options);
  // Keep discovery isolated from any other Readers on the test machine.
  const original = fs.readdirSync;
  const names = [address.port + "-" + address.host + ".sock"];
  fs.readdirSync = (dir, ...args) =>
    dir === "/tmp/annotations-" + process.getuid()
      ? names
      : original(dir, ...args);
  try {
    const result = await readyTasks(undefined, "sample.md", ["test"]);
    assert.equal(result[0].port, address.port);
    assert.equal(result[0].host, address.host);
    names.push(names[0]);
    await assert.rejects(
      readyTasks(undefined, "sample.md", ["test"]),
      /Multiple Readers/,
    );
  } finally {
    fs.readdirSync = original;
  }
});

test(
  "following the Reader and passive state refreshes leave idle expiry intact",
  { timeout: 4000 },
  async (t) => {
    const { address, server, request, headers } = await gated(t, 600, {
      poll: async () => undefined,
    });
    const alive = followReader(address);
    const closed = once(server, "close");
    assert.deepEqual(await alive(), { commentsOnly: false });
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(
      (
        await request("/state", {
          headers: { ...headers, "x-annotations-passive": "1" },
        })
      ).status,
      200,
    );
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.equal(server.listening, false);
    await closed;
    assert.equal(await alive(), false);
    const file = temp(t) + "/test.md";
    fs.writeFileSync(file, "Example");
    const { stdout } = await cli(
      "wait",
      file,
      "--follow",
      "--host",
      address.host,
      "--port",
      String(address.port),
    );
    assert.deepEqual(JSON.parse(stdout), { closed: true });
  },
);

for (const version of ["1.0", "1.1"])
  test(
    "Follow refuses a " + version + " Reader before publishing a heartbeat",
    async (t) => {
      const file = temp(t) + "/sample.md";
      fs.writeFileSync(file, "Example");
      const socket =
        "/tmp/annotations-" + process.getuid() + "/" + port + "-127.0.0.1.sock";
      const server = http.createServer((req, res) => {
        req.resume();
        res
          .writeHead(req.url === "/ready" && version === "1.1" ? 200 : 400)
          .end();
      });
      server.listen(socket);
      t.after(() => server.close());
      await once(server, "listening");
      await assert.rejects(
        cli("wait", file, "--follow", "--port", String(port), "--timeout", "1"),
        /older version.*close it and open again/i,
      );
      assert.equal(fs.existsSync(file + ".annotations.json"), false);
    },
  );

test(
  "A slow follow probe retries through an eleven-second pause",
  { timeout: 20000 },
  async (t) => {
    const address = readerAddress("127.0.0.1", port);
    const socket =
      "/tmp/annotations-" + process.getuid() + "/" + port + "-127.0.0.1.sock";
    let calls = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      if (++calls < 3) return;
      setTimeout(() => res.end(JSON.stringify({ commentsOnly: true })), 1000);
    });
    server.listen(socket);
    t.after(() => server.close());
    await once(server, "listening");
    assert.deepEqual(await followReader(address)(), { commentsOnly: true });
    assert.equal(calls, 3);
  },
);
