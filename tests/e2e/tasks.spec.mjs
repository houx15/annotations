import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { read } from "../../annotations/lib/sidecar.mjs";

const port = 41000 + (process.pid % 10000);
const address = ["--host", "127.0.0.1", "--port", String(port)];
const cli = (args, input) => {
  const child = promisify(execFile)(
    process.execPath,
    ["annotations/bin/annotations.mjs", ...args, ...address],
    { env: { ...process.env, HOME: test.info().outputDir } },
  );
  child.child.stdin.end(input);
  return child.then(({ stdout }) => stdout.trim());
};
async function setup(page, commentsOnly = false) {
  const file = test.info().outputPath("Notes #1.md");
  fs.writeFileSync(
    file,
    "# Storm report\n\nThe lake rose by six inches this week.\n\nThe river rose by two inches.\n",
  );
  const link = await cli([
    "open",
    file,
    "--no-browser",
    ...(commentsOnly ? ["--comments-only"] : []),
  ]);
  await page.goto(link);
  await expect(page.locator("article h1")).toHaveText("Storm report");
  const task = async (args, input) =>
    JSON.parse(await cli(["task", file, ...args], input));
  return { file, task };
}
async function ask(page, quote, text) {
  await page.locator("article").evaluate((article, q) => {
    const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode,
        at = node.data.indexOf(q);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + q.length);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      node.parentElement.dispatchEvent(
        new MouseEvent("mouseup", { bubbles: true }),
      );
      return;
    }
    throw Error("Passage missing");
  }, quote);
  await page.locator("#pop").getByText("Ask", { exact: true }).click();
  await page.locator("#pop textarea").fill(text);
  await page.locator("#pop textarea").press("Enter");
  await expect(page.locator(".user-text").last()).toHaveText(text);
}
test.afterEach(async () => {
  await cli(["close"]);
});
test("Reader tasks stay in the thread, support child annotations and return after relocation", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { file, task } = await setup(page);
  await ask(page, "six inches", "Write a note.");
  const { requests } = await task(["list"]);
  const { token } = await task([
    "take",
    requests[0].requestId,
    "--plan",
    "I will compare both observations.",
  ]);
  await task(["step", token, "--step", "Checking measurements"]);
  await expect(page.locator(".task-status")).toContainText(
    "Checking measurements",
  );
  await task(
    [
      "finish",
      token,
      "--title",
      "Water levels",
      "--summary",
      "A four-inch difference.",
    ],
    "# Water levels\n\nA four-inch difference.\n",
  );
  const card = page.locator(".result-card");
  await expect(card).toContainText("A four-inch difference.");
  await card.click();
  await expect(page.locator("article h1")).toHaveText("Water levels");
  expect(page.url()).not.toContain("#k=");
  await ask(page, "four-inch", "How?");
  const child = path.join(path.dirname(file), "Notes #1-notes/Water levels.md");
  expect(read(child).items[0].thread[0].text).toBe("How?");
  fs.writeFileSync(
    file,
    "# Intro\n\nNew paragraph.\n\n" + fs.readFileSync(file, "utf8"),
  );
  await page.locator("#origin-link").click();
  await expect(page.locator("#Q1")).toBeVisible();
  await expect(card).toBeVisible();
  await card.click();
  await expect(page.locator("#origin-link")).toBeVisible();
  fs.writeFileSync(file, "An entirely different report.");
  await page.goBack();
  await expect(page.locator("#margin h3")).toHaveText(
    "Passage no longer found",
  );
  await expect(page.locator("#Q1 .quote")).toHaveText("six inches");
  fs.writeFileSync(child, "Replaced");
  await card.click();
  await expect(page.locator("#toast")).toContainText("Result unavailable");
  await expect(page.locator("article")).not.toContainText("Replaced");
});
test("Phone decisions wake the agent, retry fences off a failed attempt, and decline cancels", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { task, file } = await setup(page);
  await ask(page, "six inches", "Please check the paid data.");
  const { requests } = await task(["list"]);
  const { taskId } = await task([
    "take",
    requests[0].requestId,
    "--plan",
    "Buy the record",
    "--cost",
    "$1",
  ]);
  await expect(page.locator(".task")).toContainText("Buy the record · Cost $1");
  const waiting = cli(["wait", file, "--timeout", "5"]);
  await page.getByRole("button", { name: "Approve" }).click();
  expect(JSON.parse(await waiting).ready[0].taskId).toBe(taskId);
  const { token } = await task(["claim", taskId]);
  await task(["fail", token, "--summary", "No record"]);
  await expect(page.locator(".task-status")).toContainText("No record");
  await page.getByRole("button", { name: "Retry" }).click();
  await page.getByRole("button", { name: "Decline" }).click();
  await expect(page.locator(".task-status")).toHaveText("Cancelled");
  await expect(task(["claim", taskId])).rejects.toThrow(/changed/);
});
test("A comments-only listener accepts notes but cannot issue permissions, change mode or write the source", async ({
  page,
}) => {
  const { task, file } = await setup(page, true);
  await ask(page, "six inches", "Please make another report.");
  expect(read(file).items[0].thread[0].requestId).toBeUndefined();
  await expect(task(["list"])).rejects.toThrow(/Comments only/);
  await expect(cli(["open", file, "--no-browser"])).rejects.toThrow(
    /mode differs/,
  );
  await expect(page.locator("#export")).toBeHidden();
  const status = await page.evaluate(
    async () =>
      (
        await window.readerFetch("/change" + location.search, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "export" }),
        })
      ).status,
  );
  expect(status).toBe(403);
});
