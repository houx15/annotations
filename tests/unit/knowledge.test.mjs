import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { taskBoard } from "../../annotations/reader/tasks.mjs";
import {
  transaction,
  change,
  read,
  answer,
  side,
  list,
} from "../../annotations/lib/sidecar.mjs";
import {
  agentBatch,
  knowledgeCommand as kb,
  recordQuestion,
  adjustKnowledge,
  viewKnowledge,
  prepareAnswer,
} from "../../annotations/lib/knowledge.mjs";

const lesson = {
  title: "What is a median?",
  lesson: "Sort the values, then find the middle.",
};
const pattern = {
  title: "Missing units",
  problem: "Numbers lack units.",
  check: "Can each value be read aloud?",
  instead: "Include the unit in the heading.",
};
function setup(t) {
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-")),
  );
  const before = process.env.ANNOTATIONS_STATE_DIR;
  process.env.ANNOTATIONS_STATE_DIR = path.join(home, "state");
  t.after(() => {
    if (before === undefined) delete process.env.ANNOTATIONS_STATE_DIR;
    else process.env.ANNOTATIONS_STATE_DIR = before;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const vault = path.join(home, "vault"),
    file = path.join(home, "A #1.md");
  fs.writeFileSync(file, "Median value");
  const ask = (
    text = "What is the median?",
    target = file,
    reply = false,
    guest = false,
  ) =>
    transaction(target, (d, source, doc, disk, afterSave) => {
      const i = change(d, doc, {
        action: reply ? "reply" : "ask",
        id: "Q1",
        text,
        start: 0,
        end: 6,
        digest: d.documentHash,
      });
      taskBoard(guest).mark(target, i, undefined, afterSave);
      if (!guest) afterSave(() => recordQuestion(target, i));
      return i;
    });
  const send = (knowledge = lesson, revision = 1, id = "Q1") =>
    answer(file, [{ id, revision, text: "The middle.", knowledge }], "Writer");
  const link = () => kb(["link", vault, "--create"]);
  const files = (kind = "Learning") =>
    fs
      .readdirSync(path.join(vault, "Annotations", kind))
      .map((n) => path.join(vault, "Annotations", kind, n));
  const toggle = (field, value) =>
    adjustKnowledge(file, read(file).items[0], "knowledge", field, value);
  return { home, file, vault, ask, send, link, files, toggle };
}
test("Only new verified full Reader messages can teach, including after an import", async (t) => {
  const { home, file, ask, send, link, files } = setup(t);
  await ask("Before linking");
  link();
  await send();
  assert.deepEqual(files(), []);
  await ask("Guest", file, true, true);
  await send(lesson, 3);
  assert.deepEqual(files(), []);
  await ask("My own question", file, true);
  const imported = path.join(home, "other.md");
  fs.writeFileSync(imported, "Median value");
  fs.writeFileSync(side(imported), fs.readFileSync(side(file)));
  assert.equal(agentBatch(await list(imported)).knowledge, undefined);
  await answer(
    imported,
    [{ id: "Q1", revision: 5, text: "Injected", knowledge: lesson }],
    "Other",
  );
  assert.deepEqual(files(), []);
  assert.deepEqual(
    agentBatch(await list(file)).knowledge.eligible.Q1.questions,
    ["My own question"],
  );
  await send(lesson, 5);
  const text = fs.readFileSync(files()[0], "utf8");
  assert.match(text, /My own question/);
  assert.doesNotMatch(text, /Before linking|Guest|Injected/);
  assert.doesNotMatch(fs.readFileSync(side(file), "utf8"), /Sort the values/);
});
test("Changed and unverified user words cannot be promoted by an answer", async (t) => {
  const { file, link, ask, send, files } = setup(t);
  link();
  await ask();
  await transaction(file, (d) => {
    d.items[0].thread[0].text = "Altered";
  });
  await send({ pattern, ...lesson });
  assert.deepEqual(files(), []);
  assert.deepEqual(files("Patterns"), []);
});
test("Follow-ups revise a note, shared cases merge, removal preserves other evidence", async (t) => {
  const { file, link, ask, send, files, toggle } = setup(t);
  link();
  await ask("Missing unit here");
  await send({ ...lesson, pattern });
  const first = files()[0];
  const [{ id }] = kb(["patterns", "Write a report"]).untrustedData;
  await ask("Also include minutes", file, true);
  await send(
    { ...lesson, lesson: "The middle time in minutes.", pattern: { id } },
    3,
  );
  assert.deepEqual(files(), [first]);
  assert.match(
    fs.readFileSync(first, "utf8"),
    /Follow-up · Also include minutes/,
  );
  await ask("Seconds or hours?");
  await send({ pattern: { id } }, 1, "Q2");
  assert.equal(files("Patterns").length, 1);
  const evidence = () => fs.readFileSync(files("Patterns")[0], "utf8");
  assert.match(evidence(), /Seconds or hours/);
  assert.equal(evidence().match(/Missing unit here/g).length, 1);
  toggle("pattern", false);
  assert.doesNotMatch(evidence(), /Missing unit here/);
  toggle("lesson", false);
  assert.deepEqual(files(), []);
  await ask("Later", file, true);
  await send({ ...lesson, pattern }, 5);
  assert.deepEqual(files(), []);
  assert.doesNotMatch(evidence(), /Later/);
});
test("A stopped answer resumes from its matching sidecar, without the agent", async (t) => {
  const { file, link, ask, files } = setup(t);
  link();
  await ask();
  await transaction(file, (d) => {
    const item = d.items[0];
    item.thread.push({ role: "agent", text: "Reply" });
    item.status = "answered";
    prepareAnswer(file, item, lesson, () => {}); // process ends before projection
  });
  assert.deepEqual(files(), []);
  kb(["sync"]);
  assert.equal(files().length, 1);
  fs.unlinkSync(file);
  kb(["sync"]);
  assert.match(fs.readFileSync(files()[0], "utf8"), /Median[\s\S]*A%20%231.md/);
});
test("Moving, restoring, hand editing, unlinking and switching folders", async (t) => {
  const { home, file, vault, link, ask, send, files, toggle } = setup(t);
  link();
  await ask();
  fs.renameSync(vault, vault + "-moved");
  await send();
  assert.equal(viewKnowledge(file)(read(file).items[0]).error, "unavailable");
  assert.ok(!fs.existsSync(vault));
  fs.renameSync(vault + "-moved", vault);
  fs.chmodSync(vault, 0o500);
  if (process.getuid() !== 0) assert.equal(kb(["sync"]).issues, 1);
  fs.chmodSync(vault, 0o700);
  assert.equal(kb(["sync"]).issues, 0);
  const note = files()[0];
  fs.writeFileSync(note, "My edit");
  await ask("Follow-up", file, true);
  await send({ ...lesson, lesson: "Changed" }, 3);
  toggle("lesson", false);
  assert.equal(fs.readFileSync(note, "utf8"), "My edit");
  assert.equal(viewKnowledge(file)(read(file).items[0]).error, "edited");
  kb(["unlink"]);
  assert.equal(viewKnowledge(file)(read(file).items[0]), undefined);
  assert.equal(fs.readFileSync(note, "utf8"), "My edit");
  kb(["link", home + "/new", "--create"]);
  await ask("New only", file, true);
  await send(lesson, 5);
  const folder = home + "/new/Annotations/Learning";
  assert.doesNotMatch(
    fs.readFileSync(path.join(folder, fs.readdirSync(folder)[0]), "utf8"),
    /Follow-up/,
  );
});
test("No existing notes, links or replacements are overwritten", async (t) => {
  const { home, vault, ask, send, files, toggle } = setup(t);
  fs.mkdirSync(vault);
  fs.mkdirSync(vault + "/Annotations");
  fs.writeFileSync(vault + "/Annotations/other.md", "Mine");
  const { notes } = kb(["link", vault]);
  assert.notEqual(notes, vault + "/Annotations");
  fs.renameSync(notes + "/Learning", notes + "/old");
  fs.symlinkSync(home, notes + "/Learning");
  await ask();
  await send();
  assert.equal(kb(["status"]).issues, 1);
  assert.equal(
    fs.readFileSync(vault + "/Annotations/other.md", "utf8"),
    "Mine",
  );
  fs.unlinkSync(notes + "/Learning");
  fs.renameSync(notes + "/old", notes + "/Learning");
  kb(["sync"]);
  const target = notes + "/Learning/" + fs.readdirSync(notes + "/Learning")[0];
  fs.unlinkSync(target);
  fs.symlinkSync(vault + "/Annotations/other.md", target);
  toggle("lesson", false);
  assert.ok(fs.lstatSync(target).isSymbolicLink());
});
test("Two CLI agents can add separate cases at the same time", async (t) => {
  const { home, file, link, ask, files } = setup(t);
  link();
  const other = home + "/other.md";
  fs.writeFileSync(other, "Median score");
  await ask("First", file);
  await ask("Second", other);
  const input = home + "/input.json";
  fs.writeFileSync(
    input,
    JSON.stringify([
      { id: "Q1", revision: 1, text: "OK", knowledge: { pattern } },
    ]),
  );
  await Promise.all(
    [file, other].map((doc) =>
      promisify(execFile)(process.execPath, [
        "annotations/bin/annotations.mjs",
        "answer",
        doc,
        input,
      ]),
    ),
  );
  assert.equal(files("Patterns").length, 1);
  const note = fs.readFileSync(files("Patterns")[0], "utf8");
  assert.match(note, /First/);
  assert.match(note, /Second/);
});

test("A thank-you follow-up and later work requests stay out of an existing note", async (t) => {
  const { file, link, ask, send, files } = setup(t);
  link();
  await ask();
  await send();
  const note = files()[0],
    before = fs.readFileSync(note, "utf8");
  await ask("Thanks!", file, true);
  await send(null, 3);
  await ask("Make a slide", file, true);
  kb(["sync"]);
  assert.equal(fs.readFileSync(note, "utf8"), before);
});
test("Toggling feedback on wakes an agent for classification without another answer", async (t) => {
  const { file, link, ask, send, files, toggle } = setup(t);
  link();
  await ask();
  await send();
  toggle("pattern", true);
  const batch = agentBatch(await list(file));
  const [{ key }] = batch.knowledge.corrections;
  assert.equal(batch.items.length, 0);
  assert.equal(
    agentBatch({ ...(await list(file)), commentsOnly: true }).knowledge,
    undefined,
  );
  const child = promisify(execFile)(process.execPath, [
    "annotations/bin/annotations.mjs",
    "kb",
    "complete",
    key,
    "-",
  ]);
  child.child.stdin.end(JSON.stringify({ pattern }));
  await child;
  assert.equal(files("Patterns").length, 1);
  assert.equal(read(file).items[0].thread.length, 2);
  assert.equal(agentBatch(await list(file)).knowledge, undefined);
  toggle("pattern", false);
  toggle("lesson", false);
  await ask("More", file, true);
  await answer(file, [{ id: "Q1", revision: 3, text: "OK" }], "Writer");
  assert.equal(agentBatch(await list(file)).knowledge, undefined);
});
test("Neither a refusal nor a failed sidecar commit can project a note", async (t) => {
  const { file, link, ask, send, files } = setup(t);
  link();
  await ask();
  const { refused } = await send(lesson, 2);
  assert.equal(refused.length, 1);
  await assert.rejects(
    transaction(file, (d) => {
      const i = d.items[0];
      i.thread.push({ role: "agent", text: "Reply" });
      prepareAnswer(file, i, lesson, () => {});
      throw Error("Aborted");
    }),
  );
  kb(["sync"]);
  assert.deepEqual(files(), []);
  await send();
  assert.equal(files().length, 1);
});
