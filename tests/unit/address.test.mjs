import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import {
  readerAddress,
  allowedRequest,
} from "../../annotations/reader/address.mjs";
import { serve } from "../../annotations/reader/server.mjs";

test("only loopback and Tailscale ranges are trusted by default", () => {
  for (const ip of ["127.0.0.1", "127.255.255.255", "::1"])
    assert.equal(readerAddress(ip, 4871).local, true);
  for (const ip of [
    "100.64.0.0",
    "100.127.255.255",
    "fd7a:115c:a1e0::",
    "fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff",
  ])
    assert.equal(readerAddress(ip, 4871).local, false);
  for (const ip of [
    "100.63.255.255",
    "100.128.0.0",
    "fd7a:115c:a1e1::1",
    "192.0.2.2",
    "203.0.113.4",
  ]) {
    assert.throws(() => readerAddress(ip, 4871), /loopback/);
    assert.equal(readerAddress(ip, 4871, true).local, false);
  }
  for (const ip of [
    "0.0.0.0",
    "::",
    "::ffff:127.0.0.1",
    "127.1",
    "localhost",
    "192.0.2.256",
    "fe80::1%en0",
    "",
  ])
    assert.throws(() => readerAddress(ip, 4871, true), /--host/);
});

test("Host and Origin match only the selected listener", () => {
  for (const [ip, host] of [
    ["100.64.1.2", "100.64.1.2:4871"],
    ["FD7A:115C:A1E0:0:0:0:0:1", "[fd7a:115c:a1e0::1]:4871"],
  ]) {
    const address = readerAddress(ip, 4871);
    const origin = "http://" + host;
    assert.ok(allowedRequest(address, { host, origin }));
    assert.ok(allowedRequest(address, { host }));
    for (const other of [
      "127.0.0.1:4871",
      "100.64.1.3:4871",
      "example.org:4871",
    ]) {
      assert.ok(!allowedRequest(address, { host: other, origin }));
      assert.ok(
        !allowedRequest(address, { host, origin: "http://" + other }, true),
      );
    }
    assert.ok(!allowedRequest(address, { host, origin: "null" }));
    assert.ok(allowedRequest(address, { host, origin: "null" }, true));
  }
});

test("CLI stays on loopback with --remote and honors --host over ANNOTATIONS_HOST", async (t) => {
  const port = 40000 + (process.pid % 10000);
  const stateDir = fs.mkdtempSync(os.tmpdir() + "/ann-addr-");
  const prevState = process.env.ANNOTATIONS_STATE_DIR;
  process.env.ANNOTATIONS_STATE_DIR = stateDir;
  const server = serve(port);
  t.after(() => {
    server.close();
    if (prevState === undefined) delete process.env.ANNOTATIONS_STATE_DIR;
    else process.env.ANNOTATIONS_STATE_DIR = prevState;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  await once(server, "listening");
  assert.equal(server.address().address, "127.0.0.1");
  const run = (host, ...args) =>
    promisify(execFile)(
      process.execPath,
      [
        "annotations/bin/annotations.mjs",
        "open",
        "tests/fixtures/en-report.md",
        "--no-browser",
        "--port",
        port,
        ...args,
      ],
      {
        env: {
          ...process.env,
          ANNOTATIONS_HOST: host,
          ANNOTATIONS_STATE_DIR: stateDir,
        },
      },
    );
  const { stdout, stderr } = await run(undefined, "--remote");
  assert.match(stderr, /Private link/);
  assert.equal(new URL(stdout).pathname, "/unlock");
  assert.ok(new URL(stdout).hash.startsWith("#k="));
  assert.equal(new URL(stdout).origin, "http://127.0.0.1:" + port);
  assert.equal(new URL(stdout).searchParams.get("remote"), "1");
  await assert.rejects(run("192.0.2.1"), /loopback/);
  await run("192.0.2.1", "--host", "127.0.0.1");
});
