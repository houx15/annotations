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
