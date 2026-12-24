import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import {
  agentExitCheck,
  parseProcStat,
} from "../../annotations/lib/wait-owner.mjs";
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

test("one waiter takes existing questions and catches arrivals during an answer", async (t) => {
  const { file, ask, cli } = setup(t);
  await ask("First?");
  const first = cli("wait", "--timeout", "6", "--agent", "First");
  for (let i = 0; i < 40 && !read(file).watch; i++) await delay(25);
  assert.equal(read(file).watch.agent, "First");
  const second = () => cli("wait", "--timeout", "4", "--agent", "Second");
  assert.deepEqual(await second(), { busy: true });
  assert.equal(read(file).watch.agent, "First");
  assert.deepEqual(
    (await first).items.map((i) => i.id),
    ["Q1"],
  );
  assert.equal(read(file).writing.agent, "First");
  await ask("Second?");
  await answer(file, [{ id: "Q1", text: "One" }], "First");
  assert.equal(read(file).writing, undefined);
  assert.equal(read(file).handoff.agent, "First");
  const next = await cli("wait", "--timeout", "5", "--agent", "First");
  assert.equal(read(file).handoff, undefined);
  assert.deepEqual(
    next.items.map((i) => i.id),
    ["Q2"],
  );
  await transaction(file, (d) => {
    d.writing.heartbeat = new Date(Date.now() - 270000).toISOString();
  });
  assert.deepEqual(await cli("wait", "--timeout", "1", "--agent", "Second"), {
    timeout: true,
  });
  await transaction(file, (d) => {
    d.writing.heartbeat = new Date(Date.now() - 301000).toISOString();
  });
  assert.equal((await second()).items[0].id, "Q2");
  const results = await Promise.all(
    ["First", "Second"].map((agent) =>
      answer(file, [{ id: "Q2", text: "Two" }], agent),
    ),
  );
  assert.equal(results.flatMap((r) => r.answered).length, 1);
  assert.equal(results.flatMap((r) => r.refused).length, 1);
  assert.equal(read(file).items[1].thread.length, 2);
  assert.equal(read(file).writing, undefined);
});

const earlier = (seconds) =>
  new Date(Date.now() - seconds * 1000).toISOString();
function settled(t) {
  const { file, ask, cli } = setup(t);
  return {
    file,
    cli,
    async ask(...args) {
      const { id } = await ask(...args);
      await transaction(file, (d) => {
        d.items.find((i) => i.id === id).thread.at(-1).at = earlier(3);
      });
    },
    take: (agent = "A") => cli("wait", "--timeout", "1", "--agent", agent),
  };
}
test("A partial batch returns to its writer", async (t) => {
  const { file, ask, take } = settled(t);
  await ask();
  await ask();
  assert.equal((await take()).items.length, 2);
  await answer(file, [{ id: "Q1", text: "One" }], "A");
  assert.deepEqual(
    (await take()).items?.map((i) => i.id),
    ["Q2"],
  );
});
test("A refused suggestion returns to its writer immediately and before expiry", async (t) => {
  const { file, ask, take } = settled(t);
  await ask();
  await take();
  const bad = await answer(
    file,
    [{ id: "Q1", text: "Two", suggestion: { old: "absent", new: "new" } }],
    "A",
  );
  assert.equal(bad.refused.length, 1);
  for (const age of [0, 290, 301]) {
    await transaction(file, (d) => {
      d.writing.heartbeat = earlier(age);
    });
    assert.equal((await take()).items?.[0].id, "Q1");
  }
});
test("A dead writer holds only its own batch until it expires", async (t) => {
  const { file, ask, take } = settled(t);
  await ask();
  await take();
  await transaction(file, (d) => {
    d.writing.heartbeat = earlier(30);
  });
  await ask();
  assert.deepEqual(
    (await take("B")).items?.map((i) => i.id),
    ["Q2"],
  );
  assert.deepEqual(await take("C"), { timeout: true });
  await transaction(file, (d) => {
    d.writing.heartbeat = earlier(301);
  });
  assert.deepEqual(
    (await take("C")).items.map((i) => i.id),
    ["Q1"],
  );
});
test("A killed waiter can be replaced immediately", async (t) => {
  const { file, ask, take } = settled(t);
  const p = promisify(execFile)(process.execPath, [
    "annotations/bin/annotations.mjs",
    "wait",
    file,
    "--timeout",
    "5",
  ]);
  for (let i = 0; i < 80 && !read(file).watch; i++) await delay(25);
  assert.equal(read(file).watch.pid, p.child.pid);
  p.child.kill("SIGKILL");
  await assert.rejects(p, { signal: "SIGKILL" });
  await ask();
  assert.equal((await take()).items?.[0].id, "Q1");
});
test("Linux process identity uses field 22 after the last command parenthesis", () => {
  const fields =
    "S 42 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 12345678901234567 23 24";
  for (const name of ["claude", "a) b (c", "d [x] ))"]) {
    assert.deepEqual(parseProcStat(`123 (${name}) ${fields}\n`), {
      parent: 42,
      name,
      start: "12345678901234567",
    });
  }
  assert.equal(parseProcStat("123 (claude) S 42"), undefined);
  assert.equal(parseProcStat("123 (claude) S malformed " + fields), undefined);
});

test("Only a known agent with a confirmed exit or a reused PID ends a wait", () => {
  for (const name of ["claude", "codex", "opencode", "antigravity", "agy"]) {
    let info = { name, start: "first" };
    const gone = agentExitCheck(process.pid, () => info);
    info = undefined;
    assert.equal(gone(true), false);
    info = { name: "renamed", start: "first" };
    assert.equal(gone(true), false);
    info = { name, start: "second" };
    assert.equal(gone(true), true);
  }
  for (let info of [
    undefined,
    { name: "codex-helper", parent: 1, start: "first" },
  ]) {
    const gone = agentExitCheck(process.pid, () => info);
    info = { name: "codex", start: "second" };
    assert.equal(gone(true), false);
  }
});

// A launcher can disappear while the agent is still waiting for the output.
// The question arrives only after the launcher has had time to exit.
const background = 'nohup "$@" > "$OUT" 2>&1 & sleep 3';
const launcherCases = [
  [
    "fast shell exit",
    "/bin/sh",
    "-c",
    'nohup "$@" > "$OUT" 2>&1 & sleep 0.1; true',
    "sh",
  ],
  ["background shell", "/bin/sh", "-c", background + "; true", "sh"],
  [
    "nohup script",
    "/bin/sh",
    "-c",
    `nohup sh -c '${background}; true' sh "$@" >/dev/null 2>&1 &`,
    "sh",
  ],
  [
    "short-lived helper",
    process.execPath,
    "-e",
    'const out = require("fs").openSync(process.env.OUT,"w"); require("child_process").spawn(process.argv[1],process.argv.slice(2),{stdio:["ignore",out,out]}).unref(); setTimeout(()=>{}, 3000)',
  ],
];
if (fs.existsSync("/usr/bin/python3"))
  launcherCases.push([
    "Python helper",
    "/usr/bin/python3",
    "-c",
    'import os, subprocess, sys, time; subprocess.Popen(sys.argv[1:], stdout=open(os.environ["OUT"],"w"), stderr=subprocess.STDOUT, start_new_session=True); time.sleep(3)',
  ]);
if (fs.existsSync("/bin/zsh"))
  for (const flag of ["-c", "-lc"])
    launcherCases.push(["zsh " + flag, "/bin/zsh", flag, background, "zsh"]);
if (fs.existsSync("/usr/bin/sandbox-exec"))
  launcherCases.push([
    "shell without ps",
    "/usr/bin/sandbox-exec",
    "-p",
    '(version 1)(allow default)(deny process-exec (literal "/bin/ps"))',
    "/bin/sh",
    "-c",
    background + "; true",
    "sh",
  ]);
test(
  "Detached waits survive launcher exit and deliver the next question",
  { concurrency: true },
  async (t) => {
    await Promise.all(
      launcherCases.map(([name, command, ...args]) =>
        t.test(name, async (t) => {
          const { file, ask } = settled(t);
          const out = file + ".out";
          await promisify(execFile)(
            command,
            [
              ...args,
              process.execPath,
              "annotations/bin/annotations.mjs",
              "wait",
              file,
              "--timeout",
              "12",
            ],
            {
              env: { ...process.env, OUT: out, ZDOTDIR: path.dirname(file) },
            },
          );
          // An outer nohup can exit immediately, leaving the helper behind.
          if (name === "nohup script") await delay(3200);
          await delay(500);
          assert.ok(read(file).watch, "wait stopped with its launcher");
          await ask();
          for (let i = 0; i < 80 && !fs.readFileSync(out, "utf8"); i++)
            await delay(25);
          assert.equal(
            JSON.parse(fs.readFileSync(out, "utf8")).items?.[0]?.id,
            "Q1",
          );
          assert.equal(read(file).watch, null);
        }),
      ),
    );
  },
);
for (const shell of [false, true])
  test(
    "A wait ends when its agent dies" + (shell ? " behind a shell" : ""),
    async (t) => {
      const { file, ask, take } = settled(t);
      // Keep the intermediate shell alive until wait exits, as in background Bash.
      const host = promisify(execFile)(process.execPath, [
        "-e",
        'process.title = "claude"; require("node:child_process").spawn(process.argv[1], process.argv.slice(2), { stdio: "ignore" })',
        ...(shell ? ["/bin/sh", "-c", '"$@"; exit $?', "sh"] : []),
        process.execPath,
        "annotations/bin/annotations.mjs",
        "wait",
        file,
        "--timeout",
        "10",
      ]);
      t.after(() => {
        if (host.child.exitCode === null && !host.child.signalCode)
          host.child.kill();
      });
      for (let i = 0; i < 120 && !read(file).watch; i++) await delay(25);
      assert.ok(read(file).watch);
      host.child.kill("SIGKILL");
      await assert.rejects(host, { signal: "SIGKILL" });
      for (let i = 0; i < 80 && read(file).watch; i++) await delay(25);
      assert.equal(read(file).watch, null);
      await ask();
      assert.equal((await take("Replacement")).items?.[0].id, "Q1");
    },
  );
for (const other of ["A", "B"])
  test(
    "A late answer cannot swallow a follow-up after another session of " +
      other +
      " answers",
    async (t) => {
      const { file, ask, take } = settled(t);
      await ask("Why 25%?");
      const first = (await take()).items[0];
      await transaction(file, (d) => {
        d.writing.heartbeat = earlier(301);
      });
      const second = (await take(other)).items[0];
      await answer(
        file,
        [{ id: "Q1", revision: second.revision, text: "From the table" }],
        other,
      );
      await ask("And Sunday?", "reply");
      const fresh = await take(other);
      const stale = await answer(
        file,
        [{ id: "Q1", revision: first.revision, text: "Saturday only" }],
        "A",
      );
      assert.equal(stale.refused[0]?.thread?.at(-1).text, "And Sunday?");
      assert.equal(read(file).items[0].status, "open");
      const replies = await Promise.all(
        [1, 2].map(() =>
          answer(
            file,
            [
              {
                id: "Q1",
                revision: fresh.items[0].revision,
                text: "Sunday too",
              },
            ],
            other,
          ),
        ),
      );
      assert.equal(replies.flatMap((r) => r.answered).length, 1);
    },
  );
for (const via of ["list", "wait"])
  test(
    via + " rejects an unversioned answer after a second message while open",
    async (t) => {
      const { file, ask, take, cli } = settled(t);
      await ask();
      if (via === "list") await cli("list", "--json");
      else await take();
      await ask("Second message", "reply");
      const stale = await answer(file, [{ id: "Q1", text: "First only" }], "A");
      assert.match(stale.refused[0]?.reason ?? "", /Question changed/);
      assert.equal(stale.refused[0].thread.at(-1).text, "Second message");
      const next = (await take()).items[0];
      assert.equal(next.thread.length, 2);
      assert.deepEqual(
        (
          await answer(
            file,
            [{ id: "Q1", revision: next.revision, text: "Both" }],
            "A",
          )
        ).answered,
        ["Q1"],
      );
    },
  );
