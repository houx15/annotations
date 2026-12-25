import { test, expect } from "@playwright/test";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { readerPort } from "./port.mjs";
import { readerAddress } from "../../annotations/reader/address.mjs";
import { register, closeReaders } from "../../annotations/reader/control.mjs";
import { serve } from "../../annotations/reader/server.mjs";
import { answer, read } from "../../annotations/lib/sidecar.mjs";
import {
  knowledgeCommand as kb,
  agentBatch,
} from "../../annotations/lib/knowledge.mjs";
const links = [];
let previous;
test.beforeEach(() => {
  previous = process.env.ANNOTATIONS_STATE_DIR;
  process.env.ANNOTATIONS_STATE_DIR = test.info().outputPath("state");
});
test.afterEach(async () => {
  for (const a of links.splice(0)) await closeReaders(a.host, a.port);
  if (previous === undefined) delete process.env.ANNOTATIONS_STATE_DIR;
  else process.env.ANNOTATIONS_STATE_DIR = previous;
});
async function start(file, guest = false) {
  const address = readerAddress("127.0.0.1", await readerPort());
  const server = serve(address.port, address.host, false, guest);
  await once(server, "listening");
  links.push(address);
  const key = await register(address, file, guest);
  return {
    address,
    key,
    url:
      address.origin + "/unlock?file=" + encodeURIComponent(file) + "#k=" + key,
  };
}
async function ask(page, text) {
  await page
    .locator("article p")
    .first()
    .evaluate((p) => {
      const range = new Range();
      range.selectNodeContents(p);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
  await page.locator("#pop button").first().click();
  await page.locator("#pop textarea").fill(text);
  await page.locator("#pop textarea").press("Enter");
  await expect(page.locator(".user-text").last()).toHaveText(text);
}
for (const zh of [false, true])
  for (const width of [390, 1440])
    test(`Knowledge toggles and recovery ${zh ? "zh" : "en"} ${width}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 930 });
      await page.addInitScript(
        (lang) => (localStorage.language = lang),
        zh ? "zh" : "en",
      );
      const file = test
        .info()
        .outputPath(zh ? "社区图书馆.md" : "Library report.md");
      fs.writeFileSync(
        file,
        zh
          ? "# 图书馆开放试点\n\n周六到馆人次增长了 25%。\n\n试点前四周共有 720 人次，试点期间为 900 人次。"
          : "# Library opening hours\n\nSaturday visits grew by 25%.\n\nWe counted 720 visits before the pilot and 900 during it.",
      );
      const vault = test.info().outputPath("vault");
      kb(["link", vault, "--create"]);
      const { url } = await start(file);
      await page.goto(url);
      await ask(
        page,
        zh
          ? "增幅怎么算？表里缺少基数。"
          : "How was growth calculated? The table omits the baseline.",
      );
      const toggles = page.locator("#Q1 .knowledge button");
      const check = async (a, b) => {
        await expect(toggles.nth(0)).toHaveAttribute("aria-pressed", String(a));
        await expect(toggles.nth(1)).toHaveAttribute("aria-pressed", String(b));
      };
      const shot = async (name) => {
        await page.mouse.move(0, 0);
        await page
          .locator(".knowledge-error, .knowledge")
          .last()
          .scrollIntoViewIfNeeded();
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({
          path: test.info().outputPath(name + ".png"),
          animations: "disabled",
          mask: [page.locator("#path")],
          maskColor: "#fff",
        });
      };
      await check(false, false);
      await shot("waiting");
      const knowledge = {
        title: "Visit growth",
        lesson: "Divide the increase by the initial count.",
        pattern: {
          title: "Missing baseline",
          problem: "No initial count",
          check: "Is the baseline visible?",
          instead: "Give both counts.",
        },
      };
      await answer(
        fs.realpathSync(file),
        [
          {
            id: "Q1",
            revision: 1,
            text: zh
              ? "增加的 180 人次除以原来的 720 人次，得到 25%。"
              : "Divide the increase of 180 by the original 720 to get 25%.",
            knowledge,
          },
        ],
        "Writer",
      );
      await check(true, true);
      await shot("both");
      await toggles.nth(1).click();
      await check(true, false);
      await shot("learning");
      await toggles.nth(0).click();
      await check(false, false);
      await shot("neither");
      await toggles.nth(1).click();
      await check(false, true);
      await shot("pattern");
      fs.renameSync(vault, vault + "-away");
      await toggles.nth(0).click();
      await expect(page.locator(".knowledge-error")).toBeVisible();
      await shot("unavailable");
      fs.renameSync(vault + "-away", vault);
      kb(["sync"]);
      await page.reload();
      if (width === 390) await page.locator("#notes").click();
      await check(true, true);
      const dir = path.join(vault, "Annotations", "Learning"),
        note = path.join(dir, fs.readdirSync(dir)[0]);
      fs.appendFileSync(note, "My edits");
      await toggles.nth(0).click();
      await expect(page.locator(".knowledge-error")).toBeVisible();
      await shot("edited");
      expect(fs.readFileSync(note, "utf8")).toContain("My edits");
      kb(["unlink"]);
      await page.reload();
      await expect(page.locator("#Q1")).toBeAttached();
      await expect(toggles).toHaveCount(0);
    });
test("Guest comments, folders and requests have no knowledge access", async ({
  page,
  request,
}) => {
  const docs = test.info().outputPath("docs");
  fs.mkdirSync(docs, { recursive: true });
  const file = path.join(docs, "Report.md"),
    vault = path.join(docs, "Secret");
  fs.writeFileSync(file, "# Report\n\nA sample.");
  kb(["link", vault, "--create"]);
  const privateFile = path.join(vault, "Private.md");
  fs.writeFileSync(privateFile, "Private note");
  const { url, address, key } = await start(docs, true);
  await page.goto(url);
  await expect(page.getByText("Report.md", { exact: true })).toBeVisible();
  await expect(page.getByText(/Private|Secret/)).toHaveCount(0);
  const headers = { "x-annotations-key": key, origin: address.origin };
  const endpoint = (route, target) =>
    address.origin +
    "/" +
    route +
    "?file=" +
    encodeURIComponent(fs.realpathSync(target));
  expect(
    (await request.get(endpoint("state", privateFile), { headers })).status(),
  ).toBe(403);
  await page.getByText("Report.md", { exact: true }).click();
  await ask(page, "Guest text");
  await expect(page.locator(".knowledge")).toHaveCount(0);
  const target = fs.realpathSync(file);
  expect(
    agentBatch({ document: target, items: read(target).items }).knowledge,
  ).toBeUndefined();
  const response = await request.post(endpoint("change", file), {
    headers,
    data: { action: "knowledge", id: "Q1", field: "lesson", value: true },
  });
  expect(response.status()).toBe(403);
  const state = await (
    await request.get(endpoint("state", file), { headers })
  ).text();
  expect(state).not.toMatch(/knowledge|Secret|Private note/);
});
