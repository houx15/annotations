import test from "node:test";
import assert from "node:assert/strict";
import { transaction, read } from "../../annotations/lib/sidecar.mjs";
import { edit } from "../../annotations/lib/edit.mjs";
import fs from "node:fs";
import os from "node:os";
test("8 HTML refuses duplicates and preserves encoded bytes on revert", async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/anno-"),
    f = dir + "/r.html";
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const source = "<p>A &amp; B</p><p>A</p>";
  fs.writeFileSync(f, source);
  const run = (p) =>
    transaction(f, (d, s, doc) =>
      edit(f, d, s, doc, {
        digest: d.documentHash,
        action: "edit",
        start: 0,
        text: "<C>",
        ...p,
      }),
    );
  await assert.rejects(run({ end: 1 }), /uniquely/);
  await run({ end: 5 });
  assert.equal(fs.readFileSync(f, "utf8"), "<p>&lt;C&gt;</p><p>A</p>");
  await run({ action: "revert", id: "E1" });
  assert.equal(fs.readFileSync(f, "utf8"), source);
  const digest = read(f).documentHash;
  fs.appendFileSync(f, "!");
  await assert.rejects(run({ digest, end: 5 }), /file changed/);
});

import { answer, change } from "../../annotations/lib/sidecar.mjs";
test("7 refuse suggestions crossing formatting or matching ambiguous HTML before closing a question", async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/checks-");
  t.after(() => fs.rmSync(dir, { recursive: true }));
  for (const [name, source, q, reason] of [
    [
      "r.md",
      "A **second reading** of the [methods](#methods).",
      "second reading of the methods",
      /formatting/,
    ],
    ["r.html", "<p>Repeat</p><p>Repeat</p>", "Repeat", /uniquely/],
  ]) {
    const f = dir + "/" + name;
    fs.writeFileSync(f, source);
    await transaction(f, (d, s, doc) => {
      const start = doc().plain.indexOf(q);
      change(d, doc, {
        action: "ask",
        start,
        end: start + q.length,
        digest: d.documentHash,
        text: "Improve?",
      });
    });
    const reply = {
      id: "Q1",
      text: "Try this",
      suggestion: { old: q, new: "Other" },
    };
    assert.match((await answer(f, [reply], "Agent")).refused[0].reason, reason);
    assert.equal(read(f).items[0].status, "open");
    assert.throws(
      () => answer(f, [{ ...reply, sources: "bad" }], "Agent"),
      /array of strings/,
    );
  }
});

test("8 direct block edits and reverts keep narrow sibling anchors", async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/block-"),
    file = dir + "/report.md";
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const original = "Readers revisited the summary before leaving.";
  fs.writeFileSync(file, original);
  await transaction(file, (d, s, doc) => {
    for (const q of ["Readers", "the summary", "summary", "before leaving"]) {
      const start = s.indexOf(q);
      change(d, doc, {
        action: "ask",
        start,
        end: start + q.length,
        digest: d.documentHash,
        text: "Why?",
      });
    }
  });
  for (const action of ["edit", "revert"]) {
    await transaction(file, (d, s, doc) =>
      edit(file, d, s, doc, {
        id: action === "revert" ? "E1" : undefined,
        action,
        start: 18,
        end: 29,
        digest: d.documentHash,
        before: original,
        text: original.replace("summary", "abstract"),
      }),
    );
    const word = action === "edit" ? "abstract" : "summary";
    assert.deepEqual(
      read(file)
        .items.slice(0, 4)
        .map((i) => i.anchor.quote),
      ["Readers", "the " + word, word, "before leaving"],
    );
  }
});
