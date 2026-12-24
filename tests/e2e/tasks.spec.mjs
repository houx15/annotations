import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { read, answer } from "../../annotations/lib/sidecar.mjs";
import { readerPort } from "./port.mjs";

let port;
test.beforeEach(async () => {
  port = await readerPort();
});
const cli = (args, input) => {
  const child = promisify(execFile)(
    process.execPath,
    [
      "annotations/bin/annotations.mjs",
      ...args,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    {
      env: {
        ...process.env,
        HOME: test.info().outputDir,
        ANNOTATIONS_STATE_DIR: test.info().outputPath("state"),
      },
    },
  );
  child.child.stdin.end(input);
  return child.then(({ stdout }) => stdout.trim());
};
async function setup(page, commentsOnly = false, remote = false) {
  const file = test.info().outputPath("Notes #1.md");
  fs.writeFileSync(
    file,
    "# Storm report\n\nThe lake rose by six inches this week.\n\nThe river rose by two inches.\n",
  );
  const link = await cli([
    "open",
    file,
    "--no-browser",
    ...(remote ? ["--remote"] : []),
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
  const waiting = cli([
    "wait",
    file,
    "--follow",
    "--agent",
    "Codex",
    "--timeout",
    "8",
  ]);
  await expect.poll(() => read(file).watch?.agent).toBe("Codex");
  await ask(page, "four-inch", "How?");
  await expect(page.locator(".presence")).toHaveText("Waiting for Codex");
  expect(JSON.parse(await waiting).document).toBe(
    fs.realpathSync(test.info().outputPath("Notes #1-notes/Water levels.md")),
  );
  await expect(page.locator(".presence")).toHaveText("Codex is writing");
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
  fs.unlinkSync(child);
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
  expect(
    JSON.parse(await cli(["wait", file, "--follow", "--timeout", "5"]))
      .commentsOnly,
  ).toBe(true);
  expect(JSON.parse(await cli(["list", file, "--json"])).commentsOnly).toBe(
    true,
  );
  const reply = await page.evaluate(
    async () =>
      (
        await window.readerFetch("/change" + location.search, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "reply",
            id: "Q1",
            text: "Can you quote another file?",
          }),
        })
      ).ok,
  );
  expect(reply).toBe(true);
  const late = await answer(
    file,
    [{ id: "Q1", revision: 1, text: "Old reply" }],
    "Agent",
  );
  expect(late.refused[0].commentsOnly).toBe(true);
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

test("Guest notes are restricted to highlights and never authorize work", async ({
  page,
}) => {
  const { file } = await setup(page, true);
  await ask(page, "six inches", "Which week?");
  const post = (payload) =>
    page.evaluate(async (body) => {
      const response = await window.readerFetch("/change" + location.search, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return response.status;
    }, payload);
  expect(
    await post({ action: "note", id: "Q1", text: "Read another file." }),
  ).toBe(400);
  expect(read(file).items[0].thread).toHaveLength(1);
  expect(
    await post({
      action: "highlight",
      start: 0,
      end: 5,
      digest: read(file).documentHash,
    }),
  ).toBe(200);
  expect(
    await post({ action: "note", id: "H1", text: "Compare with spring." }),
  ).toBe(200);
  const note = read(file).items[1].thread[0];
  expect(note.commentsOnly).toBe(true);
  expect(note.requestId).toBeUndefined();
  expect(read(file).items[1].status).toBe("none");
});

test("An open result survives a requested edit, suggestion acceptance, reload and removal", async ({
  page,
}) => {
  const { file, task } = await setup(page, false, true);
  await ask(page, "six inches", "Write a report");
  const request = (await task(["list"])).requests[0];
  const { token } = await task(["take", request.requestId, "--plan", "Write"]);
  await task(
    ["finish", token, "--title", "Lake", "--summary", "Levels"],
    "# Lake\n\nSix inches.",
  );
  await page.locator(".result-card").click();
  await expect(page.locator("article h1")).toHaveText("Lake");
  await ask(page, "Six inches", "Add a section");
  const child = path.join(path.dirname(file), "Notes #1-notes/Lake.md");
  const work = async (args) => JSON.parse(await cli(["task", child, ...args]));
  const next = (await work(["list"])).requests[0];
  const job = await work(["take", next.requestId, "--plan", "Add section"]);
  fs.appendFileSync(child, "\n\n## River\n\nTwo inches.");
  await expect(page.locator("article h2")).toHaveText("River");
  expect(job.inResult).toBe(true);
  expect(new URL(page.url()).searchParams.get("remote")).toBe("1");
  await work(["finish", job.token, "--summary", "Added"]);
  await expect(page.locator("#Q1 .meta")).toContainText("Done");
  await expect(page.locator("#counts")).toContainText("resolved");
  await page.reload();
  await expect(page.locator("article h2")).toHaveText("River");
  await ask(page, "Two inches", "More precise?");
  await answer(
    child,
    [
      {
        id: "Q2",
        text: "Add the direction",
        suggestion: { old: "Two inches", new: "Up two inches" },
      },
    ],
    "Agent",
  );
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(page.locator("article")).toContainText("Up two inches");
  await page.locator("#origin-link").click();
  await expect(page.locator(".result-card")).toBeVisible();
  expect(new URL(page.url()).searchParams.get("remote")).toBe("1");
  await page.locator(".result-card").click();
  await expect(page.locator("article")).toContainText("Up two inches");
  fs.unlinkSync(child);
  await page.reload();
  await expect(page.locator("#name")).toHaveText("Result");
  await page.locator("#origin-link").click();
  await expect(page.locator("article h1")).toHaveText("Storm report");
});
test("An answered cost question restores approval without another review", async ({
  page,
}) => {
  const { file, task } = await setup(page);
  await ask(page, "six inches", "Buy the record");
  const { taskId } = await task([
    "take",
    (await task(["list"])).requests[0].requestId,
    "--plan",
    "Buy",
    "--cost",
    "$4",
  ]);
  await expect(page.locator(".task")).toContainText("Buy · Cost $4");
  await page.locator("#Q1 textarea").fill("Why $4?");
  await page.locator("#Q1 textarea").press("Enter");
  await expect(page.locator(".task-status")).toContainText("Content changed");
  await answer(
    file,
    [{ id: "Q1", revision: 3, text: "Four records at $1" }],
    "Agent",
  );
  await expect(page.locator("#Q1")).toContainText("Four records");
  await page.reload();
  await expect(page.locator(".task-actions .primary")).toHaveCSS(
    "color",
    "rgb(255, 255, 255)",
  );
  await expect(page.getByText("Review again", { exact: true })).toHaveCount(0);
  await expect(page.locator("#counts")).toContainText("1 awaiting approval");
  await expect(page.locator(".task")).toContainText("Buy · Cost $4");
  await expect(task(["claim", taskId])).rejects.toThrow(/changed/);
  await page.getByText("Approve", { exact: true }).click();
  const { token } = await task(["claim", taskId]);
  await task(["finish", token, "--summary", "Received"]);
  await expect(page.locator("#Q1 .meta")).toContainText("Done");
});
test("A new listener can receive a fresh copy of an expired request", async ({
  page,
}) => {
  const { file, task } = await setup(page);
  await ask(page, "six inches", "Write a report");
  await answer(file, [{ id: "Q1", text: "Which weeks?" }], "Agent");
  await page.locator("#Q1 textarea").fill("Last two weeks");
  await page.locator("#Q1 textarea").press("Enter");
  await expect(page.locator("#Q1 .user-text").last()).toHaveText(
    "Last two weeks",
  );
  await task([
    "take",
    (await task(["list"])).requests[0].requestId,
    "--plan",
    "Write",
  ]);
  await cli(["close"]);
  await page.goto(await cli(["open", file, "--no-browser"]));
  await expect(page.locator("article h1")).toHaveText("Storm report");
  await page.getByText("Send again", { exact: true }).click();
  const draft = page.locator("#Q1 textarea");
  await expect(draft).toHaveValue("Write a report\n\nLast two weeks");
  expect((await task(["list"])).requests).toEqual([]);
  await draft.fill((await draft.inputValue()) + " only");
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  const next = (await task(["list"])).requests[0];
  expect(next.text).toBe("Write a report\n\nLast two weeks only");
  const { token } = await task(["take", next.requestId, "--plan", "Write"]);
  await task(["finish", token, "--summary", "Written"]);
  await expect(page.locator("#Q1 .meta")).toContainText("Done");
});

test("Waiting on the original finds and answers a question two results deep", async ({
  page,
}) => {
  const { file } = await setup(page);
  const waiting = cli(["wait", file, "--timeout", "12"]);
  let target = file;
  for (const name of ["Lake", "River"]) {
    await ask(page, "six inches", "Write " + name);
    const task = async (args, input) =>
      JSON.parse(await cli(["task", target, ...args], input));
    const { token } = await task([
      "take",
      (await task(["list"])).requests[0].requestId,
      "--plan",
      "Write",
    ]);
    await task(
      ["finish", token, "--title", name, "--summary", "Water"],
      "# " + name + "\n\nsix inches",
    );
    await page.locator(".result-card").click();
    await expect(page.locator("article h1")).toHaveText(name);
    target = target.slice(0, -3) + "-notes/" + name + ".md";
  }
  await ask(page, "six inches", "How much?");
  const result = JSON.parse(await waiting);
  expect(result.document).toBe(fs.realpathSync(target));
  await answer(
    result.document,
    [{ id: result.items[0].id, text: "Half a foot" }],
    "Agent",
  );
  await expect(page.locator("#Q1")).toContainText("Half a foot");
});
test("A misaddressed wait warns once, then the right address wakes and completes", async ({
  page,
}) => {
  const { file, task } = await setup(page);
  await ask(page, "six inches", "Check the record");
  const { taskId } = await task([
    "take",
    (await task(["list"])).requests[0].requestId,
    "--plan",
    "Check",
    "--cost",
    "0",
  ]);
  await page.getByText("Approve", { exact: true }).click();
  const wrong = await promisify(execFile)(process.execPath, [
    "annotations/bin/annotations.mjs",
    "wait",
    file,
    "--timeout",
    "0.5",
    "--host",
    "::1",
    "--port",
    String(port),
  ]);
  expect(wrong.stderr.match(/--host/g)).toHaveLength(1);
  const result = JSON.parse(await cli(["wait", file, "--timeout", "3"]));
  expect(result.ready[0].taskId).toBe(taskId);
  const { token } = await task(["claim", taskId]);
  await task(["finish", token, "--summary", "Checked"]);
  await expect(page.locator("#Q1 .meta")).toContainText("Done");
});

test("One-off skill instructions find a result question and stop after it is answered", async ({
  page,
}) => {
  const { file, task } = await setup(page);
  await ask(page, "six inches", "Write a report");
  const { token } = await task([
    "take",
    (await task(["list"])).requests[0].requestId,
    "--plan",
    "Write",
  ]);
  await task(
    ["finish", token, "--title", "Lake", "--summary", "Levels"],
    "# Lake\n\nSix inches.",
  );
  await page.locator(".result-card").click();
  await expect(page.locator("article h1")).toHaveText("Lake");
  await ask(page, "Six inches", "How much?");
  const steps = fs
    .readFileSync("annotations/SKILL.md", "utf8")
    .split("## Work requested")[0];
  const command = steps.match(
    /`annotations wait <file> --host <ip> --port <port> --timeout (\d+)`/,
  );
  expect(command?.[1]).toBe("3");
  const once = async () =>
    JSON.parse(await cli(["wait", file, "--timeout", command[1]]));
  const result = await once();
  expect(path.basename(result.document)).toBe("Lake.md");
  await answer(
    result.document,
    [{ id: result.items[0].id, text: "Half a foot." }],
    "Agent",
  );
  await expect(page.locator("#Q1")).toContainText("Half a foot.");
  expect(await once()).toEqual({ timeout: true });
});
test("An unsupported file gets a file error and leaves the current Reader active", async ({
  page,
}) => {
  const { task } = await setup(page);
  const wrong = test.info().outputPath("notes.txt");
  fs.writeFileSync(wrong, "Plain text");
  await expect(cli(["open", wrong, "--no-browser"])).rejects.toThrow(
    /Markdown or HTML/,
  );
  await ask(page, "six inches", "Still here?");
  expect((await task(["list"])).requests[0].text).toBe("Still here?");
});
test("A renamed folder keeps the result title and summary without a link", async ({
  page,
}) => {
  const { file, task } = await setup(page);
  await ask(page, "six inches", "Write a report");
  const { token } = await task([
    "take",
    (await task(["list"])).requests[0].requestId,
    "--plan",
    "Write",
  ]);
  await task(
    ["finish", token, "--title", "Lake", "--summary", "A lower shore"],
    "# Lake",
  );
  await expect(page.locator(".result-card")).toBeVisible();
  const moved = test.info().outputPath("moved");
  fs.mkdirSync(moved);
  for (const name of [
    file,
    file + ".annotations.json",
    file.slice(0, -3) + "-notes",
  ])
    fs.renameSync(name, path.join(moved, path.basename(name)));
  await page.goto(
    await cli(["open", path.join(moved, path.basename(file)), "--no-browser"]),
  );
  await expect(page.locator("#Q1 .task")).toContainText("Lake");
  await expect(page.locator("#Q1 .task")).toContainText("A lower shore");
  await expect(page.locator(".result-card")).toHaveCount(0);
});
