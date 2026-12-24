import { PNG } from "pngjs";
import { test, expect } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { serve } from "../../annotations/reader/server.mjs";
import { fixtures, passage } from "../scenarios.mjs";
import {
  answer,
  change,
  read,
  transaction,
} from "../../annotations/lib/sidecar.mjs";
const port = 19000 + (process.pid % 20000);
let server, stateDir, prevState;
test.beforeAll(() => {
  stateDir = fs.mkdtempSync(os.tmpdir() + "/reader-state-");
  prevState = process.env.ANNOTATIONS_STATE_DIR;
  process.env.ANNOTATIONS_STATE_DIR = stateDir;
  server = serve(port);
});
test.afterAll(() => {
  server.close();
  if (prevState === undefined) delete process.env.ANNOTATIONS_STATE_DIR;
  else process.env.ANNOTATIONS_STATE_DIR = prevState;
  if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
});
const cli = "annotations/bin/annotations.mjs";
const auth = (url) => ({
  "x-annotations-key": new URLSearchParams(new URL(url).hash.slice(1)).get("k"),
});
export async function select(page, scope, q) {
  const { time, r } = await scope.locator("body").evaluate((_, q) => {
    const iter = document.createTreeWalker(
      document.querySelector("article") || document.body,
      NodeFilter.SHOW_TEXT,
    );
    while (iter.nextNode()) {
      const n = iter.currentNode,
        i = n.data.indexOf(q);
      if (i < 0) continue;
      const r = new Range();
      r.setStart(n, i);
      r.setEnd(n, i + q.length);
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
      n.parentElement.dispatchEvent(
        new MouseEvent("mouseup", { bubbles: true }),
      );
      return { time: Date.now(), r: r.getBoundingClientRect().toJSON() };
    }
    throw Error("No text " + q);
  }, q);
  const pop = page.locator("#pop");
  await expect(pop).toBeVisible({ timeout: 1000 });
  expect(Date.now() - time).toBeLessThan(500);
  const b = await pop.boundingBox();
  const dy =
    page === scope ? 0 : (await page.locator("iframe").boundingBox()).y;
  expect(
    b.y + b.height <= r.top + dy + 1 || b.y >= r.bottom + dy - 1,
  ).toBeTruthy();
  expect(
    b.x >= 0 &&
      b.x + b.width <= page.viewportSize().width &&
      b.y >= 0 &&
      b.y + b.height <= page.viewportSize().height,
  ).toBeTruthy();
}
async function shot(page, f, state) {
  const path = "test-results/screens/" + f + "-" + state + ".png";
  if (!["suggestion", "accepted"].includes(state))
    return page.screenshot({ path });
  const { width, height } = page.viewportSize();
  const bottom = await page
    .locator("#Q3")
    .evaluate((card) => card.getBoundingClientRect().bottom + scrollY);
  await page.setViewportSize({ width, height: Math.ceil(bottom + 30) });
  await page.evaluate(() => scrollTo(0, 0));
  await page.screenshot({ path });
  await page.setViewportSize({ width, height });
}
for (const f of fixtures)
  test("Reader " + f, async ({ page, context }) => {
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    const dir = fs.mkdtempSync(os.tmpdir() + "/reader-"),
      file = dir + "/" + f;
    fs.copyFileSync("tests/fixtures/" + f, file);
    const before = fs.readFileSync(file, "utf8");
    const url = (
      await promisify(execFile)(process.execPath, [
        cli,
        "open",
        file,
        "--port",
        port,
        "--no-browser",
      ])
    ).stdout.trim();
    await page.goto(url);
    const html = f.endsWith("html"),
      scope = html ? page.frameLocator("iframe") : page,
      q = passage(f);
    await expect(scope.locator("h1")).toBeVisible();
    if (html) {
      await page.setViewportSize({ width: 1280, height: 900 });
      const frame = page.locator("iframe");
      const { width, height } = await frame.boundingBox();
      const direct = await context.newPage();
      await direct.setViewportSize({
        width: Math.round(width),
        height: Math.round(height),
      });
      await direct.goto("file://" + file);
      // Compare layout against the standalone file. For the pixel check
      // composite both documents in frames so Linux rasterizes text alike.
      const layout = (root) =>
        root.locator("h1, h2, p, table, canvas").evaluateAll((nodes) =>
          nodes.map((node) => {
            const { x, y, width, height } = node.getBoundingClientRect();
            return [x, y, width, height];
          }),
        );
      expect(await layout(scope)).toEqual(await layout(direct));
      await direct.setContent(
        '<style>body{margin:0}iframe{border:0;display:block;width:100vw;height:100vh}</style><iframe sandbox="allow-scripts"></iframe>',
      );
      await direct.locator("iframe").evaluate((el, html) => {
        el.srcdoc = html;
      }, before);
      await expect(
        direct.frameLocator("iframe").locator("canvas"),
      ).toBeVisible();
      const actual = PNG.sync.read(await frame.screenshot()),
        expected = PNG.sync.read(await direct.locator("iframe").screenshot());
      expect(actual.data.length).toEqual(expected.data.length);
      expect(
        actual.data.filter((v, i) => v !== expected.data[i]).length /
          actual.data.length,
      ).toBeLessThan(0.005);
      await direct.close();
    }
    if (f === "en-report.md")
      for (const tag of ["table", "pre", ".katex", "section.footnotes"])
        await expect(page.locator(tag).first()).toBeVisible();
    await select(page, scope, q);
    await shot(page, f, "popover");
    const y =
      (await scope
        .locator("body")
        .evaluate(
          () => getSelection().getRangeAt(0).getBoundingClientRect().top,
        )) + (html ? (await page.locator("iframe").boundingBox()).y : 0);
    for (const target of [82, page.viewportSize().height - 70]) {
      await page.keyboard.press("Escape");
      await page.evaluate((d) => {
        document.querySelector("main").style.paddingTop = "900px";
        document.querySelector("main").style.paddingBottom = "900px";
        scrollTo(0, 900 + d);
      }, y - target);
      await select(page, scope, q);
    }
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      document.querySelector("main").removeAttribute("style");
      scrollTo(0, 0);
    });
    await select(page, scope, q);
    const pop = page.locator("#pop"),
      input = pop.locator("textarea");
    await pop.getByText("Ask").click();
    await input.fill("What happened?");
    await page.keyboard.press("Escape");
    await expect(pop).toBeHidden();
    await select(page, scope, q);
    await page.keyboard.press("a");
    await expect(input).toHaveValue("What happened?");
    await page.locator("header").click();
    await select(page, scope, q);
    await pop.getByText("Ask").click();
    await expect(input).toHaveValue("What happened?");
    await input.press("Enter");
    await expect(page.locator("#Q1")).toBeVisible();
    const answer = () =>
      execFileSync(process.execPath, ["scripts/fake-agent.mjs", file]);
    answer();
    await expect(page.locator("#Q1 strong")).toBeVisible({ timeout: 1500 });
    await shot(page, f, "answer");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    await page.locator("#Q1 textarea").fill("How?");
    await page.locator("#Q1 textarea").press("Enter");
    await expect(page.locator("#Q1")).toContainText("How?");
    expect(read(file).items[0].thread.length).toBe(3);
    answer();
    await expect(page.locator("#Q1 strong")).toHaveCount(2);
    await select(page, scope, f === "zh-plan.md" ? "首次阅读" : "first visit");
    await pop.getByText("Highlight").click();
    await expect(page.locator("#H1")).toBeVisible();
    await pop.locator("[title=rose]").click();
    await page.reload();
    await expect(page.locator("#H1")).toBeVisible();
    await expect
      .poll(() =>
        scope.locator("body").evaluate(() => CSS.highlights.get("rose")?.size),
      )
      .toBe(1);
    await page.locator("summary[aria-label]").click();
    await page.locator("#shortcuts").uncheck();
    await page.locator("summary[aria-label]").click();
    await select(page, scope, q);
    await page.keyboard.press("a");
    await expect(input).toHaveCount(0);
    await page.keyboard.press("Escape");
    if (f === "en-report.md") {
      const wait = promisify(execFile)(process.execPath, [
        cli,
        "wait",
        file,
        "--timeout",
        "2",
      ]);
      await expect.poll(() => read(file).watch?.agent).toBe("Agent");
      await expect(page.locator(".presence")).toBeHidden();
      await wait;
      await expect(page.locator(".presence")).toBeHidden();
    }
    const old = f === "zh-plan.md" ? "摘要" : "summary",
      replacement = f === "zh-plan.md" ? "提要" : "abstract";
    await select(page, scope, old);
    await pop.getByText("Edit").click();
    await expect(input).toHaveValue(
      html ? old : before.split("\n").find((l) => l.includes(q)),
    );
    await shot(page, f, "edit");
    await input.fill((await input.inputValue()).replace(old, replacement));
    await pop.getByText("Save").click();
    await expect(page.locator("#E1")).toBeVisible();
    expect(fs.readFileSync(file, "utf8")).toBe(
      before.replace(old, replacement),
    );
    await page.locator("#E1").getByText("Revert").click();
    await expect(page.locator("#E1")).toContainText("Reverted");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    const short =
      f === "zh-plan.md" ? "再次查看摘要" : "Readers revisited the summary";
    for (const decision of ["Reject", "Accept"]) {
      await page.evaluate(() => scrollTo(0, 0));
      await expect(scope.locator("h1")).toBeVisible();
      await select(page, scope, short);
      await pop.getByText("Ask").click();
      await input.fill("Please reword this");
      await input.press("Enter");
      const id = decision === "Reject" ? "Q2" : "Q3";
      await expect(page.locator("#" + id)).toBeVisible();
      execFileSync(process.execPath, [
        "scripts/fake-agent.mjs",
        file,
        old,
        replacement,
      ]);
      const review = page
        .locator("#" + id)
        .getByText(decision, { exact: true });
      await review.scrollIntoViewIfNeeded();
      if (decision === "Accept") await shot(page, f, "suggestion");
      await review.click();
      await expect(review).toHaveCount(0);
      expect(fs.readFileSync(file, "utf8")).toBe(
        decision === "Reject" ? before : before.replace(old, replacement),
      );
    }
    await expect(page.locator("#E2")).toBeVisible();
    for (const id of ["Q2", "Q3"])
      await expect(page.locator("#" + id + " .quote")).toHaveText(
        short.replace(old, replacement),
      );
    await expect(page.locator("#Q1 .quote")).toHaveText(
      q.replace(old, replacement),
    );
    for (const item of read(file).items.filter((i) => i.kind === "question"))
      expect(item.anchor.state).not.toBe("orphaned");
    await shot(page, f, "accepted");
    const accepted = fs.readFileSync(file, "utf8");
    await page.evaluate(() => scrollTo(0, 0));
    await page.locator("#export").click();
    await expect(page.locator("#clean")).toBeVisible();
    if (html) {
      await expect(scope.locator("mark.annot").first()).toBeVisible();
      await expect(scope.locator(".annot-thread").first()).toContainText(
        "What happened?",
      );
    } else expect(fs.readFileSync(file, "utf8")).toMatch(/\{==[^}]+==\}/);
    await shot(page, f, "export");
    await page.locator("#clean").click();
    await expect(page.locator("#clean")).toBeHidden();
    expect(fs.readFileSync(file, "utf8")).toBe(accepted);
    expect(errors).toEqual([]);
    fs.rmSync(dir, { recursive: true });
  });
test("Folder allowlist, true mouse drag, crossing formatting, delete undo and live relocation", async ({
  page,
  request,
}) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/folder-");
  const file = dir + "/nested/notes.md";
  fs.mkdirSync(dir + "/nested");
  fs.writeFileSync(file, "# Notes\n\nA small **study** of reading habits.\n");
  const url = (
    await promisify(execFile)(process.execPath, [
      cli,
      "open",
      dir,
      "--port",
      port,
      "--no-browser",
    ])
  ).stdout.trim();
  await page.goto(url);
  const outside = fs.realpathSync("tests/fixtures/zh-plan.md");
  expect(
    (
      await request.get(
        new URL(url).origin + "/state?file=" + encodeURIComponent(outside),
        { headers: auth(url) },
      )
    ).status(),
  ).toBe(403);
  await page.getByText("notes.md", { exact: false }).click();
  const p = page.locator("article p");
  await expect(p).toBeVisible();
  const { x, y, width, height } = await p.evaluate((p) => {
    const r = document.createRange();
    r.selectNodeContents(p);
    return r.getBoundingClientRect().toJSON();
  });
  await page.mouse.move(x + 1, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width - 1, y + height / 2, { steps: 15 });
  await page.mouse.up();
  await page.locator("#pop").getByText("Highlight").click();
  const card = page.locator("#H1");
  await expect(card).toContainText("small study of reading");
  await page.keyboard.press("Escape");
  await card.getByRole("button", { name: "Delete" }).click();
  await expect(card).toHaveCount(0);
  await page.getByText("Undo").click();
  await expect(card).toBeVisible();
  fs.writeFileSync(file, "New paragraph.\n\n" + fs.readFileSync(file, "utf8"));
  await expect(page.locator("article")).toContainText("New paragraph");
  // The read-only state response can precede the debounced disk write.
  await expect
    .poll(() => read(file).items[0].anchor.sourceLines)
    .toEqual([5, 5]);
  fs.rmSync(dir, { recursive: true });
});
test("9 HTTP Reader and CLI preserve 50 interleaved writes", async ({
  request,
}) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/race-"),
    file = dir + "/notes.md";
  try {
    fs.writeFileSync(file, "One passage.");
    const run = (...args) =>
      promisify(execFile)(process.execPath, [cli, ...args]);
    const url = new URL(
      (await run("open", file, "--port", port, "--no-browser")).stdout.trim(),
    );
    const state = await (
      await request.get(url.origin + "/state" + url.search, {
        headers: auth(url),
      })
    ).json();
    const ask = async (i) => {
      const result = await request.post(url.origin + "/change" + url.search, {
        headers: { Origin: url.origin, ...auth(url) },
        data: {
          action: "ask",
          start: 0,
          end: 3,
          digest: state.documentHash,
          text: "Question " + i,
        },
      });
      expect(result.ok()).toBeTruthy();
    };
    for (let i = 1; i <= 25; i++) await ask(i);
    const start = Date.now();
    await Promise.all(
      Array.from({ length: 25 }, async (_, i) => {
        const answers = dir + "/" + i + ".json";
        fs.writeFileSync(
          answers,
          JSON.stringify([{ id: "Q" + (i + 1), text: "Answer " + (i + 1) }]),
        );
        await Promise.all([ask(i + 26), run("answer", file, answers)]);
      }),
    );
    expect(Date.now() - start).toBeLessThan(5000);
    const { items } = read(file);
    expect(new Set(items.map((i) => i.id)).size).toBe(50);
    expect(items.flatMap((i) => i.thread)).toHaveLength(75);
    for (let i = 0; i < 25; i++)
      expect(items[i].thread[1].text).toBe("Answer " + (i + 1));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("Relative assets, optional HTTPS, SVG text mapping, event handlers and folder recovery", async ({
  page,
  request,
}) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/reports-");
  const file = dir + "/live-chart.html";
  const open = async (f) =>
    (
      await promisify(execFile)(process.execPath, [
        cli,
        "open",
        f,
        "--port",
        port,
        "--no-browser",
      ])
    ).stdout.trim();
  try {
    const fixture = fs.readFileSync("tests/fixtures/live-chart.html", "utf8");
    fs.writeFileSync(
      file,
      fixture.replace(
        "</body>",
        '<script src="https://charts.example.invalid/chart.js"></script></body>',
      ),
    );
    for (const resource of ["fig.svg", "style.css"])
      fs.copyFileSync("tests/fixtures/" + resource, dir + "/" + resource);
    const md = dir + "/report.md";
    fs.writeFileSync(
      md,
      "# Visits\n\n![Figure](fig.svg)\n\nDetails<br>by month\n\n<details><summary>Methods</summary>Count visits.</details>",
    );
    fs.writeFileSync(dir + "/broken.md", "Bad sidecar");
    fs.writeFileSync(dir + "/broken.md.annotations.json", "{");
    for (const entry of ["node_modules", ".git"]) {
      fs.mkdirSync(dir + "/" + entry);
      fs.writeFileSync(dir + "/" + entry + "/hidden.md", "Hidden");
    }
    let requests = 0;
    await page.route("https://charts.example.invalid/chart.js", (route) => {
      requests++;
      return route.fulfill({
        contentType: "text/javascript",
        body: 'document.body.dataset.cdn="loaded"',
      });
    });
    const folderURL = await open(dir);
    await page.goto(folderURL);
    await expect(page.locator("article")).toContainText("? open");
    await expect(page.locator("article a")).toHaveCount(3);
    await shot(page, "folder", "documents");
    await page.getByText("report.md", { exact: true }).click();
    await expect(page.locator("article img")).toHaveJSProperty(
      "naturalWidth",
      220,
    );
    await expect(page.locator("article br")).toHaveCount(1);
    await expect(page.locator("article summary")).toHaveText("Methods");
    // Rendered images are private blob URLs. Check the authenticated asset root.
    const headers = auth(folderURL);
    const stateURL = new URL(page.url());
    stateURL.pathname = "/state";
    const state = await (await request.get(stateURL.href, { headers })).json();
    const asset = new URL(state.assetRoot, stateURL);
    expect(
      (await request.get(new URL("fig.svg", asset).href, { headers })).status(),
    ).toBe(200);
    expect(
      (
        await request.get(new URL("broken.md", asset).href, { headers })
      ).status(),
    ).toBe(403);
    fs.symlinkSync(
      fs.realpathSync("annotations/reader/reader.css"),
      dir + "/outside.css",
    );
    expect(
      (
        await request.get(new URL("outside.css", asset).href, { headers })
      ).status(),
    ).toBe(403);
    await shot(page, "markdown", "assets");
    await page.goto(await open(file));
    const frame = page.frameLocator("iframe"),
      body = frame.locator("body");
    await expect(frame.locator("h1")).toHaveCSS("color", "rgb(34, 65, 84)");
    await expect(frame.locator("img")).toHaveJSProperty("naturalWidth", 220);
    await expect(body).toHaveAttribute("data-messaged", "yes");
    expect(requests).toBe(0);
    const choose = async (selector) =>
      frame.locator(selector).evaluate((p) => {
        const r = document.createRange();
        r.setStart(p.firstChild, 0);
        r.setEnd(p.firstChild, 14);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(r);
        p.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      });
    await choose("#b");
    await page.locator("#pop").getByText("Highlight").click();
    await expect(body).toHaveAttribute("data-selected", "yes");
    await expect(page.locator("#H1")).toBeVisible();
    expect(read(file).items[0].anchor.suffix).toContain("fell in June");
    const highlighted = () =>
      body.evaluate(
        () =>
          [...CSS.highlights.get("sage")][0].startContainer.parentElement.id,
      );
    await expect.poll(highlighted).toBe("b");
    await page.keyboard.press("Escape");
    await choose("svg text");
    await expect(page.locator("#toast")).toContainText("Generated");
    await expect(page.locator("#pop")).toBeHidden();
    await page.locator("header summary").click();
    // Changing the setting navigates to a new page with a new CSP.
    await page.locator("#remote").click();
    await expect(body).toHaveAttribute("data-cdn", "loaded");
    await expect(page.locator("#remote")).toBeChecked();
    expect(requests).toBe(1);
    await expect.poll(highlighted).toBe("b");
    await shot(page, "html", "assets");
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("Orphan a deleted duplicate while preserving the nearby annotation", async ({
  page,
}) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/sample-"),
    file = dir + "/study.md";
  try {
    const kept = "Elsewhere the sample size is 900 respondents.";
    fs.writeFileSync(
      file,
      "# Study\n\nThe sample size is 1,200 in our survey.\n\n" + kept,
    );
    const { stdout } = await promisify(execFile)(process.execPath, [
      cli,
      "open",
      file,
      "--port",
      port,
      "--no-browser",
    ]);
    await page.goto(stdout.trim());
    await expect(page.locator("article p")).toHaveCount(2);
    for (const quote of ["sample size is", "900 respondents"]) {
      await select(page, page, quote);
      await page.locator("#pop").getByText("Ask").click();
      const input = page.locator("#pop textarea");
      await input.fill("Where does this number come from?");
      await input.press("Enter");
      await expect(page.locator("#pop")).toBeHidden();
    }
    fs.writeFileSync(file, "# Study\n\n" + kept);
    await expect(page.locator("#margin h3")).toHaveText(
      "Passage no longer found",
    );
    await expect(page.locator("#Q2")).toHaveClass(/after-orphans/);
    await expect
      .poll(() => read(file).items.map((i) => i.anchor.state))
      .toEqual(["orphaned", "moved"]);
    expect(
      await page.evaluate(() =>
        Array.from(CSS.highlights.get("question"), (r) => r.toString()),
      ),
    ).toEqual(["900 respondents"]);
    await shot(page, "duplicates", "orphan");
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("Blocked HTTPS notice, per-document consent, revocation and CLI override", async ({
  page,
}) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/remote-");
  const md = dir + "/report.md",
    html = dir + "/report.html";
  const open = async (...args) =>
    (
      await promisify(execFile)(process.execPath, [
        cli,
        "open",
        ...args,
        "--port",
        port,
        "--no-browser",
      ])
    ).stdout.trim();
  try {
    const image = "https://images.example.invalid/visits.svg";
    const css = "https://reports.example.invalid/chart.css";
    const script = "https://charts.example.invalid/chart.js";
    fs.writeFileSync(md, `# Visits\n\n![Visits](${image})`);
    fs.writeFileSync(
      html,
      `<!doctype html><html><head><link rel="stylesheet" href="${css}"><script src="${script}"></script></head><body><h1>Library visits</h1><p>Monthly counts appear in the chart below.</p><img src="${image}"></body></html>`,
    );
    const requests = [];
    await page.route("https://**/*", (route) => {
      const url = route.request().url();
      requests.push(url);
      if (url === image)
        return route.fulfill({
          contentType: "image/svg+xml",
          body: fs.readFileSync("tests/fixtures/fig.svg"),
        });
      if (url === css)
        return route.fulfill({
          contentType: "text/css",
          body: "h1 {color: rgb(40,65,80)}",
        });
      if (url === script)
        return route.fulfill({
          contentType: "text/javascript",
          body: 'document.documentElement.dataset.loaded="yes"',
        });
      return route.abort();
    });
    const url = await open(html);
    await page.goto(url);
    const notice = page.locator("#blocked");
    await expect(notice).toContainText("3 HTTPS requests");
    for (const asset of [css, script, image])
      await expect(notice).toContainText(new URL(asset).host);
    expect(requests).toHaveLength(0);
    await shot(page, "https", "blocked");
    const frame = page.frameLocator("iframe");
    const loaded = async () => {
      await expect(frame.locator("html")).toHaveAttribute("data-loaded", "yes");
      await expect(frame.locator("h1")).toHaveCSS("color", "rgb(40, 65, 80)");
      await expect(frame.locator("img")).toHaveJSProperty("naturalWidth", 220);
      await expect(notice).toBeHidden();
    };
    await page.locator("#allowRemote").click();
    await loaded();
    const markdownURL = await open(md);
    await page.goto(markdownURL);
    await expect(notice).toContainText(
      "1 HTTPS request to images.example.invalid",
    );
    await expect(page.locator("article img")).not.toHaveAttribute("src", /.+/);
    expect(requests).toHaveLength(3);
    await page.goto(url);
    await loaded();
    await page.locator("header summary").click();
    await expect(page.locator("#remote")).toBeChecked();
    await page.locator("#remote").click();
    await expect(notice).toBeVisible();
    await expect(page.locator("#remote")).not.toBeChecked();
    await page.goto(url);
    await expect(notice).toContainText("3 HTTPS requests");
    expect(requests).toHaveLength(6);
    const once = await open("--remote", md);
    expect(once).toEqual(await open(md, "--remote"));
    await page.goto(once);
    await expect(page.locator("article img")).toHaveJSProperty(
      "naturalWidth",
      220,
    );
    await page.goto(markdownURL);
    await expect(notice).toBeVisible();
    await page.locator("#allowRemote").click();
    await expect(page.locator("article img")).toHaveJSProperty(
      "naturalWidth",
      220,
    );
    await page.goto(markdownURL);
    await expect(page.locator("article img")).toHaveJSProperty(
      "naturalWidth",
      220,
    );
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("Static SVG labels and their exported threads remain visible", async ({
  page,
}) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/label-");
  const file = dir + "/chart.html";
  const source =
    '<!doctype html><html><body><svg width="300" height="50"><text x="10" y="30">Svg label</text></svg></body></html>';
  try {
    fs.writeFileSync(file, source);
    const url = (
      await promisify(execFile)(process.execPath, [
        cli,
        "open",
        file,
        "--port",
        port,
        "--no-browser",
      ])
    ).stdout.trim();
    await page.goto(url);
    const frame = page.frameLocator("iframe"),
      label = frame.locator("svg text");
    const width = () => label.evaluate((n) => n.getComputedTextLength());
    const before = await width();
    expect(before).toBeGreaterThan(0);
    await select(page, frame, "Svg label");
    await page.locator("#pop").getByText("Highlight").click();
    await expect(page.locator("#H1")).toBeVisible();
    await page.locator("#export").click();
    await expect(frame.locator("svg + aside blockquote")).toHaveText(
      "Svg label",
    );
    await expect(frame.locator("aside")).toBeVisible();
    expect(await width()).toBe(before);
    await page.locator("#clean").click();
    await expect(frame.locator("aside")).toHaveCount(0);
    expect(fs.readFileSync(file, "utf8")).toBe(source);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test("Phone reading, scrolling a table and asking by touch", async ({
  browser,
}) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/phone-");
  const file = dir + "/a-long-report-filename-that-must-truncate-on-mobile.md";
  const source =
    "# Report\n\nThe first visit took six minutes.\n\n| Name | Total revenue | Change | Number of visits | Conversion rate |\n|---|---|---|---|---|\n| Morning | 345 | 5% | 54 | 11% |";
  fs.writeFileSync(file, source);
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [
      cli,
      "open",
      file,
      "--port",
      port,
      "--no-browser",
    ]);
    await page.goto(stdout.trim());
    const panel = page.locator("#margin"),
      table = page.locator("article table");
    await expect(table).toBeVisible();
    const confirmation = page.waitForEvent("dialog");
    const exportTap = page.locator("#export").tap();
    const dialog = await confirmation;
    expect(dialog.type()).toBe("confirm");
    await dialog.dismiss();
    await exportTap;
    expect(fs.existsSync(file + ".pre-export")).toBe(false);
    await expect(panel).toBeHidden();
    expect(
      await page.locator("article p").evaluate((p) => p.clientWidth),
    ).toBeGreaterThan(320);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(390);
    expect(
      await table.evaluate((t) => {
        t.scrollLeft = 80;
        return t.scrollLeft;
      }),
    ).toBeGreaterThan(0);
    // Emulate the native selection event after the touch has ended.
    const point = await page.locator("article p").evaluate((p) => {
      p.dispatchEvent(new TouchEvent("touchend", { bubbles: true }));
      const range = new Range();
      range.setStart(p.firstChild, 0);
      range.setEnd(p.firstChild, 15);
      getSelection().addRange(range);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + 5, y: rect.y + 5 };
    });
    await page.locator("#pop").getByText("Ask").tap();
    await page.locator("#pop textarea").fill("How long?");
    await page.getByText("Send", { exact: true }).tap();
    const card = page.locator("#Q1");
    await expect(card).toBeInViewport();
    execFileSync(process.execPath, ["scripts/fake-agent.mjs", file]);
    await expect(card.locator("strong")).toBeInViewport();
    await page.locator("#notes").tap();
    await expect(panel).toBeHidden();
    await page.touchscreen.tap(point.x, point.y);
    await expect(card).toBeInViewport();
    await card.getByRole("button", { name: "Delete" }).tap();
    await expect(card).toHaveCount(0);
    await expect(panel).toBeHidden();
    expect(fs.readFileSync(file, "utf8")).toBe(source);
  } finally {
    await page.close();
    fs.rmSync(dir, { recursive: true });
  }
});

test("CLI export preserves the open Markdown view and clean resumes annotation", async ({
  page,
  request,
}) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/export-");
  const file = dir + "/report.md";
  const source = "# 统计\n\n较试点前增长 25%。\n";
  const run = async (cmd, ...args) =>
    (
      await promisify(execFile)(process.execPath, [cli, cmd, file, ...args])
    ).stdout.trim();
  try {
    fs.writeFileSync(file, source);
    const url = new URL(await run("open", "--port", port, "--no-browser"));
    await page.addInitScript(() => {
      localStorage.language = "zh";
    });
    await page.goto(url.href);
    await expect(page.locator("article h1")).toBeVisible();
    await select(page, page, "较试点前增长 25%");
    await page.locator("#pop").getByText("提问").click();
    await page.locator("#pop textarea").fill("怎么算的？");
    await page.locator("#pop textarea").press("Enter");
    await expect(page.locator("#Q1")).toBeVisible();
    await select(page, page, "25%");
    await page.locator("#pop").getByText("高亮").click();
    await expect(page.locator("#H1")).toBeVisible();
    await run("export");
    const exported = fs.readFileSync(file, "utf8");
    expect(exported).toContain("{>>Q1");
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await expect(page.locator("#exported")).toContainText("清除导出");
      await expect(page.locator("#export")).toBeHidden();
      await expect(page.locator("article p")).toHaveText("较试点前增长 25%。");
      await expect(page.locator("#margin h3")).toHaveCount(0);
      await expect(page.locator("#Q1")).toContainText("怎么算的？");
      await expect(page.locator("#H1")).toBeVisible();
      await expect(page.locator("#margin button:visible")).toHaveCount(0);
      await expect
        .poll(() => page.evaluate(() => CSS.highlights.get("question")?.size))
        .toBe(1);
    }
    const res = await request.post(url.origin + "/change" + url.search, {
      headers: { Origin: url.origin, ...auth(url) },
      data: { action: "delete", id: "Q1" },
    });
    expect(res.status()).toBe(400);
    expect(fs.readFileSync(file, "utf8")).toBe(exported);
    await page.locator("#clean").click();
    await expect(page.locator("#exported")).toBeHidden();
    await expect(page.locator("#export")).toBeVisible();
    await expect(page.locator("#Q1 button").first()).toBeVisible();
    await select(page, page, "25%");
    await expect(page.locator("#pop").getByText("提问")).toBeVisible();
    expect(fs.readFileSync(file, "utf8")).toBe(source);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function openAnswer(page, { text, detail, sources }, remote = false) {
  const file = test.info().outputPath("report.md");
  fs.writeFileSync(file, "Rainfall rose this week.");
  await transaction(file, (data, _, doc) =>
    change(data, doc, {
      action: "ask",
      digest: data.documentHash,
      start: 0,
      end: 8,
      text: "**Why?**\n<em>How much?</em>",
    }),
  );
  await answer(file, [{ id: "Q1", text, detail, sources }], "Assistant");
  const sidecar = fs.readFileSync(file + ".annotations.json", "utf8");
  const { stdout } = await promisify(execFile)(process.execPath, [
    cli,
    "open",
    file,
    "--no-browser",
    "--port",
    port,
    "--host",
    "127.0.0.1",
    ...(remote ? ["--remote"] : []),
  ]);
  await page.goto(stdout.trim());
  if (page.viewportSize().width <= 740) await page.locator("#notes").click();
  const card = page.locator("#Q1");
  await card.locator("summary").click();
  await expect(card.locator("details")).toHaveAttribute("open", "");
  expect(fs.readFileSync(file + ".annotations.json", "utf8")).toEqual(sidecar);
  return card;
}

test("Long answers preserve Markdown, plain lines and local scrolling at phone and desktop widths", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const plain = "一、降水\n• 周一有雨\n• 周三有雨\n二、气温\n1.转凉\n2.回暖";
  const markdown = [
    "### Weekly totals",
    "First **paragraph** with `code`.\nSecond line.",
    "- North\n- South",
    "1. Check\n2. Record",
    "> Read the [notes](https://example.org/notes).",
    "| Station | Monday rainfall | Wednesday rainfall | Monthly cumulative rainfall |\n|---|---:|---:|---:|\n| West | 12 | 20 | 100 |",
    "~~~js\nconst total = " + "daily + ".repeat(14) + "0;\n~~~",
    plain,
  ].join("\n\n");
  const card = await openAnswer(page, {
    text: markdown,
    detail: markdown,
    sources: ["Table 2", "https://example.org/" + "long".repeat(40)],
  });
  const user = card.locator(".user-text");
  expect(await user.innerText()).toBe("**Why?**\n<em>How much?</em>");
  await expect(user.locator("strong,em")).toHaveCount(0);
  await expect(card.locator(".answer-body")).toHaveCount(2);
  for (const body of await card.locator(".answer-body").all()) {
    await expect(body.locator("h3")).toHaveText("Weekly totals");
    await expect(body.locator("strong")).toHaveText("paragraph");
    await expect(body.locator("p code")).toHaveText("code");
    await expect(body.locator("ul li")).toHaveText(["North", "South"]);
    await expect(body.locator("ol li")).toHaveText(["Check", "Record"]);
    await expect(body.locator("blockquote a")).toHaveAttribute(
      "href",
      "https://example.org/notes",
    );
    await expect(body.locator("blockquote a")).toHaveAttribute(
      "rel",
      "noopener noreferrer",
    );
    await expect(body.locator("table td")).toHaveCount(4);
    await expect(body.locator("pre code")).toContainText("const total");
    expect(await body.innerText()).toContain("with code.\nSecond line.");
    expect(await body.innerText()).toContain(plain);
  }
  await expect(card.locator(".source")).toHaveCount(2);
  await expect(card.locator(".source").first()).toHaveCSS("display", "block");
  await expect(card.locator(".source a")).toHaveAttribute("target", "_blank");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    for (const selector of ["body", "#margin", "#Q1", ".answer-body"]) {
      expect(
        await page
          .locator(selector)
          .evaluateAll((nodes) =>
            nodes.every((n) => n.scrollWidth <= n.clientWidth),
          ),
      ).toBe(true);
    }
    for (const box of await card.locator("table,pre").all()) {
      expect(
        await box.evaluate((n) => {
          n.scrollLeft = 40;
          return n.scrollLeft;
        }),
      ).toBeGreaterThan(0);
    }
  }
});

test("Both answer fields keep raw HTML inert and never request images even when the document allows HTTPS", async ({
  page,
}) => {
  const requests = [];
  await page.route("https://example.org/**", (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  const unsafe = [
    "<script>window.answerRan=true</script>",
    "<style>body { display:none }</style>",
    '<img src="https://example.org/photo" onerror="window.answerRan=true">',
    "<details open><summary>Raw</summary></details><mark>test</mark><br>",
    "[bad](javascript:alert(1))",
    "![chart](https://example.org/tracker.png)",
    "![<em>alt text</em>](https://example.org/image)",
    "[notes](https://example.org/notes)",
  ].join("\n\n");
  const card = await openAnswer(page, { text: unsafe, detail: unsafe }, true);
  await expect(page.locator("#remote")).toBeChecked();
  await expect(card.locator(".answer-body")).toHaveCount(2);
  for (const body of await card.locator(".answer-body").all()) {
    await expect(
      body.locator("img,script,style,details,mark,em,br,[onerror],[style]"),
    ).toHaveCount(0);
    await expect(body.locator("a")).toHaveCount(1);
    await expect(body.locator("a")).toHaveAttribute(
      "href",
      "https://example.org/notes",
    );
    await expect(body).toContainText("<script>");
    await expect(body).toContainText("<em>alt text</em>");
  }
  expect(await page.evaluate(() => window.answerRan)).toBeUndefined();
  expect(requests).toEqual([]);
});

test("Message avatars identify the reader, agent and follow-up without narrowing the phone answer", async ({
  page,
}) => {
  const card = await openAnswer(page, {
    text: "A short reply.",
    detail: "### Evidence\n\nTwo measurements.",
  });
  const reader = card.getByRole("img", { name: "Reader" });
  const bot = card.getByRole("img", { name: "Assistant", exact: true });
  await expect(reader).toHaveCount(1);
  await expect(bot).toHaveCount(1);
  await expect(card.locator(".message > small").last()).toContainText(
    "Assistant",
  );
  await expect(reader.locator("use")).toHaveAttribute(
    "href",
    "#icon-user-round",
  );
  await expect(bot.locator("use")).toHaveAttribute("href", "#icon-bot");
  await expect(card.getByRole("button", { name: "Delete" })).toBeVisible();
  const input = card.locator("textarea");
  await input.fill("Which day?\nAny rain?");
  await input.press("Enter");
  await expect(reader).toHaveCount(2);
  await expect(bot).toHaveCount(1);
  await expect(card.locator(".message")).toHaveCount(3);
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme });
    const fills = await card
      .locator(".avatar")
      .evaluateAll((nodes) =>
        nodes.map((node) => getComputedStyle(node).backgroundColor),
      );
    expect(fills[0]).toBe(fills[2]);
    expect(fills[0]).not.toBe(fills[1]);
  }
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await page.locator("#notes").click();
    const content = card.locator(".message-content");
    const bounds = await content.evaluateAll((nodes) =>
      nodes.map((n) => n.getBoundingClientRect().x),
    );
    expect(new Set(bounds).size).toBe(1);
    if (width === 390)
      expect((await content.first().boundingBox()).width).toBeGreaterThan(315);
  }
});

test("First tab served by an older listener still shows plain details and Delete", async ({
  page,
}) => {
  await page.route("**/unlock?*", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: (await response.text()).replace(/<svg[^]*?<\/svg>/, ""),
    });
  });
  await page.route("**/state?*", async (route) => {
    const response = await route.fetch(),
      json = await response.json();
    for (const item of json.items)
      for (const m of item.thread) delete m.detailHtml;
    await route.fulfill({ response, json });
  });
  const card = await openAnswer(page, {
    text: "Summary",
    detail: "<b>Plain detail</b>",
  });
  await expect(card.locator("details")).toContainText("<b>Plain detail</b>");
  await expect(card.locator(".delete")).toHaveText("Delete");
  await expect(card.locator(".avatar")).toHaveCount(0);
  await expect(card.locator("small").first()).toContainText("Reader");
});

test("Reply math stays bounded and footnotes stay inside their own answer", async ({
  page,
}) => {
  const text = "A note[^1] $\\rule{4000px}{4000px}$\n\n[^1]: Local note.";
  const card = await openAnswer(page, {
    text,
    detail: text,
    sources: ["  https://example.org/ "],
  });
  await expect(card.locator(".source a")).toHaveAttribute(
    "href",
    "https://example.org/",
  );
  const ids = await card
    .locator(".footnote-item")
    .evaluateAll((nodes) => nodes.map((n) => n.id));
  expect(new Set(ids).size).toBe(2);
  for (const [index, id] of ids.entries()) {
    const ref = card.locator(".footnote-ref a").nth(index);
    await expect(ref).toHaveAttribute("href", "#" + id);
    expect(await ref.getAttribute("target")).toBeNull();
  }
  expect(
    (await card.locator(".katex").first().boundingBox()).height,
  ).toBeLessThan(300);
});
