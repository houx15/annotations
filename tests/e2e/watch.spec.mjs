import { test, expect } from "@playwright/test";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  answer,
  change,
  read,
  transaction,
} from "../../annotations/lib/sidecar.mjs";
import { readerPort } from "./port.mjs";

let port;
test.beforeEach(async () => {
  port = await readerPort();
});
const cli = (...args) =>
  promisify(execFile)(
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
test.afterEach(async () => {
  await cli("close");
});

async function setup(page, zh = false, commentsOnly = false) {
  const file = test
    .info()
    .outputPath(zh ? "周末开放试点.md" : "Weekend library pilot.md");
  const passages = zh
    ? [
        ["周六到访量增长了 25%", "增长率是怎么算的？"],
        ["下午两点至四点", "三家分馆的高峰时段一致吗？"],
        ["增设一个咨询台", "现有志愿者能轮流值班吗？"],
      ]
    : [
        ["Saturday visits rose by 25%", "How did we get 25%?"],
        ["between 2 and 4 pm", "Did the three branches peak at the same time?"],
        [
          "a second help desk",
          "Could the current volunteers cover both desks?",
        ],
      ];
  fs.writeFileSync(
    file,
    zh
      ? `# 周末开放试点

三家分馆连续六周延长周末开放时间。试点期间，周六到访量增长了 25%，周日到访量基本持平。

## 到访记录

| 时段 | 周六 | 周日 |
| --- | ---: | ---: |
| 试点前 | 720 | 510 |
| 试点期间 | 900 | 518 |

各分馆在入口记录到访人次，工作人员另计。下午两点至四点最繁忙，青少年阅览区经常满座。

## 下月排班

建议先在周六增设一个咨询台。六名志愿者每周共能提供 42 小时服务，其中两名还要负责儿童阅读活动。`
      : `# Weekend library pilot

Three branches extended their weekend hours for six weeks. Saturday visits rose by 25% while Sunday attendance stayed nearly flat.

## Visitor counts

| Period | Saturday | Sunday |
| --- | ---: | ---: |
| Before the pilot | 720 | 510 |
| During the pilot | 900 | 518 |

Each branch counted visitors at the door and logged staff separately. Traffic peaked between 2 and 4 pm, when the reading room often filled up.

## Next month’s rota

We suggest adding a second help desk on Saturdays. Six volunteers can cover 42 hours a week, but two also run the children’s reading group.`,
  );
  const { stdout } = await cli(
    "open",
    file,
    "--no-browser",
    ...(commentsOnly ? ["--comments-only"] : []),
  );
  await page.addInitScript(
    (language) => {
      localStorage.language = language;
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            window.copied = text;
          },
        },
      });
    },
    zh ? "zh" : "en",
  );
  await page.goto(stdout.trim());
  await expect(page.locator("article h1")).toBeVisible();
  const mark = (action, index = 0) =>
    transaction(file, (d, s, doc) => {
      const [quote, text] = passages[index];
      const start = doc().plain.indexOf(quote);
      change(d, doc, {
        action,
        digest: d.documentHash,
        start,
        end: start + quote.length,
        text,
        color: "sage",
      });
    });
  return { file, mark };
}

// Age the displayed mark, then let the one-second status tick run. Advancing
// every timer by five minutes would simulate a silent network outage too,
// even though the real Reader continues to send stream keepalives.
async function ageMark(page, ms) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(new Date(now + ms));
  await page.clock.fastForward(1100);
}

for (const zh of [false, true])
  for (const width of [390, 1440]) {
    test(`Live answers ${zh ? "zh" : "en"} at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1100 });
      await page.clock.install();
      const { file, mark } = await setup(page, zh);
      const status = page.locator("#Q2 .presence"),
        queue = page.locator("#Q3 .presence");
      const copy = queue.locator("button");
      const shot = async (state, id = "Q2") => {
        if (width === 390)
          await page.locator("#" + id).evaluate((card) => {
            card.parentElement.scrollTop = card.offsetTop - 12;
          });
        await expect(page.locator("#" + id + " .presence")).toBeInViewport({
          ratio: 1,
        });
        await page.screenshot({
          path: `test-results/screens/watch-${zh ? "zh" : "en"}-${width}-${state}.png`,
          style: "#path {visibility:hidden}",
        });
      };
      await expect(page.locator("header .presence, #watch")).toHaveCount(0);
      await mark("ask");
      await answer(
        file,
        [
          {
            id: "Q1",
            text: zh
              ? "到访量从 720 增至 900，增加了 180。180 ÷ 720 = 25%。"
              : "Visits rose from 720 to 900. The increase was 180, and 180 ÷ 720 = 25%.",
          },
        ],
        "Claude Code",
      );
      await mark("ask", 1);
      await mark("ask", 2);
      if (width === 390) await page.locator("#notes").click();
      await expect(page.locator("#Q1 .answer-body")).toBeVisible();
      await expect(page.locator("#Q1 .presence")).toHaveCount(0);
      await expect(status).toBeHidden();
      await expect(page.locator(".copy-agent")).toHaveCount(1);
      await expect(queue).toContainText(
        zh ? "已保存，还没有 AI 在回答" : "Saved · No AI answering yet",
      );
      await expect(copy).toHaveText(zh ? "叫 AI 来回答" : "Ask AI to answer");
      await shot("saved", "Q3");
      await copy.click();
      await expect(queue).toHaveText(
        zh
          ? "已复制，粘贴给 Claude Code 或 Codex"
          : "Copied. Paste into Claude Code or Codex",
      );
      await expect(page.locator(".copy-agent")).toHaveCount(0);
      await shot("copied", "Q3");
      const prompt = await page.evaluate(() => window.copied);
      expect(prompt).toContain(fs.realpathSync(file));
      expect(prompt).toContain(`--follow --host 127.0.0.1 --port ${port}`);
      expect(prompt).toContain(
        zh ? "继续边批边答" : "keep answering as I annotate",
      );
      expect(prompt).not.toContain("#k=");
      // A legacy heartbeat is enough for waiting. Exercise the real CLI handoff
      // separately so screenshot capture does not race the two-second debounce.
      await transaction(file, (d) => {
        d.watch = {
          agent: "Claude Code",
          pid: 123,
          heartbeat: new Date().toISOString(),
        };
      });
      await expect(status).toHaveText(
        zh ? "等待 Claude Code 回答" : "Waiting for Claude Code",
      );
      await expect(status.locator(".avatar.bot")).toBeVisible();
      await shot("waiting");
      await transaction(file, (d) => {
        d.watch = null;
      });
      const result = JSON.parse(
        (
          await cli(
            "wait",
            file,
            "--follow",
            "--agent",
            "Claude Code",
            "--timeout",
            "6",
          )
        ).stdout,
      );
      expect(result.items.map((i) => i.id)).toEqual(["Q2", "Q3"]);
      await expect(status).toHaveText(
        zh ? "Claude Code 正在回答" : "Claude Code is writing",
      );
      await expect(queue).toHaveText(
        zh ? "等待 Claude Code 回答" : "Waiting for Claude Code",
      );
      await expect(page.locator(".copy-agent")).toHaveCount(0);
      await shot("writing");
      if (width === 390) await shot("queued", "Q3");
      await ageMark(page, 270000);
      await expect(status).toContainText(zh ? "正在回答" : "is writing");
      await ageMark(page, 33000);
      await expect(queue).toContainText(
        zh ? "这次回答比平时慢" : "Taking longer than usual",
      );
      await expect(copy).toBeVisible();
      await expect(page.locator(".copy-agent")).toHaveCount(1);
      await shot("overdue", "Q3");
      await answer(
        file,
        [
          { id: "Q2", text: "No." },
          { id: "Q3", text: "Yes." },
        ],
        "Claude Code",
      );
      await expect(page.locator(".presence")).toHaveCount(0);
    });
  }

test("A killed watcher and an abandoned answer expire without another event", async ({
  page,
}) => {
  await page.clock.install();
  const { file, mark } = await setup(page, false, true);
  const watch = page.locator("#Q1 .presence"),
    copy = watch.locator("button");
  await mark("highlight");
  const wait = cli(
    "wait",
    file,
    "--follow",
    "--timeout",
    "20",
    "--agent",
    "Codex",
  );
  await expect.poll(() => read(file).watch?.agent).toBe("Codex");
  await expect(watch).toBeHidden();
  await mark("ask");
  await expect(watch).toHaveText("Waiting for Codex");
  const stopped = wait.catch((e) => e.signal);
  wait.child.kill("SIGKILL");
  expect(await stopped).toBe("SIGKILL");
  await ageMark(page, 27000);
  await expect(copy).toBeVisible();
  await transaction(file, (d) => {
    d.watch.heartbeat = new Date(Date.now() - 30000).toISOString();
  });
  await cli("wait", file, "--follow", "--agent", "Codex", "--timeout", "6");
  await expect(watch).toHaveText("Codex is writing");
  await ageMark(page, 302000);
  await expect(copy).toBeVisible();
  await copy.click();
  expect(await page.evaluate(() => window.copied)).toContain(
    "comments-only Reader",
  );
  await expect(page.locator("#export")).toBeHidden();
  await page.locator("#Q1").getByText("Resolve").click();
  await expect(watch).toBeHidden();
});

test("A late arrival stays queued across the first reply and can be reclaimed once", async ({
  page,
}) => {
  const { file, mark } = await setup(page);
  const wait = async (agent) =>
    JSON.parse(
      (await cli("wait", file, "--follow", "--agent", agent, "--timeout", "6"))
        .stdout,
    );
  await mark("ask");
  await wait("Codex");
  await mark("ask", 1);
  const second = page.locator("#Q2 .presence");
  await expect(second).toHaveText("Waiting for Codex");
  await answer(file, [{ id: "Q1", text: "25%" }], "Codex");
  await expect(page.locator("#Q1 .answer-body")).toBeVisible();
  await expect(second).toHaveText("Waiting for Codex");
  expect((await wait("Codex")).items[0].id).toBe("Q2");
  await expect(second).toHaveText("Codex is writing");
  await transaction(file, (d) => {
    d.writing.heartbeat = new Date(Date.now() - 301000).toISOString();
  });
  await expect(second).toContainText("Taking longer than usual");
  await second.locator("button").click();
  await expect(second).toContainText("Copied");
  expect((await wait("Claude Code")).items[0].id).toBe("Q2");
  await expect(second).toHaveText("Claude Code is writing");
  const replies = await Promise.all(
    ["Claude Code", "Codex"].map((agent) =>
      answer(
        file,
        [{ id: "Q2", text: "The branches peaked at different times." }],
        agent,
      ),
    ),
  );
  expect(replies.flatMap((r) => r.answered)).toEqual(["Q2"]);
  expect(replies.flatMap((r) => r.refused)).toHaveLength(1);
  await expect(page.locator("#Q2 .answer-body")).toHaveCount(1);
  await expect(second).toHaveCount(0);
});

test("The invitation follows the latest message and concurrent writers keep their own cards", async ({
  page,
}) => {
  const { file, mark } = await setup(page);
  await mark("ask");
  await answer(file, [{ id: "Q1", text: "25%." }], "Codex");
  await mark("ask", 1);
  await expect(page.locator("#Q2 .copy-agent")).toBeVisible();
  await page.locator("#Q1 textarea").fill("What about Sunday?");
  await page.locator("#Q1 textarea").press("Enter");
  await expect(page.locator("#Q1 .copy-agent")).toBeVisible();
  await expect(page.locator(".copy-agent")).toHaveCount(1);
  const take = async (agent) =>
    JSON.parse(
      (await cli("wait", file, "--follow", "--agent", agent, "--timeout", "5"))
        .stdout,
    );
  expect((await take("Codex")).items.map((i) => i.id)).toEqual(["Q1", "Q2"]);
  await mark("ask", 2);
  expect((await take("Claude Code")).items.map((i) => i.id)).toEqual(["Q3"]);
  await expect(page.locator("#Q1 .presence")).toHaveText("Codex is writing");
  await expect(page.locator("#Q2 .presence")).toHaveText("Waiting for Codex");
  await expect(page.locator("#Q3 .presence")).toHaveText(
    "Claude Code is writing",
  );
  await answer(file, [{ id: "Q1", revision: 3, text: "1.6%." }], "Codex");
  await expect(page.locator("#Q2 .presence")).toHaveText("Codex is writing");
  await expect(page.locator("#Q3 .presence")).toHaveText(
    "Claude Code is writing",
  );
});
