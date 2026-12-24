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

async function freePort() {
  const probe = http.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const chosen = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return chosen;
}

async function isolatedEnv(t) {
  const dir = temp(t);
  const runtimeDir = fs.mkdtempSync("/tmp/ann-rt-");
  fs.chmodSync(runtimeDir, 0o700);
  const testPort = await freePort();
  const prevHome = process.env.HOME;
  const prevState = process.env.ANNOTATIONS_STATE_DIR;
  const prevRuntime = process.env.ANNOTATIONS_RUNTIME_DIR;
  process.env.HOME = dir;
  process.env.ANNOTATIONS_STATE_DIR = dir + "/.local/share/annotations";
  process.env.ANNOTATIONS_RUNTIME_DIR = runtimeDir;
  t.after(() => {
    process.env.HOME = prevHome;
    if (prevState === undefined) delete process.env.ANNOTATIONS_STATE_DIR;
    else process.env.ANNOTATIONS_STATE_DIR = prevState;
    if (prevRuntime === undefined) delete process.env.ANNOTATIONS_RUNTIME_DIR;
    else process.env.ANNOTATIONS_RUNTIME_DIR = prevRuntime;
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(
      "/tmp/annotations-" +
        process.getuid() +
        "/" +
        testPort +
        "-127.0.0.1.sock",
      { force: true },
    );
  });
  const runCli = (...args) =>
    promisify(execFile)(
      process.execPath,
      ["annotations/bin/annotations.mjs", ...args],
      {
        env: {
          ...process.env,
          ANNOTATIONS_HOST: "",
          HOME: dir,
          ANNOTATIONS_STATE_DIR: dir + "/.local/share/annotations",
          ANNOTATIONS_RUNTIME_DIR: runtimeDir,
        },
        timeout: 20000,
      },
    );
  return { dir, runtimeDir, testPort, runCli };
}

test(
  "one-second idle limit closes without a waiter and counts from when the last waiter leaves",
  { timeout: 10000 },
  async (t) => {
    const { dir, testPort, runCli } = await isolatedEnv(t);
    const file = dir + "/report.md";
    fs.writeFileSync(file, "# Report\n\nVisits rose by 25%.");

    // Without a waiter: closes after ~1 second.
    const first = serve(testPort, "127.0.0.1", false, false, 1000);
    t.after(() => {
      first.close();
      first.closeAllConnections?.();
    });
    await once(first, "listening");
    await runCli(
      "open",
      file,
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--no-browser",
    );
    const t0 = Date.now();
    await once(first, "close");
    const elapsedWithoutWaiter = Date.now() - t0;
    assert.ok(elapsedWithoutWaiter >= 850 && elapsedWithoutWaiter < 1900);

    // With a live waiter: stays open past 1s, and counts 1s from when the waiter exits.
    const second = serve(testPort, "127.0.0.1", false, false, 1000);
    t.after(() => {
      second.close();
      second.closeAllConnections?.();
    });
    await once(second, "listening");
    const { stdout } = await runCli(
      "open",
      file,
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--no-browser",
    );
    const url = new URL(stdout.trim());
    const key = new URLSearchParams(url.hash.slice(1)).get("k");
    const waiter = runCli(
      "wait",
      file,
      "--follow",
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--timeout",
      "1.6",
    );
    try {
      await new Promise((r) => setTimeout(r, 1350));
      assert.equal(second.listening, true);
      assert.equal(
        (
          await fetch(url.origin + "/state" + url.search, {
            headers: { "x-annotations-key": key, "x-annotations-passive": "1" },
          })
        ).status,
        200,
      );
      const waitOut = JSON.parse((await waiter).stdout);
      assert.deepEqual(waitOut, { timeout: true });
      const waiterGoneAt = Date.now();
      await new Promise((r) => setTimeout(r, 450));
      assert.equal(second.listening, true);
      await once(second, "close");
      const afterWaiter = Date.now() - waiterGoneAt;
      assert.ok(afterWaiter >= 850 && afterWaiter < 2200);
    } finally {
      waiter.child?.kill();
      await waiter.catch(() => {});
    }
  },
);

test(
  "reopening the same document on the same host and port reuses its link while isolating other documents",
  { timeout: 10000 },
  async (t) => {
    const { dir, testPort, runCli } = await isolatedEnv(t);
    const file = dir + "/report.md";
    const other = dir + "/other.md";
    fs.writeFileSync(file, "# Report\n\nFirst document.");
    fs.writeFileSync(other, "# Other\n\nSecond document.");

    const first = serve(testPort, "127.0.0.1", false, false, 450);
    t.after(() => {
      first.close();
      first.closeAllConnections?.();
    });
    await once(first, "listening");
    const firstOpen = await runCli(
      "open",
      file,
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--no-browser",
    );
    const otherOpen = await runCli(
      "open",
      other,
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--no-browser",
    );
    const oldUrl = new URL(firstOpen.stdout.trim());
    const otherUrl = new URL(otherOpen.stdout.trim());
    const oldKey = new URLSearchParams(oldUrl.hash.slice(1)).get("k");
    const otherKey = new URLSearchParams(otherUrl.hash.slice(1)).get("k");
    assert.ok(oldKey && otherKey && oldKey !== otherKey);
    assert.ok(!firstOpen.stderr.includes(oldKey));
    assert.equal(
      (
        await fetch(oldUrl.origin + "/state" + oldUrl.search, {
          headers: { "x-annotations-key": oldKey },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await fetch(otherUrl.origin + "/state" + otherUrl.search, {
          headers: { "x-annotations-key": oldKey },
        })
      ).status,
      403,
    );

    await once(first, "close");

    const second = serve(testPort, "127.0.0.1", false, false, 5000);
    t.after(() => {
      second.close();
      second.closeAllConnections?.();
    });
    await once(second, "listening");
    const reopened = await runCli(
      "open",
      file,
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--no-browser",
    );
    assert.equal(reopened.stdout.trim(), oldUrl.href);
    const stateRes = await fetch(oldUrl.origin + "/state" + oldUrl.search, {
      headers: { "x-annotations-key": oldKey },
    });
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    const askRes = await fetch(oldUrl.origin + "/change" + oldUrl.search, {
      method: "POST",
      headers: {
        origin: oldUrl.origin,
        "content-type": "application/json",
        "x-annotations-key": oldKey,
      },
      body: JSON.stringify({
        action: "ask",
        start: 0,
        end: 6,
        digest: state.documentHash,
        text: "Still works?",
      }),
    });
    assert.equal(askRes.status, 200);
    assert.equal(
      fs.readFileSync(file + ".annotations.json", "utf8").includes(oldKey),
      false,
    );
    const keyStore = dir + "/.local/share/annotations/reader-keys";
    const keyStat = fs.lstatSync(keyStore);
    assert.equal(keyStat.mode & 0o077, 0);
    assert.equal(fs.readFileSync(keyStore, "utf8").includes(file), false);

    // Unsafe non-tailnet, non-loopback addresses never persist keys to disk.
    const { documentKey } = await import("../../annotations/reader/keys.mjs");
    const unsafeAddr = readerAddress("192.0.2.10", testPort, true);
    const u1 = await documentKey(unsafeAddr, false, file);
    const u2 = await documentKey(unsafeAddr, false, file);
    assert.notEqual(u1, u2);
    assert.equal(fs.readFileSync(keyStore, "utf8").includes(u1), false);

    // World/group-readable key store is refused without leaking keys.
    fs.chmodSync(keyStore, 0o644);
    await assert.rejects(
      documentKey(readerAddress("127.0.0.1", testPort), false, file),
      (err) => /0600/.test(err.message) && !err.message.includes(oldKey),
    );
    fs.chmodSync(keyStore, 0o600);

    await runCli("close", "--host", "127.0.0.1", "--port", String(testPort));
    assert.equal(fs.existsSync(keyStore), false);
  },
);

test(
  "close revokes a saved document link permanently, both while running and after idle shutdown",
  { timeout: 10000 },
  async (t) => {
    const { dir, testPort, runCli } = await isolatedEnv(t);
    const file = dir + "/report.md";
    fs.writeFileSync(file, "# Report\n\nRevocation check.");
    const openDoc = async () => {
      const { stdout } = await runCli(
        "open",
        file,
        "--host",
        "127.0.0.1",
        "--port",
        String(testPort),
        "--no-browser",
      );
      const u = new URL(stdout.trim());
      return {
        url: u,
        key: new URLSearchParams(u.hash.slice(1)).get("k"),
      };
    };

    const s1 = serve(testPort, "127.0.0.1", false, false, 400);
    t.after(() => s1.close());
    await once(s1, "listening");
    const first = await openDoc();
    await once(s1, "close");

    // Reopen after idle shutdown: first key still works.
    const s2 = serve(testPort, "127.0.0.1", false, false, 5000);
    t.after(() => s2.close());
    await once(s2, "listening");
    const reopened = await openDoc();
    assert.equal(reopened.key, first.key);
    assert.equal(
      (
        await fetch(first.url.origin + "/state" + first.url.search, {
          headers: { "x-annotations-key": first.key },
        })
      ).status,
      200,
    );

    // Close while running: revokes first.key permanently.
    const closedRunning = once(s2, "close");
    await runCli("close", "--host", "127.0.0.1", "--port", String(testPort));
    await closedRunning;

    const s3 = serve(testPort, "127.0.0.1", false, false, 400);
    t.after(() => s3.close());
    await once(s3, "listening");
    const second = await openDoc();
    assert.notEqual(second.key, first.key);
    assert.equal(
      (
        await fetch(first.url.origin + "/state" + first.url.search, {
          headers: { "x-annotations-key": first.key },
        })
      ).status,
      403,
    );

    // Let s3 close for idle, then run close while stopped: revokes second.key permanently.
    await once(s3, "close");
    await runCli("close", "--host", "127.0.0.1", "--port", String(testPort));

    const s4 = serve(testPort, "127.0.0.1", false, false, 5000);
    t.after(() => s4.close());
    await once(s4, "listening");
    const third = await openDoc();
    assert.notEqual(third.key, second.key);
    assert.equal(
      (
        await fetch(second.url.origin + "/state" + second.url.search, {
          headers: { "x-annotations-key": second.key },
        })
      ).status,
      403,
    );
    await runCli("close", "--host", "127.0.0.1", "--port", String(testPort));
  },
);

test(
  "comments-only links stay comments-only on reopen and are refused by a full listener",
  { timeout: 10000 },
  async (t) => {
    const { dir, testPort, runCli } = await isolatedEnv(t);
    const file = dir + "/report.md";
    fs.writeFileSync(file, "# Shared\n\nGuest commentary only.");

    const s1 = serve(testPort, "127.0.0.1", false, true, 400);
    t.after(() => s1.close());
    await once(s1, "listening");
    const { stdout: out1 } = await runCli(
      "open",
      file,
      "--comments-only",
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--no-browser",
    );
    const guestUrl = new URL(out1.trim());
    const guestKey = new URLSearchParams(guestUrl.hash.slice(1)).get("k");
    await once(s1, "close");

    // Reopen in comments-only mode: guestKey still works and stays comments-only.
    const s2 = serve(testPort, "127.0.0.1", false, true, 450);
    t.after(() => s2.close());
    await once(s2, "listening");
    const { stdout: out2 } = await runCli(
      "open",
      file,
      "--comments-only",
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--no-browser",
    );
    assert.equal(out2.trim(), guestUrl.href);
    const stateRes = await fetch(guestUrl.origin + "/state" + guestUrl.search, {
      headers: { "x-annotations-key": guestKey },
    });
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.commentsOnly, true);
    assert.equal(
      (
        await fetch(guestUrl.origin + "/change" + guestUrl.search, {
          method: "POST",
          headers: {
            origin: guestUrl.origin,
            "content-type": "application/json",
            "x-annotations-key": guestKey,
          },
          body: JSON.stringify({ action: "export" }),
        })
      ).status,
      403,
    );
    await once(s2, "close");

    // Reopen the same file on the same host and port in full mode (without close):
    // guestKey must NOT authenticate on the full listener.
    const s3 = serve(testPort, "127.0.0.1", false, false, 5000);
    t.after(() => s3.close());
    await once(s3, "listening");
    const { stdout: out3 } = await runCli(
      "open",
      file,
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--no-browser",
    );
    const fullKey = new URLSearchParams(new URL(out3.trim()).hash.slice(1)).get(
      "k",
    );
    assert.notEqual(fullKey, guestKey);
    assert.equal(
      (
        await fetch(guestUrl.origin + "/state" + guestUrl.search, {
          headers: { "x-annotations-key": guestKey },
        })
      ).status,
      403,
    );
    await runCli("close", "--host", "127.0.0.1", "--port", String(testPort));
  },
);

test(
  "emptying the temporary socket folder mid-run preserves follow waiting, answering and close",
  { timeout: 22000 },
  async (t) => {
    const { dir, runtimeDir, testPort, runCli } = await isolatedEnv(t);
    const file = dir + "/report.md";
    fs.writeFileSync(file, "# Report\n\nTemporary folder resilience.");

    const server = serve(testPort, "127.0.0.1", false, false, 15000);
    t.after(() => {
      server.close();
      server.closeAllConnections?.();
    });
    await once(server, "listening");
    const { stdout: opened } = await runCli(
      "open",
      file,
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--no-browser",
    );
    const url = new URL(opened.trim());
    const key = new URLSearchParams(url.hash.slice(1)).get("k");

    const waiting = runCli(
      "wait",
      file,
      "--follow",
      "--host",
      "127.0.0.1",
      "--port",
      String(testPort),
      "--timeout",
      "16",
    );
    for (let i = 0; i < 60 && !fs.existsSync(file + ".annotations.json"); i++)
      await new Promise((r) => setTimeout(r, 50));

    // Empty/remove the temporary socket folder in the middle while Reader & wait run.
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(
      "/tmp/annotations-" +
        process.getuid() +
        "/" +
        testPort +
        "-127.0.0.1.sock",
      { force: true },
    );

    // Cross the 10-second follow heartbeat boundary so wait --follow probes again.
    await new Promise((r) => setTimeout(r, 10500));

    const state = await (
      await fetch(url.origin + "/state" + url.search, {
        headers: { "x-annotations-key": key },
      })
    ).json();
    const askRes = await fetch(url.origin + "/change" + url.search, {
      method: "POST",
      headers: {
        origin: url.origin,
        "content-type": "application/json",
        "x-annotations-key": key,
      },
      body: JSON.stringify({
        action: "ask",
        start: 0,
        end: 6,
        digest: state.documentHash,
        text: "Did wait survive?",
      }),
    });
    assert.equal(askRes.status, 200);

    const batch = JSON.parse((await waiting).stdout);
    assert.equal(batch.closed, undefined);
    assert.equal(batch.items?.[0]?.id, "Q1");

    const answersFile = dir + "/answers.json";
    fs.writeFileSync(
      answersFile,
      JSON.stringify([{ id: "Q1", revision: 1, text: "Still running." }]),
    );
    const answered = JSON.parse(
      (await runCli("answer", file, answersFile)).stdout,
    );
    assert.deepEqual(answered.answered, ["Q1"]);

    const closed = JSON.parse(
      (await runCli("close", "--host", "127.0.0.1", "--port", String(testPort)))
        .stdout,
    );
    assert.equal(closed.closed, 1);
  },
);
