import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import {
  transaction,
  change,
  answer,
  list,
} from "../../annotations/lib/sidecar.mjs";
import { transfer } from "../../annotations/lib/export.mjs";
for (const [ext, source] of [
  ["md", "A plain sample.\r\n"],
  [
    "html",
    "<!DOCTYPE html><html><head></head><body><p>A <b>plain</b> sample.</p></body></html>",
  ],
])
  test("11 export " + ext, async (t) => {
    const dir = fs.mkdtempSync(os.tmpdir() + "/anno-"),
      f = dir + "/r." + ext;
    t.after(() => fs.rmSync(dir, { recursive: true }));
    fs.writeFileSync(f, source);
    await transaction(f, (d, s, doc) =>
      change(d, doc, {
        action: "ask",
        digest: d.documentHash,
        start: 2,
        end: 14,
        text: "Which?",
      }),
    );
    await answer(
      f,
      [
        {
          id: "Q1",
          text: "This one.",
          detail: "See table",
          suggestion: { old: "plain", new: "simple" },
        },
      ],
      "Codex",
    );
    for (const suffix of ["", "External edit"]) {
      await transfer(f, "export");
      const out = fs.readFileSync(f, "utf8");
      assert.match(
        out,
        ext === "md"
          ? /\{==plain sample==\}\{>>Q1 .*\{>>Suggest: plain → simple<<\}/
          : /<mark .*?>plain<\/mark><\/b> <mark .*?>sample<\/mark>/,
      );
      if (ext === "md") {
        // Removing non-edit annotations must leave exactly one source phrase.
        assert.doesNotMatch(out, /\{~~/);
        assert.equal(
          out
            .split(/\r?\n/, 1)[0]
            .replace(/\{>>.*?<<\}/g, "")
            .replace(/\{==(.*?)==\}/g, "$1"),
          "A plain sample.",
        );
      }
      fs.appendFileSync(f, suffix);
      await transfer(f, "clean");
      assert.equal(fs.readFileSync(f, "utf8"), source + suffix);
    }
  });

import { extract } from "../../annotations/lib/anchor.mjs";
import { parse } from "../../annotations/reader/vendor/libraries.mjs";
import { fixtures } from "../scenarios.mjs";
for (const name of fixtures)
  test(
    "11 preserve parsed block structure and escape messages " + name,
    async (t) => {
      const dir = fs.mkdtempSync(os.tmpdir() + "/blocks-"),
        file = dir + "/" + name;
      t.after(() => fs.rmSync(dir, { recursive: true }));
      const html = name.endsWith("html"),
        type = html ? "html" : "markdown";
      const original = fs.readFileSync("tests/fixtures/" + name, "utf8");
      const source =
        original +
        (html
          ? ""
          : "\n\n1. Alpha in list\n2. Beta in list\n\n    End of list.\n\nRegular.\n\n    indented code\n");
      fs.writeFileSync(file, source);
      const quotes = html
        ? ["Morning", "Period", "54 visits"]
        : ["Alpha in list", "Beta in list", "indented code"];
      if (name === "en-report.md")
        quotes.push(
          "const visits",
          "const visits = 54",
          "Morning",
          "Group",
          "Check totals",
          "Extend the sample",
          "\\bar{x}",
        );
      if (name === "zh-plan.md") quotes.push("核对借阅记录");
      await transaction(file, (d, s, doc) => {
        for (const q of quotes) {
          const start = doc().plain.indexOf(q);
          assert.ok(start >= 0, q);
          change(d, doc, {
            action: "ask",
            digest: d.documentHash,
            start,
            end: start + q.length,
            text: "Which?",
          });
        }
      });
      const unsafe = "<img src=x onerror=alert(1)> <script>alert(2)</script>";
      await answer(
        file,
        quotes.map((_, i) => ({
          id: "Q" + (i + 1),
          text: unsafe,
          detail: "Details " + unsafe,
        })),
        "Test",
      );
      await transfer(file, "export");
      const out = fs.readFileSync(file, "utf8");
      assert.ok(!out.includes(unsafe));
      assert.ok(out.includes("&lt;script&gt;"));
      const rendered = extract(out, type).html;
      // Compare the actual parsed elements, including all rows, code and list
      // children. Source locations also detect invalid markup foster-parented
      // by an HTML parser out of a table.
      function blocks(s) {
        const result = [];
        function visit(node) {
          if (
            ["table", "pre", "ul", "ol", "dl"].includes(node.tagName) ||
            node.attrs?.some((a) => a.value === "katex-block")
          ) {
            const { startOffset, endOffset } = node.sourceCodeLocation;
            result.push(
              s
                .slice(startOffset, endOffset)
                .replace(/ data-lines="[^"]*"/g, ""),
            );
          }
          node.childNodes?.forEach(visit);
        }
        visit(parse(s, { sourceCodeLocationInfo: true }));
        return result;
      }
      assert.deepEqual(blocks(rendered), blocks(extract(source, type).html));
      if (html) {
        assert.ok(out.indexOf("<aside") > out.indexOf("</table>"));
        assert.equal((out.match(/<aside/g) || []).length, quotes.length);
      } else
        for (let i = 1; i <= quotes.length; i++)
          assert.ok(out.includes("**A" + i + " detail**"));
      await transfer(file, "clean");
      assert.equal(fs.readFileSync(file, "utf8"), source);
    },
  );

test("11 keep SVG and MathML intact and quote their labels in HTML threads", async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/svg-");
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = dir + "/chart.html";
  const svg = '<svg><text y="20"><tspan>Svg label</tspan></text></svg>';
  const math = "<math><mi>Delta</mi></math>";
  const source =
    "<html><body>" + svg + "<p>See " + math + " here.</p></body></html>";
  fs.writeFileSync(file, source);
  await transaction(file, (data, _, doc) => {
    for (const quote of ["Svg label", "Delta"]) {
      const start = doc().plain.indexOf(quote);
      change(data, doc, {
        action: "ask",
        start,
        end: start + quote.length,
        text: "Why?",
        digest: data.documentHash,
      });
    }
  });
  await transfer(file, "export");
  const out = fs.readFileSync(file, "utf8");
  assert.ok(out.includes(svg + "<aside"));
  assert.ok(out.includes("<p>See " + math + " here.</p><aside"));
  assert.match(out, /<blockquote>Svg label<\/blockquote>/);
  assert.match(out, /<blockquote>Delta<\/blockquote>/);
  await transfer(file, "clean");
  assert.equal(fs.readFileSync(file, "utf8"), source);
});

test("Markdown export keeps original anchors and context, including older exports", async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/export-");
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = dir + "/report.md";
  const source = "# Weekly visits\n\n较试点前增长 25%。\n\n`{==literal==}`\n";
  fs.writeFileSync(file, source);
  await transaction(file, (data, _, doc) => {
    const start = doc().plain.indexOf("较试点前增长");
    for (const action of ["ask", "highlight"])
      change(data, doc, {
        action,
        digest: data.documentHash,
        start,
        end: start + 9,
        text: "为什么？",
      });
  });
  await answer(file, [{ id: "Q1", text: "答案", detail: "详情" }], "Agent");
  const original = await list(file, true);
  await transfer(file, "export");
  const exported = fs.readFileSync(file, "utf8");
  assert.match(exported, /\{>>Q1/);
  assert.deepEqual(await list(file, true), original);
  await transaction(file, (data, view) => {
    assert.equal(view, source);
    // Simulate old sessions that saved orphaned anchors after exporting.
    for (const item of data.items)
      item.anchor = { ...item.anchor, state: "orphaned" };
  });
  assert.deepEqual(await list(file, true), original);
  assert.equal(fs.readFileSync(file, "utf8"), exported);
  fs.appendFileSync(file, "New line\n");
  await transaction(file, (_, view) =>
    assert.equal(view, exported + "New line\n"),
  );
  await transfer(file, "clean");
  assert.equal(fs.readFileSync(file, "utf8"), source + "New line\n");
});

test("Multi-paragraph details stay inside export markers without changing surrounding blocks", async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/details-");
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = dir + "/observations.md";
  const source =
    [
      "- First row\n- Second row",
      "| Site | Sum |\n| --- | --- |\n| West | 42 |",
      "~~~js\nconst visits = 42;\n~~~",
      "A short note.",
    ].join("\n\n") + "\n";
  fs.writeFileSync(file, source);
  const detail = [
    "Opening paragraph.\nNext line.",
    "## Details",
    "1. Count\n2. Compare",
    "| Site | Sum |\n| --- | --- |\n| West | 42 |",
    "~~~\nconst example = 1;\n~~~",
    "Literal <<} and {>> markers.\n![chart](https://example.org/chart.png)",
    "Control\0character.",
    "Final paragraph.",
  ].join("\n\n");
  const ids = await transaction(file, (data, _, doc) =>
    ["First row", "West", "const visits", "short note"].map((quote) => {
      const start = doc().plain.indexOf(quote);
      return change(data, doc, {
        action: "ask",
        text: "Why?",
        digest: data.documentHash,
        start,
        end: start + quote.length,
      }).id;
    }),
  );
  await answer(
    file,
    ids.map((id) => ({ id, text: "See the counts.", detail })),
    "Assistant",
  );
  await transfer(file, "export");
  const marked = fs.readFileSync(file, "utf8");
  const comments = marked.match(/\{>>\*\*A\d+ detail\*\* .*?<<\}/g);
  assert.equal(comments.length, ids.length);
  for (const comment of comments) {
    assert.match(
      comment,
      /Opening paragraph\.<br>Next line\.<br><br>## Details/,
    );
    assert.ok(!comment.includes("\0"));
    assert.match(comment, /Final paragraph\.<<\}$/);
  }
  const html = extract(marked).html;
  assert.doesNotMatch(html, /<img/);
  for (const tag of ["ul", "table", "pre"]) {
    const blocks = (s) =>
      s
        .replace(/ data-lines="[^"]*"/g, "")
        .match(new RegExp("<" + tag + ">[\\s\\S]*?</" + tag + ">", "g"));
    assert.deepEqual(blocks(html), blocks(extract(source).html));
  }
  await transfer(file, "clean");
  assert.equal(fs.readFileSync(file, "utf8"), source);
  assert.equal((await list(file, true)).items[0].thread[1].detail, detail);
});
