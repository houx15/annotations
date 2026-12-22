import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  transaction,
  change,
  read,
  side,
  answer,
} from "../../annotations/lib/sidecar.mjs";
function setup(t) {
  const dir = fs.mkdtempSync(os.tmpdir() + "/anno-"),
    file = dir + "/a.md";
  t.after(() => fs.rmSync(dir, { recursive: true }));
  fs.writeFileSync(file, "Hello world");
  return {
    file,
    ask: (text = "Why?", action = "ask") =>
      transaction(file, (d, s, doc) =>
        change(d, doc, {
          action,
          id: "Q1",
          digest: d.documentHash,
          start: 0,
          end: 5,
          text,
        }),
      ),
    cli: async (cmd, ...args) =>
      JSON.parse(
        (
          await promisify(execFile)(process.execPath, [
            "annotations/bin/annotations.mjs",
            cmd,
            file,
            ...args,
          ])
        ).stdout,
      ),
  };
}
test("5 and 6 answers and follow-up", async (t) => {
  const { file, ask, cli } = setup(t);
  await ask();
  for (const n of [1, 3]) {
    assert.equal((await cli("list", "--json")).items[0].thread.length, n);
    execFileSync(process.execPath, ["scripts/fake-agent.mjs", side(file)]);
    assert.equal((await cli("stats")).answered, 1);
    assert.equal(read(file).items[0].thread.length, n + 1);
    assert.equal(fs.readFileSync(file, "utf8"), "Hello world");
    assert.equal(
      (await answer(file, [{ id: "Q1", text: "More" }], "Agent")).refused
        .length,
      1,
    );
    if (n === 1) await ask("How?", "reply");
  }
});
test("9 concurrent writes", async (t) => {
  const { file, ask, cli } = setup(t);
  for (let i = 0; i < 25; i++) await ask();
  const start = Date.now();
  await Promise.all(
    Array.from({ length: 25 }, async (_, i) => {
      const path = file + i;
      fs.writeFileSync(
        path,
        JSON.stringify([{ id: "Q" + (i + 1), text: "OK" }]),
      );
      await Promise.all([cli("answer", path), ask()]);
    }),
  );
  const { items } = read(file);
  assert.equal(items.length, 50);
  assert.equal(items.flatMap((i) => i.thread).length, 75);
  assert.ok(Date.now() - start < 5000);
});
test("10 watch heartbeat and settle", async (t) => {
  const { file, ask, cli } = setup(t);
  const result = cli("wait", "--timeout", "5");
  await delay(300);
  assert.equal(read(file).watch.agent, "Agent");
  const start = Date.now();
  await ask();
  assert.equal((await result).items.length, 1);
  assert.ok(Date.now() - start >= 2000 && Date.now() - start < 3000);
  assert.equal(read(file).watch, null);
});

test("answer accepts a JSON batch on stdin without creating an answers file", async (t) => {
  const { file, ask } = setup(t);
  await ask();
  const result = execFileSync(
    process.execPath,
    [
      path.resolve("annotations/bin/annotations.mjs"),
      "answer",
      file,
      "-",
      "--agent",
      "Test Agent",
    ],
    {
      cwd: path.dirname(file),
      input: JSON.stringify([{ id: "Q1", text: "回答 $HOME" }]),
      encoding: "utf8",
    },
  );
  assert.deepEqual(JSON.parse(result), { answered: ["Q1"], refused: [] });
  const reply = read(file).items[0].thread.at(-1);
  assert.equal(reply.agent, "Test Agent");
  assert.equal(reply.text, "回答 $HOME");
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), [
    "a.md",
    "a.md.annotations.json",
  ]);
  assert.equal(fs.readFileSync(file, "utf8"), "Hello world");
});
