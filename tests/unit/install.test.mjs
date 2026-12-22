import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
test("12 isolated install, upgrade, rollback and conflict", (t) => {
  const HOME = fs.mkdtempSync(os.tmpdir() + "/install-"),
    env = {
      ...process.env,
      HOME,
      PATH: HOME + "/.local/bin:" + process.env.PATH,
    };
  t.after(() => fs.rmSync(HOME, { recursive: true }));
  const install = () =>
    execFileSync("annotations/install.sh", [], {
      env,
      stdio: "pipe",
    }).toString();
  install();
  assert.equal(
    fs.realpathSync(HOME + "/.claude/skills/annotations"),
    fs.realpathSync(HOME + "/.agents/skills/annotations"),
  );
  const marker = HOME + "/.agents/skills/annotations/previous";
  fs.writeFileSync(marker, "previous build");
  const upgrade = install();
  assert.match(upgrade, /Running Readers keep the old version/);
  assert.ok(!fs.existsSync(marker));
  const backup = upgrade.match(/^Backup \/ 备份 (.+)$/m)[1];
  execFileSync("sh", [backup + "/annotations/install.sh"], { env });
  assert.equal(
    fs.readFileSync(HOME + "/.claude/skills/annotations/previous", "utf8"),
    "previous build",
  );
  assert.equal(
    JSON.parse(
      execFileSync("annotations", ["stats", "tests/fixtures/en-report.md"], {
        env,
      }),
    ).open,
    0,
  );
  fs.unlinkSync(HOME + "/.local/bin/annotations");
  fs.writeFileSync(HOME + "/.local/bin/annotations", "other");
  assert.throws(install, /Refusing/);
  assert.equal(
    fs.readFileSync(HOME + "/.local/bin/annotations", "utf8"),
    "other",
  );
});

test("12 shared Claude skills directory never creates a recursive link", (t) => {
  const HOME = fs.mkdtempSync(os.tmpdir() + "/shared-");
  t.after(() => fs.rmSync(HOME, { recursive: true }));
  fs.mkdirSync(HOME + "/.agents/skills", { recursive: true });
  fs.mkdirSync(HOME + "/.claude");
  fs.symlinkSync("../.agents/skills", HOME + "/.claude/skills");
  for (let i = 0; i < 3; i++) {
    execFileSync("annotations/install.sh", [], {
      env: { ...process.env, HOME },
    });
    assert.ok(fs.existsSync(HOME + "/.claude/skills/annotations/SKILL.md"));
    assert.equal(
      fs.lstatSync(HOME + "/.agents/skills/annotations/annotations", {
        throwIfNoEntry: false,
      }),
      undefined,
    );
  }
});
