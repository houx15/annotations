import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fixtures, passage } from "../scenarios.mjs";
import { extract, anchorAt, relocate } from "../../annotations/lib/anchor.mjs";
for (const f of fixtures)
  test("4 mutations " + f, () => {
    const read = (s) => extract(s, f.endsWith("html") ? "html" : "markdown");
    let s = fs.readFileSync("tests/fixtures/" + f, "utf8"),
      doc = read(s),
      q = passage(f),
      i = doc.plain.indexOf(q),
      a = anchorAt(doc, i, i + q.length);
    const changed = q.replace("summary", "abstract").replace("摘要", "提要");
    for (const [before, after] of [
      ["<p>", "<p>Intro</p><p>"],
      ["# ", "Intro\n\n# "],
      ["six minutes", "two hours"],
      ["六分钟", "两小时"],
      [q, changed],
      [changed, ""],
    ]) {
      if (!s.includes(before)) continue;
      s = s.replace(before, after);
      doc = read(s);
      a = relocate(doc, a);
      if (!after) assert.equal(a.state, "orphaned");
      else {
        assert.notEqual(a.state, "orphaned");
        assert.equal(a.start, doc.plain.indexOf(s.includes(q) ? q : changed));
        assert.equal(a.quote, s.includes(q) ? q : changed);
      }
    }
  });

test("4 short replacements use unchanged context", () => {
  const old = extract(
    "Readers revisited the summary before making a decision.",
  );
  const a = anchorAt(old, 18, 29);
  assert.equal(a.quote, "the summary");
  const next = relocate(extract(old.plain.replace("summary", "abstract")), a);
  assert.equal(next.quote, "the abstract");
  assert.equal(next.state, "moved");
});
test("4 deleting one occurrence cannot transfer a question to its neighbour", () => {
  for (const [left, right, quote] of [
    [
      "The sample size is 1,200 in our survey.",
      "Elsewhere the sample size is 900 respondents.",
      "sample size is",
    ],
    [
      "We surveyed 1,200 respondents.",
      "There were 900 respondents.",
      "respondents",
    ],
    [
      "First group: 120 respondents joined.",
      "Second group: 400 respondents joined.",
      "respondents",
    ],
    ["The sample size is 1,200.", "The sample size is 900.", "sample size is"],
  ]) {
    for (const lead of ["", "# Study\n\n", "Some introductory notes.\n\n"]) {
      for (const reversed of [true, false]) {
        const doc = extract(
          lead + (reversed ? right + "\n\n" + left : left + "\n\n" + right),
        );
        const i = doc.plain.indexOf(left) + left.indexOf(quote);
        const a = anchorAt(doc, i, i + quote.length);
        const moved = extract("Inserted.\n\n" + lead + right + "\n\n" + left);
        assert.equal(
          relocate(moved, a).start,
          moved.plain.indexOf(left) + left.indexOf(quote),
        );
        assert.equal(
          relocate(extract(lead + right), a).state,
          "orphaned",
          JSON.stringify({ left, right, lead, reversed }),
        );
      }
    }
  }
});

import os from "node:os";
import {
  transaction,
  list,
  side,
  change,
  answer,
  read,
} from "../../annotations/lib/sidecar.mjs";
import { edit } from "../../annotations/lib/edit.mjs";
test("4 accepted and reverted splices preserve overlapping, nearby and repeated quotes", async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/splice-");
  t.after(() => fs.rmSync(dir, { recursive: true }));
  for (const ext of ["md", "html"])
    for (const replacement of [
      "abstract",
      "brief",
      "a much longer introduction",
      "概要",
    ]) {
      const f = dir + "/" + replacement + "." + ext;
      const original =
        "Readers revisited the summary before leaving. Readers revisited the appendix.";
      const source = ext === "md" ? original : "<p>" + original + "</p>";
      fs.writeFileSync(f, source);
      const quotes = [
        "Readers revisited the summary",
        "Readers revisited the summary",
        "the summary",
        "summary",
        "summary before",
        "before leaving",
        "Readers revisited",
      ];
      await transaction(f, (d, s, doc) => {
        for (const [i, q] of quotes.entries()) {
          const start =
            i === quotes.length - 1
              ? original.lastIndexOf(q)
              : original.indexOf(q);
          change(d, doc, {
            action: i === 3 ? "highlight" : "ask",
            start,
            end: start + q.length,
            text: "Why?",
            digest: d.documentHash,
          });
        }
      });
      await answer(
        f,
        [
          {
            id: "Q2",
            text: "Try this",
            suggestion: { old: "summary", new: replacement },
          },
        ],
        "Test",
      );
      for (const action of ["accept", "revert"]) {
        await transaction(f, (d, s, doc) =>
          edit(f, d, s, doc, {
            action,
            id: action === "accept" ? "Q2" : "E1",
            index: 1,
            digest: d.documentHash,
          }),
        );
        const expected =
          action === "accept"
            ? original.replace("summary", replacement)
            : original;
        const items = read(f).items;
        for (const [i, q] of quotes.entries()) {
          const a = items[i].anchor;
          const next =
            action === "accept" ? q.replace("summary", replacement) : q;
          assert.notEqual(a.state, "orphaned");
          assert.equal(a.quote, next);
          assert.equal(
            a.start,
            i === quotes.length - 1
              ? expected.lastIndexOf(next)
              : expected.indexOf(next),
          );
          assert.equal(expected.slice(a.start, a.end), next);
        }
      }
    }
});

test("4 list migrates a v1 sidecar without repeated after nearby edits", async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/legacy-");
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = dir + "/zh-plan.md";
  const source = fs
    .readFileSync("tests/fixtures/zh-plan.md", "utf8")
    .replace("只统计", "统计全部");
  fs.writeFileSync(file, source);
  const quote = "读者在做出决定之前会再次查看摘要";
  await transaction(file, (data, _, doc) => {
    const start = doc().plain.indexOf(quote);
    change(data, doc, {
      action: "ask",
      start,
      end: start + quote.length,
      text: "为什么？",
      digest: data.documentHash,
    });
  });
  const legacy = read(file);
  delete legacy.items[0].anchor.repeated;
  fs.writeFileSync(side(file), JSON.stringify(legacy));
  const changed = source.replace("六分钟", "七分钟").replace("全部", "所有");
  fs.writeFileSync(file, changed);
  const [q] = (await list(file)).items;
  assert.equal(q.anchor.state, "anchored");
  assert.equal(q.quote, quote);
  assert.equal(q.anchor.start, extract(changed).plain.indexOf(quote));
  const saved = read(file).items[0];
  assert.equal(saved.anchor.repeated, false);
  assert.deepEqual(saved.thread, legacy.items[0].thread);
  assert.equal(fs.readFileSync(file, "utf8"), changed);
});

test("4 repeated quotes at their offset survive a change on either side", () => {
  for (const quote of ["Table 2", "the effect", "p < 0.05", "表二"]) {
    const source = `In ${quote} the gap is 4 points. ${quote} also shows the totals.`;
    const doc = extract(source);
    const start = doc.plain.indexOf(quote);
    const a = anchorAt(doc, start, start + quote.length);
    for (const changed of [
      source.replace("gap", "difference"),
      source.replace("In ", "At "),
    ]) {
      const next = relocate(extract(changed), a);
      assert.equal(next.state, "anchored", changed);
      assert.equal(next.start, start);
    }
    assert.equal(
      relocate(
        extract(
          source.replace("In ", "At ").replace("the gap", "another result"),
        ),
        a,
      ).state,
      "orphaned",
    );
  }
});

test("4 deleting one of three matching phrases does not transfer to the next at the same offset", () => {
  const rest = "The sample size is 900.\n\nThe sample size is 700.";
  const doc = extract("The sample size is 1,200.\n\n" + rest);
  const a = anchorAt(doc, 4, 18);
  assert.equal(a.quote, "sample size is");
  assert.equal(relocate(extract(rest), a).state, "orphaned");
});

test("4 opening a legacy sidecar before a deletion records the duplicate count", async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/legacy-duplicate-");
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = dir + "/study.md";
  const remaining = "The sample size is 900.\n\nThe sample size is 700.";
  fs.writeFileSync(file, "The sample size is 1,200.\n\n" + remaining);
  await transaction(file, (data, _, doc) =>
    change(data, doc, {
      action: "ask",
      start: 4,
      end: 18,
      text: "Which sample?",
      digest: data.documentHash,
    }),
  );
  const legacy = read(file);
  delete legacy.items[0].anchor.repeated;
  delete legacy.items[0].anchor.occurrences;
  fs.writeFileSync(side(file), JSON.stringify(legacy));
  await list(file);
  assert.equal(read(file).items[0].anchor.occurrences, 3);
  fs.writeFileSync(file, remaining);
  assert.equal((await list(file)).items[0].anchor.state, "orphaned");
});
