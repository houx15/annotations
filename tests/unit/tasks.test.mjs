import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { taskBoard } from "../../annotations/reader/tasks.mjs";
import { resolveResults } from "../../annotations/reader/results.mjs";
import {
  transaction,
  change,
  answer,
  read,
  side,
  hash,
} from "../../annotations/lib/sidecar.mjs";

function fixture(t) {
  const home = process.env.HOME;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tasks-")));
  process.env.HOME = dir;
  t.after(() => {
    process.env.HOME = home;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "Field notes #2 & 进度.md");
  const source = "Water rose by six inches.";
  fs.writeFileSync(file, source);
  const reader = taskBoard();
  const ask = (text = "Write a report", board = reader, reply = false) =>
    transaction(file, (data, _, doc) => {
      const item = change(data, doc, {
        action: reply ? "reply" : "ask",
        id: "Q1",
        digest: data.documentHash,
        text,
        start: 0,
        end: 5,
      });
      board?.mark(file, item);
      return item.thread.at(-1).requestId;
    });
  const current = () => read(file).items[0].thread[1].task;
  const call = (op, id, fields = {}) =>
    reader.command({ file, op, id, agent: "Agent", ...fields });
  const take = async (options = {}) =>
    call("take", await ask(), {
      plan: "I will compare the counts.",
      ...options,
    });
  const decide = (action, task = current()) =>
    transaction(file, (data) =>
      reader.decide(file, data, {
        action,
        taskId: task.id,
        revision: task.revision,
        digest: data.documentHash,
      }),
    );
  const finish = (token, title = "Morning & Evening #1") =>
    call("finish", token, {
      title,
      summary: "Two observations",
      markdown: "# Notes\n\nA summary.",
    });
  return {
    file,
    dir,
    ask,
    call,
    take,
    current,
    decide,
    finish,
    reader,
    source,
  };
}
test("Only the receiving Reader can turn a new, unchanged question or follow-up into work", async (t) => {
  const { file, reader, call, ask } = fixture(t);
  const prepared = await ask("Write a document", null);
  assert.equal(prepared, undefined);
  await transaction(file, (d) => (d.items[0].thread[0].requestId = "prepared"));
  assert.deepEqual((await call("list")).requests, []);
  await assert.rejects(call("take", "prepared", { plan: "A plan" }), /changed/);
  assert.deepEqual(
    (await answer(file, [{ id: "Q1", text: "Please ask again." }], "Agent"))
      .answered,
    ["Q1"],
  );
  const id = await ask("Write the summary", reader, true);
  const other = taskBoard();
  await assert.rejects(
    other.command({ op: "take", file, id, agent: "Agent", plan: "A plan" }),
    /changed/,
  );
  const copy = file + ".md";
  fs.copyFileSync(file, copy);
  fs.copyFileSync(side(file), side(copy));
  await assert.rejects(
    reader.command({
      op: "take",
      file: copy,
      id,
      agent: "Agent",
      plan: "A plan",
    }),
    /changed/,
  );
  assert.equal((await call("list")).requests[0].requestId, id);
  await transaction(
    file,
    (d) => (d.items[0].thread.at(-1).text = "New command"),
  );
  await assert.rejects(call("take", id, { plan: "A plan" }), /changed/);
  assert.deepEqual((await call("list")).requests, []);
});
test("An exclusive claim, real steps and a follow-up while working", async (t) => {
  const { file, reader, call, ask, current } = fixture(t);
  const id = await ask();
  const claims = await Promise.allSettled(
    ["A", "B"].map((agent) => call("take", id, { plan: "Compare", agent })),
  );
  assert.equal(claims.filter((c) => c.status === "fulfilled").length, 1);
  const { token } = claims.find((c) => c.value).value;
  assert(!fs.readFileSync(side(file), "utf8").includes(token));
  await call("step", token, { step: "Reading table 2" });
  assert.equal(current().step, "Reading table 2");
  await ask("Why?", reader, true);
  await call("finish", token, { summary: "The total rose." });
  assert.equal(current().state, "done");
  assert.equal(read(file).items[0].status, "open");
  await assert.rejects(call("step", token, { step: "Late" }), /changed/);
});
test("Approving binds the exact action, price, message and source through claim", async (t) => {
  const { file, call, take, decide, current, source } = fixture(t);
  const offer = await take({ cost: "$2" });
  assert.equal(offer.state, "approval");
  assert.equal(offer.token, undefined);
  await assert.rejects(call("claim", offer.taskId), /changed/);
  const old = current();
  await transaction(file, (d) => (d.items[0].thread[1].task.cost = "$5"));
  await assert.rejects(decide("approve", old), /changed/);
  await transaction(file, (d) => (d.items[0].thread[1].task = old));
  fs.writeFileSync(file, source + " Changed.");
  await assert.rejects(decide("approve", old), /changed/);
  fs.writeFileSync(file, source);
  await decide("approve", old);
  await assert.rejects(decide("approve", old), /changed/);
  assert.equal((await call("list")).ready[0].cost, "$2");
  fs.writeFileSync(file, source + " Changed.");
  await assert.rejects(call("claim", old.id), /changed/);
  fs.writeFileSync(file, source);
  const claims = await Promise.allSettled([
    call("claim", old.id),
    call("claim", old.id),
  ]);
  assert.equal(claims.filter((c) => c.value).length, 1);
  const { token } = claims.find((c) => c.value).value;
  await call("confirm", token, { plan: "Use a different table", cost: "$4" });
  await assert.rejects(decide("approve", old), /changed/);
  await assert.rejects(
    call("finish", token, { summary: "Too early" }),
    /changed/,
  );
  await decide("decline");
  assert.equal(current().state, "cancelled");
  await assert.rejects(call("claim", old.id), /changed/);
});
test("A silent agent may finish late until retry invalidates its attempt", async (t) => {
  const { reader, file, call, take, decide, current, finish } = fixture(t);
  const original = Date.now;
  t.after(() => {
    Date.now = original;
  });
  const { token, taskId } = await take();
  await assert.rejects(decide("retry"), /changed/);
  Date.now = () => original() + 16 * 60000;
  const item = read(file).items[0];
  assert.equal(reader.view(file, item, item.thread[1]).state, "quiet");
  await decide("retry");
  await assert.rejects(finish(token), /changed/);
  assert.equal(current().state, "ready");
  const second = await call("claim", taskId);
  await call("fail", second.token, { summary: "Table not found" });
  assert.equal(current().state, "failed");
  await decide("retry");
  const third = await call("claim", taskId);
  await assert.rejects(finish(second.token), /changed/);
  await finish(third.token);
  assert.equal(current().state, "done");
});
test("Late work succeeds with no retry and a retry of paid work always asks again", async (t) => {
  const { take, call, decide, current } = fixture(t);
  const original = Date.now;
  t.after(() => {
    Date.now = original;
  });
  const { taskId } = await take({ cost: "$2" });
  await decide("approve");
  const { token } = await call("claim", taskId);
  await call("fail", token, { summary: "Network unavailable." });
  await decide("retry");
  assert.equal(current().state, "approval");
  await decide("approve");
  const next = await call("claim", taskId);
  Date.now = () => original() + 16 * 60000;
  await call("finish", next.token, { summary: "Recovered." });
  assert.equal(current().state, "done");
});
test("Markdown results stay adjacent, use exclusive names and never use a supplied path", async (t) => {
  const { file, dir, take, finish, current } = fixture(t);
  const { token } = await take();
  const notes = path.join(dir, "Field notes #2 & 进度-notes");
  for (const title of [
    "..",
    "../../report",
    "a/b",
    "a\\b",
    "file:report",
    ".hidden",
    "x\0y",
    "a\nb",
    "..／outside",
    "x".repeat(200),
  ]) {
    await assert.rejects(finish(token, title), /short|title/);
  }
  fs.symlinkSync(dir, notes);
  await assert.rejects(finish(token), /directory/);
  fs.unlinkSync(notes);
  fs.mkdirSync(notes);
  fs.writeFileSync(path.join(notes, "Météo #1.md"), "keep");
  fs.symlinkSync(file, path.join(notes, "Météo #1-2.md"));
  fs.writeFileSync(
    path.join(notes, "Météo #1-3.md.annotations.json"),
    "unrelated",
  );
  await finish(token, "Météo #1");
  const { result } = current();
  assert.equal(result.name, "Météo #1-4.md");
  assert.equal(
    fs.readFileSync(path.join(notes, "Météo #1.md"), "utf8"),
    "keep",
  );
  const child = resolveResults(file, [result.id]);
  assert.equal(child.origin.id, "Q1");
  assert.equal(child.origin.quote, "Water");
  assert.equal(child.file, path.join(notes, result.name));
});
test("A card refuses fabricated targets, modified content, replacement files and links", async (t) => {
  const { file, dir, take, finish, current } = fixture(t);
  await finish((await take()).token);
  const { result } = current(),
    ids = [result.id];
  const child = resolveResults(file, ids).file;
  const contents = fs.readFileSync(child);
  const sibling = path.join(path.dirname(child), "Sibling.md");
  fs.writeFileSync(sibling, "Never open this");
  for (const name of [
    "Sibling.md",
    "../elsewhere.md",
    "https://example.org/",
  ]) {
    await transaction(
      file,
      (d) => (d.items[0].thread[1].task.result.name = name),
    );
    assert.throws(() => resolveResults(file, ids));
  }
  await transaction(file, (d) => (d.items[0].thread[1].task.result = result));
  const link = path.join(dir, "link.md");
  fs.linkSync(child, link);
  assert.throws(() => resolveResults(file, ids));
  fs.unlinkSync(link);
  fs.writeFileSync(child, "Replaced");
  assert.throws(() => resolveResults(file, ids));
  await transaction(
    file,
    (d) => (d.items[0].thread[1].task.result.digest = hash("Replaced")),
  );
  assert.throws(() => resolveResults(file, ids));
  await transaction(file, (d) => (d.items[0].thread[1].task.result = result));
  fs.renameSync(child, link);
  fs.writeFileSync(child, contents);
  assert.throws(() => resolveResults(file, ids));
  fs.unlinkSync(child);
  fs.symlinkSync(sibling, child);
  assert.throws(() => resolveResults(file, ids));
  assert.throws(() => resolveResults(file, ["../Sibling.md"]));
});

test("A follow-up about a different scope invalidates an outstanding approval", async (t) => {
  const { reader, ask, decide, take } = fixture(t);
  await take({ cost: "$4" });
  await ask("Wait, use the free table instead", reader, true);
  await assert.rejects(decide("approve"), /changed/);
  await decide("decline");
});
