import { test, expect } from "@playwright/test";
import { once } from "node:events";
import fs from "node:fs";
import { readerPort } from "./port.mjs";
import { readerAddress } from "../../annotations/reader/address.mjs";
import { register, closeReaders } from "../../annotations/reader/control.mjs";
import { serve } from "../../annotations/reader/server.mjs";
import {
  read,
  answer,
  change,
  transaction,
} from "../../annotations/lib/sidecar.mjs";

let address, prevState;
test.beforeEach(() => {
  prevState = process.env.ANNOTATIONS_STATE_DIR;
  process.env.ANNOTATIONS_STATE_DIR = test.info().outputPath("state");
});
test.afterEach(async () => {
  if (address) await closeReaders(address.host, address.port);
  if (prevState === undefined) delete process.env.ANNOTATIONS_STATE_DIR;
  else process.env.ANNOTATIONS_STATE_DIR = prevState;
});
async function setup(page, zh = false) {
  address = readerAddress("127.0.0.1", await readerPort());
  const file = test
    .info()
    .outputPath(zh ? "周末开放试点.md" : "Weekend library pilot.md");
  const report = zh
    ? `# 周末开放试点

三家分馆试行延长周末开放时间。六周内，周六到访量从 720 人次增至 900 人次，周日基本持平。

## 高峰时段

三家分馆都在下午两点至四点迎来到访高峰。儿童阅读区经常满座，咨询台的队伍排到了楼梯口。

## 下月排班

建议在周六下午增设一个咨询台。六名志愿者每周共能提供 42 小时服务，其中两名还要负责儿童阅读活动。`
    : `# Weekend library pilot

Three branches extended their weekend hours for six weeks. Saturday visits rose from 720 to 900 while Sunday attendance stayed nearly flat.

## Peak hours

All three branches were busiest between 2 and 4 pm. The children’s reading room often filled up, and the queue for the help desk reached the stairs.

## Next month’s rota

We suggest adding a second help desk on Saturday afternoons. Six volunteers can cover 42 hours a week, but two also run the children’s reading group.`;
  fs.writeFileSync(
    file,
    report +
      "\n\n" +
      Array.from({ length: 16 }, (_, i) =>
        zh
          ? `## 第 ${i + 1} 次值班记录\n\n活动结束后，志愿者回到咨询台。读者最常问的是馆际借阅和预约取书的问题。`
          : `## Shift ${i + 1}\n\nThe volunteers returned to the help desk after story time. Most questions concerned interlibrary loans and collecting reserved books.`,
      ).join("\n\n"),
  );
  const start = async () => {
    const server = serve(address.port, address.host);
    await once(server, "listening");
    return register(address, file);
  };
  const key = await start();
  await transaction(file, (data, _, doc) => {
    const quote = zh
        ? "周六到访量从 720 人次增至 900 人次"
        : "Saturday visits rose from 720 to 900",
      start = doc().plain.indexOf(quote);
    change(data, doc, {
      action: "ask",
      digest: data.documentHash,
      start,
      end: start + quote.length,
      text: zh ? "增幅是多少？" : "How much did visits increase?",
    });
  });
  await answer(
    file,
    [
      {
        id: "Q1",
        text: zh
          ? "增加了 180 人次，比试点前多 25%。"
          : "There were 180 more visits, a 25% increase.",
      },
    ],
    "Claude Code",
  );
  await page.addInitScript(
    (lang) => {
      localStorage.language = lang;
    },
    zh ? "zh" : "en",
  );
  await page.goto(address.origin + "/unlock?file=" + encodeURIComponent(file));
  await page.evaluate((k) => {
    location.hash = "k=" + k;
  }, key);
  await expect(page.locator("#Q1 .answer-body")).toBeAttached();
  return { file, start, stop: () => closeReaders(address.host, address.port) };
}
async function selectAt(page, index = 6, length = 14) {
  const paragraph = page.locator("article p").nth(index);
  await paragraph.evaluate((p, length) => {
    p.scrollIntoView({ block: "center" });
    const r = new Range();
    r.setStart(p.firstChild, 0);
    r.setEnd(p.firstChild, length);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(r);
    p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  }, length);
}
async function draftAt(page, index) {
  await selectAt(page, index);
  await page.locator("#pop button").first().click();
  const box = page.locator("#pop textarea");
  await box.fill("Do we have counts for");
  return box;
}
test("A minute offline preserves a scrolled draft and retry sends it once", async ({
  page,
  context,
}) => {
  test.setTimeout(95000);
  const { file } = await setup(page);
  const box = await draftAt(page);
  const y = await page.evaluate(() => scrollY);
  expect(y).toBeGreaterThan(400);
  const events = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/events") events.push(Date.now());
  });
  await context.setOffline(true);
  await expect(page.locator("#connection")).toContainText("Connection lost");
  await page.waitForTimeout(60000);
  await expect(box).toHaveValue("Do we have counts for");
  await expect(page.locator("#Q1")).toContainText("25% increase");
  expect(await page.evaluate(() => scrollY)).toBe(y);
  expect(
    await page.evaluate(
      () => !!sessionStorage.getItem("annotations.reader.keys"),
    ),
  ).toBe(true);
  expect(events.length).toBeGreaterThan(1);
  expect(events.length).toBeLessThan(10);
  await box.fill("Do we have counts for Sunday?");
  await box.press("Enter");
  await expect(page.locator("#pop .primary")).toHaveText("Retry save");
  await expect(box).toHaveValue("Do we have counts for Sunday?");
  expect(read(file).items.length).toBe(1);
  await context.setOffline(false);
  await expect(page.locator("#connection")).toBeHidden({ timeout: 3000 });
  await expect(box).toHaveValue("Do we have counts for Sunday?");
  expect(await page.evaluate(() => scrollY)).toBe(y);
  expect(read(file).items.length).toBe(1);
  await page.locator("#pop .primary").click();
  await expect(page.locator("#Q2")).toContainText(
    "Do we have counts for Sunday?",
  );
  await expect(box).toHaveCount(0);
  expect(read(file).items.length).toBe(2);
});
test("A lost acknowledgement cannot duplicate a comment or a follow-up", async ({
  page,
}) => {
  const { file } = await setup(page);
  for (const action of ["ask", "reply"]) {
    const box =
      action === "ask" ? await draftAt(page) : page.locator("#Q1 textarea");
    const question = "Check the total for " + action + "?";
    await box.fill(question);
    let posted = false;
    await page.route(
      "**/change?*",
      async (route) => {
        const response = await route.fetch();
        posted = response.ok();
        await route.abort("connectionreset");
      },
      { times: 1 },
    );
    await box.press("Enter");
    await expect.poll(() => posted).toBe(true);
    if (action === "ask") {
      await expect(box).toHaveValue(question);
      await page.locator("#pop .primary").click();
      await expect(box).toHaveCount(0);
    } else {
      await expect(page.locator("#Q1")).toContainText(question);
    }
    const data = read(file);
    expect(
      data.items.flatMap((i) => i.thread).filter((m) => m.text === question),
    ).toHaveLength(1);
    expect(data.items).toHaveLength(2);
    if (action === "reply") {
      await answer(
        file,
        [{ id: "Q1", revision: 3, text: "Confirmed" }],
        "Claude Code",
      );
      await expect(page.locator("#Q1 textarea")).toHaveValue("");
    }
  }
});
test("Wake-up reconnects without navigating and catches changes missed while asleep", async ({
  page,
  context,
}) => {
  const { file } = await setup(page);
  const box = page.locator("#Q1 textarea");
  await box.fill("An unfinished reply");
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.locator("#connection")).toBeVisible();
  await transaction(file, (d, _, doc) => {
    change(d, doc, {
      action: "ask",
      digest: d.documentHash,
      start: 0,
      end: 4,
      text: "While asleep?",
    });
  });
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(page.locator("#Q2")).toContainText("While asleep?", {
    timeout: 1800,
  });
  await expect(page.locator("#connection")).toBeHidden();
  await expect(box).toHaveValue("An unfinished reply");
  await context.setOffline(true);
  await box.press("Enter");
  await expect(page.locator("#Q1").getByText("Retry save")).toBeVisible();
  await context.setOffline(false);
  await expect(page.locator("#connection")).toBeHidden();
  await page.locator("#Q1").getByText("Retry save").click();
  await expect(page.locator("#Q1 textarea")).toHaveCount(0);
  expect(
    read(file).items[0].thread.filter((m) => m.text === "An unfinished reply"),
  ).toHaveLength(1);
});
test("An expired key keeps the open page and stops retries", async ({
  page,
  context,
}) => {
  const { stop, start } = await setup(page);
  const box = await draftAt(page);
  const top = await page.evaluate(() => scrollY);
  await context.setOffline(true);
  await expect(page.locator("#connection")).toContainText("Connection lost");
  await stop();
  await start();
  await context.setOffline(false);
  await expect(page.locator("#connection")).toContainText("Session ended");
  await expect(box).toHaveValue("Do we have counts for");
  expect(await page.evaluate(() => scrollY)).toBe(top);
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem("annotations.reader.keys"),
    ),
  ).toBeNull();
  await expect(page.locator("#ended")).toHaveCount(0);
  await expect(page.locator("#Q1")).toContainText("25% increase");
  let probes = 0;
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/events") probes++;
  });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(250);
  expect(probes).toBe(0);
});
for (const zh of [true, false])
  for (const width of [390, 1440])
    test(`Reading after a disconnect and close ${zh ? "zh" : "en"} ${width}`, async ({
      page,
      context,
    }) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 960 });
      const { stop } = await setup(page, zh);
      if (width === 390) await page.locator("#notes").click();
      const box = page.locator("#Q1 textarea");
      const draft = zh
        ? "周日的到访量也增加了吗？"
        : "Did Sunday visits grow too?";
      await box.fill(draft);
      const shot = async (state) =>
        page.screenshot({
          path: `test-results/screens/connection-${zh ? "zh" : "en"}-${width}-${state}.png`,
          style: "#path {visibility:hidden}",
        });
      const line = page.locator("#connection");
      const title = page.locator("article h1");
      const top = await title.evaluate((n) => n.getBoundingClientRect().top);
      await context.setOffline(true);
      await expect(line).toContainText(zh ? "无法保存批注" : "save comments");
      await box.press("Enter");
      await expect(page.locator("#Q1")).toContainText(
        zh ? "重试保存" : "Retry save",
      );
      expect(await title.evaluate((n) => n.getBoundingClientRect().top)).toBe(
        top,
      );
      await shot("offline");
      await context.setOffline(false);
      await expect(line).toBeHidden();
      await stop();
      await expect(line).toContainText(zh ? "新链接" : "new link");
      await expect(box).toHaveValue(draft);
      await expect(page.locator("article h1")).toBeVisible();
      await expect(page.locator("#Q1 .answer-body")).toBeVisible();
      expect(await title.evaluate((n) => n.getBoundingClientRect().top)).toBe(
        top,
      );
      await shot("ended");
    });

test("A silent event stream recovers on its own without a browser online event", async ({
  page,
}) => {
  await page.clock.install();
  await setup(page);
  const box = await draftAt(page);
  await page.clock.fastForward(36000);
  await expect(page.locator("#connection")).toContainText("Connection lost");
  await page.clock.fastForward(2100);
  await expect(page.locator("#connection")).toBeHidden();
  await expect(box).toHaveValue("Do we have counts for");
});

test("Concurrent retries create one question and one Reader receipt", async ({
  page,
}) => {
  const { file } = await setup(page);
  const result = await page.evaluate(async (digest) => {
    const post = () =>
      window
        .readerFetch("/change" + location.search, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "ask",
            start: 0,
            end: 5,
            text: "Why?",
            digest,
            submissionId: "1".repeat(32),
          }),
        })
        .then((r) => r.json());
    return Promise.all([post(), post()]);
  }, read(file).documentHash);
  expect(result.map((r) => r.id)).toEqual(["Q2", "Q2"]);
  const saved = read(file);
  expect(saved.items).toHaveLength(2);
  expect(saved.items[1].thread).toHaveLength(1);
  expect(saved.items[1].thread[0].requestId).toBeTruthy();
});

test("Reselecting a moved passage restores the open question draft", async ({
  page,
  context,
}) => {
  const { file } = await setup(page);
  const draft = await draftAt(page, 2);
  await context.setOffline(true);
  await draft.press("Enter");
  await expect(page.locator("#pop .primary")).toHaveText("Retry save");
  fs.writeFileSync(
    file,
    "A new introduction.\n\n" + fs.readFileSync(file, "utf8"),
  );
  await context.setOffline(false);
  await expect(page.locator("article")).toContainText("A new introduction.");
  await draft.press("Enter");
  await expect(page.locator("#toast")).toContainText("select again");
  const reselect = async (length) => {
    await selectAt(page, 3, length);
    await page.locator("#pop button").first().click();
  };
  await reselect(25);
  await expect(draft).toHaveValue("Do we have counts for");
  await draft.fill("Do we have counts for Sundays?");
  await page.getByRole("button", { name: "Cancel" }).click();
  await reselect(14);
  await expect(draft).toHaveValue("Do we have counts for Sundays?");
  await draft.press("Enter");
  await expect(page.locator("#Q2")).toContainText(
    "Do we have counts for Sundays?",
  );
  expect(read(file).items[1].anchor.quote).toBe("We suggest add");
  for (const length of [25, 14]) {
    await reselect(length);
    await expect(draft).toHaveValue("");
    await draft.press("Escape");
  }
});
for (const highlight of [false, true])
  test(
    "Lost response with " +
      (highlight ? "a repeated highlight" : "an edited question"),
    async ({ page }) => {
      const { file } = await setup(page);
      await page.route(
        "**/change?*",
        async (route) => {
          expect((await route.fetch()).ok()).toBe(true);
          await route.abort("connectionreset");
        },
        { times: 1 },
      );
      const button = page.locator("#pop button").nth(1);
      if (highlight) {
        await selectAt(page);
        await button.click();
        await expect(page.locator("#connection")).toBeVisible();
      } else {
        const box = await draftAt(page);
        await box.press("Enter");
        await expect(page.locator("#pop .primary")).toHaveText("Retry save");
        await box.fill("What about Sunday?");
      }
      await expect(page.locator("#connection")).toBeHidden();
      if (highlight) {
        await button.click();
        await expect(page.locator("#pop")).toContainText("Add note");
      } else {
        await page.locator("#pop .primary").click();
        await expect(page.locator("#toast")).toContainText(
          "original comment was saved",
        );
        await expect(page.locator("#pop textarea")).toHaveValue(
          "What about Sunday?",
        );
        expect(read(file).items[1].thread[0].text).toBe(
          "Do we have counts for",
        );
      }
      expect(read(file).items).toHaveLength(2);
    },
  );
