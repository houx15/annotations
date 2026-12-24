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
    { env: { ...process.env, HOME: test.info().outputDir } },
  );
test.afterEach(async () => {
  await cli("close");
});

async function setup(page, zh = false, commentsOnly = false) {
  const file = test.info().outputPath("Weekend report.md");
  fs.writeFileSync(
    file,
    zh
      ? "# 周末图书馆试点\n\n周六到访量从 720 增至 900。\n\n六名志愿者共值班 42 小时。"
      : "# Weekend library pilot\n\nSaturday visits rose from 720 to 900.\n\nSix volunteers worked 42 hours in total.",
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
  const mark = (action) =>
    transaction(file, (d, s, doc) => {
      const quote = zh
        ? "周六到访量从 720 增至 900"
        : "Saturday visits rose from 720 to 900";
      const start = doc().plain.indexOf(quote);
      change(d, doc, {
        action,
        digest: d.documentHash,
        start,
        end: start + quote.length,
        text: zh ? "增长率是多少？" : "What was the growth rate?",
        color: "sage",
      });
    });
  return {
    file,
    mark,
    watch: page.locator("#watch"),
    copy: page.locator("#copy-agent"),
  };
}

for (const zh of [false, true])
  for (const width of [390, 1440]) {
    test(`Live answers ${zh ? "zh" : "en"} at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const { file, mark, watch, copy } = await setup(page, zh);
      const shot = async (state) => {
        await expect(watch).toBeVisible();
        expect(
          await watch
            .locator("span")
            .evaluate((e) => e.scrollWidth <= e.clientWidth),
        ).toBe(true);
        await page.screenshot({
          path: `test-results/screens/watch-${zh ? "zh" : "en"}-${width}-${state}.png`,
          style: "#path {visibility:hidden}",
        });
      };
      await expect(watch).toBeHidden();
      await mark("ask");
      await expect(watch).toContainText(
        zh ? "已保存，暂无 AI 回答" : "Saved · No AI answering yet",
      );
      if (width === 390) await page.locator("#notes").click();
      await expect(page.locator("#Q1")).toBeVisible();
      await shot("saved");
      await copy.click();
      const prompt = await page.evaluate(() => window.copied);
      expect(prompt).toContain(fs.realpathSync(file));
      expect(prompt).toContain(`--follow --host 127.0.0.1 --port ${port}`);
      expect(prompt).toContain(
        zh ? "继续边批边答" : "keep answering as I annotate",
      );
      expect(prompt).not.toContain("#k=");
      await page.locator("#toast").evaluate((e) => (e.hidden = true));
      const wait = cli(
        "wait",
        file,
        "--follow",
        "--timeout",
        "8",
        "--agent",
        "Claude Code",
      );
      await expect(watch).toContainText(
        zh ? "Claude Code 正在等待批注" : "Claude Code is waiting",
      );
      await expect(copy).toBeHidden();
      await shot("waiting");
      expect(JSON.parse((await wait).stdout).items[0].id).toBe("Q1");
      await expect(watch).toContainText(
        zh ? "Claude Code 正在回答" : "Claude Code is writing",
      );
      await shot("writing");
      await answer(file, [{ id: "Q1", text: "25%" }], "Claude Code");
      await expect(watch).toBeHidden();
    });
  }

test("A killed watcher and an abandoned answer expire without another event", async ({
  page,
}) => {
  await page.clock.install();
  const { file, mark, watch, copy } = await setup(page, false, true);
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
  await expect(watch).toHaveText("Codex is waiting");
  const stopped = wait.catch((e) => e.signal);
  wait.child.kill("SIGKILL");
  expect(await stopped).toBe("SIGKILL");
  await page.clock.fastForward(27000);
  await expect(copy).toBeVisible();
  await transaction(file, (d) => {
    d.watch.heartbeat = new Date(Date.now() - 30000).toISOString();
  });
  await cli("wait", file, "--follow", "--agent", "Codex", "--timeout", "6");
  await expect(watch).toHaveText("Codex is writing");
  await page.clock.fastForward(27000);
  await expect(copy).toBeVisible();
  await copy.click();
  expect(await page.evaluate(() => window.copied)).toContain(
    "comments-only Reader",
  );
  await expect(page.locator("#export")).toBeHidden();
  await page.locator("#Q1").getByText("Resolve").click();
  await expect(watch).toBeHidden();
});
