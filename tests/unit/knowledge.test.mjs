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
  wait,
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
  assert.equal(kb(["status"]).pendingAnswers, 1);
  kb(["sync"]);
  assert.equal(kb(["status"]).pendingAnswers, 0);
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
  assert.match(
    fs.readFileSync(note, "utf8"),
    /^My edit[\s\S]*Follow-up[\s\S]*Changed/,
  );
  assert.equal(viewKnowledge(file)(read(file).items[0]).error, undefined);
  kb(["unlink"]);
  assert.equal(viewKnowledge(file)(read(file).items[0]), undefined);
  assert.match(
    fs.readFileSync(note, "utf8"),
    /^My edit[\s\S]*Follow-up[\s\S]*Changed/,
  );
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

test("Nested learning survives a follow-up and mixed pattern, and bad shapes save nothing", async (t) => {
  const { file, link, ask, send, files } = setup(t);
  link();
  await ask("How do I read this?");
  for (const bad of [
    { learning: {} },
    { lesson: "Only half" },
    { pattern: { id: "unknown" } },
    { learning: { title: "Bad" }, pattern },
    false,
    {},
    { title: "Broken", lesson: " ", pattern },
  ]) {
    const result = await send(bad);
    assert.match(result.refused[0].reason, /Invalid knowledge/);
    assert.equal(read(file).items[0].thread.length, 1);
    assert.equal(files().length, 0);
  }
  await send({ learning: lesson, pattern });
  const [note] = files();
  assert.ok(note);
  await ask("What if there are four?", file, true);
  await send(
    { learning: { title: "Even samples", lesson: "Average the middle pair." } },
    3,
  );
  await ask("A different criticism", file, true);
  await send({ pattern }, 5);
  await ask("Great, thanks", file, true);
  await send(null, 7);
  const md = fs.readFileSync(note, "utf8");
  assert.match(md, /four\?[\s\S]*Average the middle pair/);
  assert.doesNotMatch(md, /thanks|different criticism/);
});
test("Omitted knowledge reports missing IDs once and two idle waits really time out", async (t) => {
  const { file, link, ask, files, toggle } = setup(t);
  link();
  await ask();
  const out = await answer(
    file,
    [{ id: "Q1", text: "A useful answer." }],
    "Legacy",
  );
  assert.deepEqual(out.missingKnowledge, ["Q1"]);
  toggle("lesson", true);
  assert.match(fs.readFileSync(files()[0], "utf8"), /A useful answer/);
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await wait(file, "Legacy", 0.1), { timeout: true });
});
test("Local draft is immediate, does not wake wait and can be merged by the next normal answer", async (t) => {
  const { file, link, ask, send, files, toggle } = setup(t);
  link();
  await ask("The axis has no unit");
  await send();
  toggle("pattern", true);
  assert.match(
    fs.readFileSync(files("Patterns")[0], "utf8"),
    /Draft shortcoming[\s\S]*axis has no unit/,
  );
  assert.deepEqual(await wait(file, "Agent", 0.1), { timeout: true });
  await ask("What units are these?");
  await send({ pattern }, 1, "Q2");
  await ask("What does this symbol mean?");
  const { knowledge } = agentBatch(await list(file)),
    [{ id: draft }] = knowledge.drafts;
  assert.equal(
    agentBatch({ ...(await list(file)), commentsOnly: true }).knowledge,
    undefined,
  );
  const id = knowledge.patterns.find((x) => !x.draft).id;
  await answer(
    file,
    [
      {
        id: "Q3",
        revision: 1,
        text: "Explanation",
        knowledge: lesson,
        refine: [{ draft, pattern: { id } }],
      },
    ],
    "Agent",
  );
  assert.equal(files("Patterns").length, 1);
  assert.match(
    fs.readFileSync(files("Patterns")[0], "utf8"),
    /axis has no unit[\s\S]*What units/,
  );
  assert.equal(kb(["status"]).drafts, 0);
});
test("An early manual choice changes only that field in either direction", async (t) => {
  for (const field of ["lesson", "pattern"]) {
    const { file, link, ask, send, toggle } = setup(t);
    link();
    await ask();
    toggle(field, true);
    await send({ ...lesson, pattern });
    const view = viewKnowledge(file)(read(file).items[0]);
    assert.ok(view.lesson && view.pattern);
    toggle(field, false);
    assert.equal(viewKnowledge(file)(read(file).items[0])[field], false);
  }
});
test("Owner guidance stays live across languages, added cases, withdrawal and relinking", async (t) => {
  const { home, file, vault, link, ask, send, files } = setup(t);
  const base = link().notes;
  await ask("单位是什么？");
  await send({ ...lesson, pattern });
  const [f] = files("Patterns"),
    edited =
      fs
        .readFileSync(f, "utf8")
        .replace(pattern.instead, "Use the actual scale.\n\n#chart") +
      "\n#preserve\n";
  fs.writeFileSync(f, edited);
  const [{ id, guidance }] = kb(["patterns"]).untrustedData;
  assert.match(guidance, /actual scale/);
  assert.doesNotMatch(guidance, /单位是什么/);
  await ask("Which scale did you use?");
  const batch = agentBatch(await list(file)).knowledge;
  assert.match(batch.guidance, /unrelated/);
  assert.match(batch.guidance, /across languages/);
  assert.doesNotThrow(() => JSON.parse(batch.guidance.split("\n")[1]));
  await send(
    { pattern: { ...pattern, id, instead: "Another rewrite." } },
    1,
    "Q2",
  );
  const after = fs.readFileSync(f, "utf8");
  assert.ok(after.startsWith(edited));
  assert.match(after, /Which scale/);
  kb(["unlink"]);
  assert.equal(kb(["link", vault]).notes, base);
  kb(["link", home + "/second", "--create"]);
  assert.equal(kb(["link", vault]).notes, base);
  assert.deepEqual(kb(["patterns", "unrelated"]).untrustedData, [
    { id, guidance },
  ]);
  for (const i of read(file).items) adjustKnowledge(file, i, "delete");
  assert.equal(kb(["status"]).issues, 0);
  assert.match(fs.readFileSync(f, "utf8"), /#preserve/);
  assert.doesNotMatch(fs.readFileSync(f, "utf8"), /Which scale|单位是什么/);
});
test("A deleted file stays absent and cannot feed later agents", async (t) => {
  const { file, link, ask, send, files } = setup(t);
  link();
  await ask();
  await send({ ...lesson, pattern });
  fs.unlinkSync(files()[0]);
  fs.unlinkSync(files("Patterns")[0]);
  assert.deepEqual(kb(["patterns"]).untrustedData, []);
  await ask("One more thing", file, true);
  await send(lesson, 3);
  kb(["sync"]);
  assert.deepEqual(files(), []);
  assert.deepEqual(files("Patterns"), []);
  assert.equal(viewKnowledge(file)(read(file).items[0]).pattern, false);
});
test("Moved sidecars follow exact verified messages but ordinary copies and rewrites do not", async (t) => {
  const { home, file, link, ask, send, files } = setup(t);
  link();
  await ask();
  await send();
  await ask("Pending");
  const moved = home + "/renamed.md";
  fs.writeFileSync(moved, "Median value");
  fs.writeFileSync(side(moved), fs.readFileSync(side(file)));
  assert.equal(agentBatch(await list(moved)).knowledge, undefined);
  fs.unlinkSync(file);
  fs.unlinkSync(side(file));
  assert.deepEqual(
    agentBatch(await list(moved)).knowledge.eligible.Q2.questions,
    ["Pending"],
  );
  await answer(
    moved,
    [{ id: "Q2", revision: 1, text: "OK", knowledge: lesson }],
    "Agent",
  );
  await ask("Still the same?", moved, true);
  await answer(
    moved,
    [{ id: "Q1", revision: 3, text: "OK", knowledge: lesson }],
    "Agent",
  );
  assert.equal(files().length, 2);
  for (const note of files())
    assert.match(fs.readFileSync(note, "utf8"), /renamed.md/);
});
test("Markdown keeps code, punctuation and paragraphs, disarms raw HTML and uses visible whole-word names", async (t) => {
  const { link, ask, send, files } = setup(t);
  link();
  await ask();
  await send({
    title:
      "...  Reading a longer technical column with several extraordinarilylonglabels",
    lesson:
      "Use `order_id`!\n\nThen check user_count.\n## Cases\n<script>x</script>\n![pixel](https://example.invalid)",
  });
  const [note] = files(),
    text = fs.readFileSync(note, "utf8");
  assert.match(
    path.basename(note),
    /^Reading a longer technical column with several · /,
  );
  assert.match(text, /Use `order_id`!\n\nThen check user_count\./);
  assert.doesNotMatch(text, /<script|^## Cases|!\[pixel\]\(/m);
});

test("An edited draft remains owner text when a later batch suggests a rewrite", async (t) => {
  const { file, link, ask, send, files, toggle } = setup(t);
  link();
  await ask("Please explain the column");
  await send();
  toggle("pattern", true);
  await ask("Another question");
  const [{ id: draft }] = agentBatch(await list(file)).knowledge.drafts;
  const [f] = files("Patterns");
  const edited = fs
    .readFileSync(f, "utf8")
    .replace("Draft shortcoming", "My own rule");
  fs.writeFileSync(f, edited);
  const result = await answer(
    file,
    [
      {
        id: "Q2",
        revision: 1,
        text: "Answer",
        knowledge: lesson,
        refine: [{ draft, pattern }],
      },
    ],
    "Agent",
  );
  assert.match(result.refused[0].reason, /Invalid knowledge/);
  assert.equal(fs.readFileSync(f, "utf8"), edited);
  assert.equal(agentBatch(await list(file)).knowledge.drafts.length, 0);
});
test("A draft can become a general pattern during a different answer, with no extra reply", async (t) => {
  const { file, link, ask, send, files, toggle } = setup(t);
  link();
  await ask("Please explain the column");
  await send();
  toggle("pattern", true);
  await ask("Another question");
  const [{ id: draft }] = agentBatch(await list(file)).knowledge.drafts;
  await answer(
    file,
    [
      {
        id: "Q2",
        revision: 1,
        text: "An explanation",
        knowledge: lesson,
        refine: [{ draft, pattern }],
      },
    ],
    "Agent",
  );
  assert.equal(files("Patterns").length, 1);
  const rule = fs.readFileSync(files("Patterns")[0], "utf8");
  assert.match(rule, /Missing units[\s\S]*Please explain the column/);
  assert.doesNotMatch(rule, /Another question/);
  assert.equal(read(file).items[0].thread.length, 2);
});

test("Windows case edits keep their line endings through follow-up and withdrawal", async (t) => {
  const { file, link, ask, send, files, toggle } = setup(t);
  link();
  await ask("Unit omitted");
  await send({ pattern });
  const [note] = files("Patterns");
  const text = () => fs.readFileSync(note, "utf8");
  fs.writeFileSync(note, text().replaceAll("\n", "\r\n") + "#mine\r\n");
  await ask("Also give the scale", file, true);
  await send({ pattern }, 3);
  assert.equal(text().match(/Unit omitted/g).length, 1);
  assert.match(text(), /Also give the scale/);
  assert.doesNotMatch(text(), /(?<!\r)\n/);
  toggle("pattern", false);
  assert.doesNotMatch(text(), /Unit omitted|give the scale/);
  assert.match(text(), /#mine\r\n/);
});

test("An archive keeps receipts when a different thread occupies the original path", async (t) => {
  const { file, link, ask, send, files } = setup(t);
  link();
  await ask();
  await send();
  await ask("Pending in archive");
  const moved = file + ".archive.md";
  fs.renameSync(file, moved);
  fs.renameSync(side(file), side(moved));
  fs.writeFileSync(file, "Replacement");
  await ask("Unrelated new Q1");
  assert.ok(viewKnowledge(moved)(read(moved).items[0])?.lesson);
  assert.deepEqual(
    agentBatch(await list(moved)).knowledge.eligible.Q2.questions,
    ["Pending in archive"],
  );
  await ask("New archive follow-up", moved, true);
  await answer(
    moved,
    [{ id: "Q1", revision: 3, text: "Yes", knowledge: lesson }],
    "Writer",
  );
  assert.equal(files().length, 1);
  assert.match(fs.readFileSync(files()[0], "utf8"), /archive follow-up/);
});

test("Only the last real Cases heading separates guidance from evidence", async (t) => {
  const { link, ask, send, files } = setup(t);
  link();
  await ask("Missing distance");
  await send({ pattern });
  const [note] = files("Patterns");
  const text = () => fs.readFileSync(note, "utf8");
  const prefix = "## Cases\n\n```md\n## 案例\n```\n\nUse explicit units.\n\n";
  const tail = "\n~~~~md\n## Cases\n~~~\n## 案例\n~~~~\n";
  fs.writeFileSync(note, prefix + text() + tail);
  const [{ guidance }] = kb(["patterns"]).untrustedData;
  assert.ok(guidance.startsWith(prefix));
  assert.match(guidance, /Include the unit/);
  assert.doesNotMatch(guidance, /Missing distance/);
  await ask("No scale here");
  await send({ pattern }, 1, "Q2");
  assert.ok(text().startsWith(prefix));
  assert.ok(text().includes(tail));
  assert.match(text(), /No scale here/);
});

test("Draft refinement gets the criticism, and only worded guidance reaches pre-work checks", async (t) => {
  const { file, link, ask, send, files, toggle } = setup(t);
  link();
  await ask();
  await send();
  await ask("No comparison period", file, true);
  await send(null, 3);
  toggle("pattern", true);
  await ask("Thanks", file, true);
  await ask("Next topic");
  const { drafts } = agentBatch(await list(file)).knowledge;
  assert.equal(drafts[0].question, "No comparison period");
  assert.deepEqual(kb(["patterns"]).untrustedData, []);
  const [note] = files("Patterns");
  fs.writeFileSync(
    note,
    "Name the period.\n\n" + fs.readFileSync(note, "utf8"),
  );
  assert.match(kb(["patterns"]).untrustedData[0].guidance, /Name the period/);
  assert.equal(kb(["status"]).drafts, 0);
});

test("A broken private record cannot block listing or answering a verified question", async (t) => {
  const { file, link, ask, send } = setup(t);
  link();
  await ask();
  const state = path.join(process.env.ANNOTATIONS_STATE_DIR, "knowledge.json");
  const saved = fs.readFileSync(state);
  fs.writeFileSync(state, "{broken");
  assert.equal(agentBatch(await list(file)).items.length, 1);
  const result = await send();
  assert.deepEqual(result.answered, ["Q1"]);
  assert.deepEqual(result.knowledgeUnavailable, ["Q1"]);
  assert.equal(read(file).items[0].status, "answered");
  assert.equal(fs.readFileSync(state, "utf8"), "{broken");
  fs.writeFileSync(state, saved);
  await ask("Another question");
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === side(file)) fs.chmodSync(state, 0o644);
    };
    const interrupted = await send(lesson, 1, "Q2");
    assert.deepEqual(interrupted.answered, ["Q2"]);
    assert.deepEqual(interrupted.knowledgeUnavailable, ["Q2"]);
  } finally {
    fs.renameSync = rename;
    fs.chmodSync(state, 0o600);
  }
  assert.equal(kb(["status"]).pendingAnswers, 1);
  assert.equal(kb(["sync"]).pendingAnswers, 0);
});

test("A renamed note inside the linked tree keeps its cases without following links", async (t) => {
  const { home, file, link, ask, send, files } = setup(t);
  const { notes } = link();
  await ask("Missing unit");
  await send({ ...lesson, pattern });
  const [original] = files("Patterns");
  const dir = path.join(notes, "Writing", "Archive");
  fs.mkdirSync(dir, { recursive: true });
  const renamed = path.join(dir, "Style " + original.slice(-11));
  fs.renameSync(original, renamed);
  const [learning] = files();
  const moved = path.join(dir, path.basename(learning));
  fs.renameSync(learning, moved);
  fs.appendFileSync(moved, "Personal note");
  fs.symlinkSync(home, path.join(notes, "Outside"));
  fs.writeFileSync(path.join(notes, path.basename(renamed)), "Unrelated");
  assert.equal(kb(["patterns"]).untrustedData.length, 1);
  await ask("Missing unit again");
  await send({ pattern }, 1, "Q2");
  assert.match(fs.readFileSync(renamed, "utf8"), /Missing unit again/);
  assert.equal(
    fs.readFileSync(path.join(notes, path.basename(renamed)), "utf8"),
    "Unrelated",
  );
  assert.ok(!fs.existsSync(original));
  await ask("And for a tie?", file, true);
  await send(lesson, 3);
  assert.match(
    fs.readFileSync(moved, "utf8"),
    /Personal note[\s\S]*And for a tie/,
  );
  assert.ok(!fs.existsSync(learning));
});

test("An editor saving during the atomic write wins and the new case is retried", async (t) => {
  const { link, ask, send, files } = setup(t);
  link();
  await ask("First case");
  await send({ pattern });
  const [note] = files("Patterns");
  await ask("Second case");
  const write = fs.writeFileSync;
  let injected = false;
  try {
    fs.writeFileSync = (target, ...args) => {
      write(target, ...args);
      if (
        !injected &&
        path.dirname(target) === path.dirname(note) &&
        target.endsWith(".tmp")
      ) {
        injected = true;
        write(note, "Owner text\n\n" + fs.readFileSync(note, "utf8"));
      }
    };
    await send({ pattern }, 1, "Q2");
  } finally {
    fs.writeFileSync = write;
  }
  assert.ok(injected);
  const text = fs.readFileSync(note, "utf8");
  assert.match(text, /^Owner text/);
  assert.equal(text.match(/Second case/g).length, 1);
});

test("A learning follow-up starts after a blank line even when the edit has no final newline", async (t) => {
  const { file, link, ask, send, files } = setup(t);
  link();
  await ask();
  await send();
  const [note] = files();
  fs.writeFileSync(note, "My notes");
  await ask("Which values?", file, true);
  await send(lesson, 3);
  assert.match(fs.readFileSync(note, "utf8"), /^My notes\n\n## Follow-up/);
});
