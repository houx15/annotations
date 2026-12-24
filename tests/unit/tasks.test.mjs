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
  const prevState = process.env.ANNOTATIONS_STATE_DIR;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tasks-")));
  process.env.HOME = dir;
  process.env.ANNOTATIONS_STATE_DIR = path.join(
    dir,
    ".local/share/annotations",
  );
  t.after(() => {
    process.env.HOME = home;
    if (prevState === undefined) delete process.env.ANNOTATIONS_STATE_DIR;
    else process.env.ANNOTATIONS_STATE_DIR = prevState;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "Field notes #2 & 进度.md");
  const source = "Water rose by six inches.";
  fs.writeFileSync(file, source);
  const reader = taskBoard();
  const ask = (text = "Write a report", board = reader, reply = false) =>
    transaction(file, (data, _, doc, disk, afterSave) => {
      const item = change(data, doc, {
        action: reply ? "reply" : "ask",
        id: "Q1",
        digest: data.documentHash,
        text,
        start: 0,
        end: 5,
      });
      board?.mark(file, item, undefined, afterSave);
      return item.thread.at(-1).requestId;
    });
  const current = () => read(file).items[0].thread.find((m) => m.task).task;
  const call = (op, id, fields = {}) =>
    reader.command({ file, op, id, agent: "Agent", ...fields });
  const take = async (options = {}) =>
    call("take", await ask(), {
      plan: "I will compare the counts.",
      ...options,
    });
  const decide = (action, task = current()) =>
    transaction(file, (data, source, doc, disk, afterSave) =>
      reader.decide(
        file,
        data,
        {
          action,
          taskId: task.id,
          revision: task.revision,
          digest: data.documentHash,
        },
        afterSave,
      ),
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
  await assert.rejects(
    call("take", "prepared", { plan: "A plan" }),
    /Unknown request ID/,
  );
  assert.deepEqual(
    (await answer(file, [{ id: "Q1", text: "Please ask again." }], "Agent"))
      .answered,
    ["Q1"],
  );
  const id = await ask("Write the summary", reader, true);
  const other = taskBoard();
  await assert.rejects(
    other.command({ op: "take", file, id, agent: "Agent", plan: "A plan" }),
    /Unknown request ID/,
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
test("A card follows edits and atomic replacement but refuses fabricated targets and links", async (t) => {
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
  assert.equal(resolveResults(file, ids).file, child);
  await transaction(
    file,
    (d) => (d.items[0].thread[1].task.result.digest = hash("Replaced")),
  );
  assert.throws(() => resolveResults(file, ids));
  await transaction(file, (d) => (d.items[0].thread[1].task.result = result));
  fs.renameSync(child, link);
  fs.writeFileSync(child, contents);
  assert.equal(resolveResults(file, ids).file, child);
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

test("A verified clarification retains the request and Chinese punctuation in the title", async (t) => {
  const { reader, file, ask, call, finish, current } = fixture(t);
  await ask("请写一份值班建议");
  await answer(file, [{ id: "Q1", text: "要覆盖哪几周？" }], "Agent");
  const id = await ask("最近两周", reader, true);
  assert.deepEqual((await call("list")).requests[0].messages, [
    "请写一份值班建议",
    "最近两周",
  ]);
  const { token } = await call("take", id, { plan: "整理排班" });
  assert.equal(reader.pending(), true);
  await finish(token, "值班建议：周末要不要加人？");
  assert.equal(reader.pending(), false);
  assert.ok(fs.existsSync(resolveResults(file, [current().result.id]).file));
});
test("An approved proposal changed by a source edit must be reviewed and approved again", async (t) => {
  const { file, reader, take, decide, call, current } = fixture(t);
  const { taskId } = await take({ cost: "0" });
  await decide("approve");
  fs.appendFileSync(file, " More.");
  await assert.rejects(call("claim", taskId), /changed/);
  await transaction(file, (data) => {
    const item = data.items[0];
    assert.equal(
      reader.view(file, item, item.thread[1], data).state,
      "changed",
    );
  });
  const previous = current();
  await decide("review");
  await assert.rejects(decide("approve", previous), /changed/);
  await assert.rejects(call("claim", taskId), /changed/);
  await decide("approve");
  const { token } = await call("claim", taskId);
  await call("finish", token, { summary: "Updated" });
  assert.equal(current().state, "done");
});
test("A failed save leaves the live attempt usable", async (t) => {
  const { take, finish, current, call, file } = fixture(t);
  const { token } = await take();
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === side(file)) throw Error("disk full");
      rename(from, to);
    };
    await assert.rejects(finish(token), /disk full/);
  } finally {
    fs.renameSync = rename;
  }
  await call("fail", token, { summary: "Could not save" });
  assert.equal(current().state, "failed");
});
test("Cancelling free work ends its claim", async (t) => {
  const { take, decide, finish, current, reader } = fixture(t);
  const { token } = await take();
  await decide("decline");
  await assert.rejects(finish(token), /changed/);
  assert.equal(current().state, "cancelled");
  assert.equal(reader.pending(), false);
});

test("An untaken live request extends idle time only while still open", async (t) => {
  const { reader, file, ask, call } = fixture(t);
  await ask("Imported", null);
  assert.equal(reader.pending(), false);
  await ask("Write the report");
  assert.equal(reader.pending(), true);
  await answer(file, [{ id: "Q2", text: "Which week?" }], "Agent");
  assert.equal(reader.pending(), false);
  const id = await ask("This week", reader, true);
  assert.equal(reader.pending(), true);
  const { token } = await call("take", id, { plan: "Write" });
  await call("finish", token, { summary: "Done" });
  assert.equal(reader.pending(), false);
});
test("Only answered Reader follow-ups leave an unchanged proposal approvable", async (t) => {
  const { file, reader, ask, decide, take, call, current } = fixture(t);
  const { taskId } = await take({ cost: "$4" });
  const offer = current();
  for (const text of ["Why?", "Per day?"]) {
    await ask(text, reader, true);
    await assert.rejects(decide("approve", offer), /changed/);
    await answer(
      file,
      [
        {
          id: "Q1",
          revision: read(file).items[0].thread.length,
          text: "Two days at $2 each.",
        },
      ],
      "Agent",
    );
  }
  await decide("approve", offer);
  const { token } = await call("claim", taskId);
  await call("finish", token, { summary: "Paid" });
  assert.equal(current().state, "done");
});
test("An answered question cannot excuse a different document, price or plan", async (t) => {
  const { file, reader, ask, decide, take, call, current } = fixture(t);
  const { taskId } = await take({ cost: "$4" });
  await ask("Why?", reader, true);
  await answer(
    file,
    [{ id: "Q1", revision: 3, text: "Two records." }],
    "Agent",
  );
  fs.appendFileSync(file, " Extra");
  await assert.rejects(decide("approve"), /changed/);
  await decide("review");
  await decide("approve");
  const { token } = await call("claim", taskId);
  await call("confirm", token, { plan: "Add one more record", cost: "$6" });
  await assert.rejects(decide("approve"), /changed/);
  await decide("review");
  await decide("approve");
  const next = await call("claim", taskId);
  assert.equal(next.cost, "$6");
  await call("finish", next.token, { summary: "Done" });
  assert.equal(current().state, "done");
});

test("A direct writer on a result cannot end a wait on its parent", async (t) => {
  const { file, take, finish, current, ask } = fixture(t);
  const { token } = await take();
  await finish(token);
  const child = resolveResults(file, [current().result.id]).file;
  await transaction(child, (d, _, doc) => {
    const item = change(d, doc, {
      action: "ask",
      digest: d.documentHash,
      start: 0,
      end: 3,
      text: "Child?",
    });
    item.thread[0].at = new Date(0).toISOString();
  });
  const { wait } = await import("../../annotations/lib/sidecar.mjs");
  assert.equal((await wait(child, "Direct", 1)).document, child);
  const root = wait(file, "Root", 2);
  await new Promise((r) => setTimeout(r, 350));
  await ask("Parent?");
  await transaction(file, (d) => {
    d.items.at(-1).thread[0].at = new Date(0).toISOString();
  });
  assert.equal((await root).document, file);
});
