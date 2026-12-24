import { test, expect } from "@playwright/test";
import http from "node:http";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { once } from "node:events";
import { readerPort } from "./port.mjs";
import { serve } from "../../annotations/reader/server.mjs";
import { readerAddress } from "../../annotations/reader/address.mjs";
import { register, closeReaders } from "../../annotations/reader/control.mjs";

let outerState;
test.beforeEach(() => {
  outerState = process.env.ANNOTATIONS_STATE_DIR;
  process.env.ANNOTATIONS_STATE_DIR = test.info().outputPath("state");
});
test.afterEach(() => {
  if (outerState === undefined) delete process.env.ANNOTATIONS_STATE_DIR;
  else process.env.ANNOTATIONS_STATE_DIR = outerState;
});

test("private links recover in the same tab, isolate other ports and expire on restart", async ({
  page,
  context,
}) => {
  const port = 40000 + (process.pid % 9000);
  const address = readerAddress("127.0.0.1", port);
  const dir = fs.realpathSync(fs.mkdtempSync(os.tmpdir() + "/reader-private-"));
  const file = dir + "/report.md";
  fs.copyFileSync("tests/fixtures/fig.svg", dir + "/fig.svg");
  fs.writeFileSync(
    file,
    "# Private report\n\n![Figure](fig.svg)\n\nThe first visit.",
  );
  let key,
    leaked = false,
    authenticated = 0;
  const echo = http.createServer((req, res) => {
    if (
      req.headers.cookie ||
      req.headers["x-annotations-key"] ||
      JSON.stringify(req.headers).includes(key) ||
      req.url.includes(key)
    )
      leaked = true;
    res.end("other service");
  });
  const start = async () => {
    const server = serve(port, address.host);
    await once(server, "listening");
    key = await register(address, file);
    server.on("request", (req) => {
      if (req.url.includes(key) || req.headers.referer || req.headers.cookie)
        leaked = true;
      if (req.headers["x-annotations-key"] === key) authenticated++;
    });
  };
  const stop = () => closeReaders(address.host, port);
  echo.listen(0, address.host);
  await once(echo, "listening");
  try {
    await start();
    const entry = address.origin + "/unlock?file=" + encodeURIComponent(file);
    await page.goto(entry + "#k=invalid");
    await expect(page.locator("#ended")).toContainText("Invalid link");
    // Set the fragment at runtime so failure logs never contain a private URL.
    const open = async () =>
      page.evaluate((k) => {
        location.hash = "k=" + k;
      }, key);
    await open();
    await expect(page.locator("article h1")).toHaveText("Private report");
    await expect(page.locator("article img")).toHaveJSProperty(
      "naturalWidth",
      220,
    );
    expect(new URL(page.url()).hash === "").toBe(true);
    expect(authenticated).toBeGreaterThanOrEqual(3);
    expect((await context.cookies()).length).toBe(0);
    await page.reload();
    await expect(page.locator("article h1")).toBeVisible();
    await page
      .locator("article p")
      .last()
      .evaluate((p) => {
        const range = document.createRange();
        range.selectNodeContents(p.firstChild);
        getSelection().addRange(range);
        p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });
    await page.locator("#pop").getByText("Ask").click();
    await page.locator("#pop textarea").fill("Why?");
    await page.locator("#pop textarea").press("Enter");
    await expect(page.locator("#Q1")).toBeVisible();
    execFileSync(process.execPath, ["scripts/fake-agent.mjs", file]);
    await expect(page.locator("#Q1 strong")).toBeVisible({ timeout: 1500 });
    expect(
      fs.readFileSync(file + ".annotations.json", "utf8").includes(key),
    ).toBe(false);
    const other = await context.newPage();
    await other.goto("http://127.0.0.1:" + echo.address().port);
    expect(await other.evaluate(() => sessionStorage.length)).toBe(0);
    expect(leaked).toBe(false);
    await other.close();
    await stop();
    await start();
    await page.reload();
    await expect(page.locator("#ended")).toContainText("Session ended");
    await expect(page.locator("#ended")).toContainText("Ask your agent");
    await open();
    await expect(page.locator("article h1")).toBeVisible();
    expect(leaked).toBe(false);
  } finally {
    await stop();
    echo.close();
    echo.closeAllConnections?.();
    fs.rmSync(dir, { force: true, recursive: true });
  }
});

test("Reading and drafting extend idle life, a disconnected Reader preserves the draft", async ({
  page,
}) => {
  const port = await readerPort();
  const address = readerAddress("127.0.0.1", port);
  const file = test.info().outputPath("review.md");
  fs.writeFileSync(
    file,
    "# Weekend report\n\nSaturday visits rose by 25%.\n\n" +
      "A busy weekend.\n\n".repeat(150),
  );
  const start = async () => {
    const server = serve(port, address.host, false, false, 2400);
    await once(server, "listening");
    const key = await register(address, file);
    await page.goto(
      address.origin + "/unlock?file=" + encodeURIComponent(file),
    );
    await page.evaluate((k) => {
      location.hash = "k=" + k;
    }, key);
    await expect(page.locator("article h1")).toBeVisible();
    return server;
  };
  const select = async () => {
    await page
      .locator("article p")
      .first()
      .evaluate((p) => {
        const r = new Range();
        r.setStart(p.firstChild, 0);
        r.setEnd(p.firstChild, 15);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(r);
        p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });
    await page.locator("#pop button").first().click();
  };
  const draft = page.locator("#pop textarea");
  const text = "What changed on the weekend?";
  const activity = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/activity") activity.push(r);
  });
  try {
    const server = await start();
    for (let i = 0; i < 5; i++) {
      await page.mouse.wheel(0, 120);
      await page.waitForTimeout(600);
    }
    expect(server.listening).toBe(true);
    await page.evaluate(() => scrollTo(0, 0));
    await select();
    await draft.pressSequentially(text, { delay: 120 });
    expect(server.listening).toBe(true);
    expect(activity.length).toBeGreaterThan(2);
    expect(activity.length).toBeLessThan(20);
    await expect.poll(() => server.listening).toBe(false);
    await expect(page.locator("#connection")).toContainText("Session ended");
    await expect(page.locator("article h1")).toHaveText("Weekend report");
    await expect(draft).toHaveValue(text);
    await start();
    await select();
    await expect(draft).toHaveValue(text);
  } finally {
    await closeReaders(address.host, port);
  }
});

test("Reopening after idle expiry keeps the earlier link working, preserves comments-only, and close revokes it", async ({
  context,
}) => {
  const fullPort = await readerPort();
  const guestPort = await readerPort();
  const fullAddr = readerAddress("127.0.0.1", fullPort);
  const guestAddr = readerAddress("127.0.0.1", guestPort);
  const home = test.info().outputPath("home");
  const runtime = fs.mkdtempSync("/tmp/ann-e2e-");
  fs.chmodSync(runtime, 0o700);
  fs.mkdirSync(home, { recursive: true });
  const file = test.info().outputPath("persistent.md");
  fs.writeFileSync(file, "# Persistent link\n\nMorning review over Tailscale.");

  const prevState = process.env.ANNOTATIONS_STATE_DIR;
  const prevRuntime = process.env.ANNOTATIONS_RUNTIME_DIR;
  process.env.ANNOTATIONS_STATE_DIR = home + "/state";
  process.env.ANNOTATIONS_RUNTIME_DIR = runtime;

  const openPage = async (origin, key) => {
    const tab = await context.newPage();
    await tab.goto(origin + "/unlock?file=" + encodeURIComponent(file));
    await tab.evaluate((k) => {
      location.hash = "k=" + k;
    }, key);
    return tab;
  };

  try {
    // 1. Open full and comments-only links, let both expire from idle.
    const s1 = serve(fullPort, fullAddr.host, false, false, 450);
    await once(s1, "listening");
    const firstKey = await register(fullAddr, file, false);

    const g1 = serve(guestPort, guestAddr.host, false, true, 450);
    await once(g1, "listening");
    const guestKey = await register(guestAddr, file, true);

    await Promise.all([once(s1, "close"), once(g1, "close")]);

    // 2. Reopen both: old links still work in fresh tabs, comments-only stays comments-only.
    const s2 = serve(fullPort, fullAddr.host);
    await once(s2, "listening");
    expect(await register(fullAddr, file, false)).toBe(firstKey);

    const tab1 = await openPage(fullAddr.origin, firstKey);
    await expect(tab1.locator("article h1")).toHaveText("Persistent link");
    await expect(tab1.locator("#export")).toBeVisible();
    await tab1.close();

    const g2 = serve(guestPort, guestAddr.host, false, true, 450);
    await once(g2, "listening");
    expect(await register(guestAddr, file, true)).toBe(guestKey);

    const guestTab = await openPage(guestAddr.origin, guestKey);
    await expect(guestTab.locator("article h1")).toHaveText("Persistent link");
    await expect(guestTab.locator("#export")).toBeHidden();
    await guestTab.close();
    await once(g2, "close");

    // 3. Reopen guestPort in full mode: guestKey is refused.
    const g3 = serve(guestPort, guestAddr.host, false, false);
    await once(g3, "listening");
    await register(guestAddr, file, false);
    const upgradedAttempt = await openPage(guestAddr.origin, guestKey);
    await expect(upgradedAttempt.locator("#ended")).toContainText(
      "Invalid link",
    );
    await upgradedAttempt.close();

    // 4. Explicit close revokes firstKey for good.
    await closeReaders(fullAddr.host, fullPort);
    const s3 = serve(fullPort, fullAddr.host);
    await once(s3, "listening");
    const rotatedKey = await register(fullAddr, file, false);
    expect(rotatedKey).not.toBe(firstKey);

    const revokedTab = await openPage(fullAddr.origin, firstKey);
    await expect(revokedTab.locator("#ended")).toContainText("Invalid link");
    await revokedTab.close();
  } finally {
    await closeReaders(fullAddr.host, fullPort);
    await closeReaders(guestAddr.host, guestPort);
    if (prevState === undefined) delete process.env.ANNOTATIONS_STATE_DIR;
    else process.env.ANNOTATIONS_STATE_DIR = prevState;
    if (prevRuntime === undefined) delete process.env.ANNOTATIONS_RUNTIME_DIR;
    else process.env.ANNOTATIONS_RUNTIME_DIR = prevRuntime;
    fs.rmSync(runtime, { recursive: true, force: true });
    for (const p of [fullPort, guestPort])
      fs.rmSync(
        "/tmp/annotations-" + process.getuid() + "/" + p + "-127.0.0.1.sock",
        { force: true },
      );
  }
});

test("Back and Forward in the same tab work across two opened document links and a folder link", async ({
  page,
}) => {
  const port = await readerPort();
  const address = readerAddress("127.0.0.1", port);
  const home = test.info().outputPath("back-home");
  const runtime = fs.mkdtempSync("/tmp/ann-back-");
  fs.chmodSync(runtime, 0o700);
  const docs = test.info().outputPath("docs");
  fs.mkdirSync(docs, { recursive: true });
  const fileA = docs + "/first.md";
  const fileB = docs + "/second.md";
  fs.writeFileSync(fileA, "# First document\n\nAlpha passage.");
  fs.writeFileSync(fileB, "# Second document\n\nBeta passage.");

  const prevState = process.env.ANNOTATIONS_STATE_DIR;
  const prevRuntime = process.env.ANNOTATIONS_RUNTIME_DIR;
  process.env.ANNOTATIONS_STATE_DIR = home + "/state";
  process.env.ANNOTATIONS_RUNTIME_DIR = runtime;

  const server = serve(port, address.host);
  await once(server, "listening");
  try {
    const keyA = await register(address, fileA);
    const keyB = await register(address, fileB);
    const keyDir = await register(address, docs);

    await page.goto(
      address.origin +
        "/unlock?file=" +
        encodeURIComponent(fileA) +
        "#k=" +
        keyA,
    );
    await expect(page.locator("article h1")).toHaveText("First document");

    await page.goto(
      address.origin +
        "/unlock?file=" +
        encodeURIComponent(fileB) +
        "#k=" +
        keyB,
    );
    await expect(page.locator("article h1")).toHaveText("Second document");

    await page.goBack();
    await expect(page.locator("article h1")).toHaveText("First document");
    await expect(page.locator("#connection")).toBeHidden();

    await page.goForward();
    await expect(page.locator("article h1")).toHaveText("Second document");
    await expect(page.locator("#connection")).toBeHidden();

    await page.goto(
      address.origin +
        "/unlock?file=" +
        encodeURIComponent(docs) +
        "#k=" +
        keyDir,
    );
    await expect(page.locator("article h2")).toHaveText("Documents");
    await page.getByText("first.md", { exact: true }).click();
    await expect(page.locator("article h1")).toHaveText("First document");
    await page.goBack();
    await expect(page.locator("article h2")).toHaveText("Documents");
  } finally {
    await closeReaders(address.host, port);
    if (prevState === undefined) delete process.env.ANNOTATIONS_STATE_DIR;
    else process.env.ANNOTATIONS_STATE_DIR = prevState;
    if (prevRuntime === undefined) delete process.env.ANNOTATIONS_RUNTIME_DIR;
    else process.env.ANNOTATIONS_RUNTIME_DIR = prevRuntime;
    fs.rmSync(runtime, { recursive: true, force: true });
  }
});
