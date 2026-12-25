import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { reference } from "../../scripts/cli-reference.mjs";

test("global and command help match the published reference without opening files or listeners", () => {
  const cli = (...args) =>
    execFileSync(
      process.execPath,
      ["annotations/bin/annotations.mjs", ...args],
      { encoding: "utf8" },
    ).trim();
  assert.equal(readFileSync("docs/cli.md", "utf8"), reference);
  for (const command of [
    "",
    "open",
    "close",
    "list",
    "answer",
    "wait",
    "task",
    "kb",
    "stats",
    "export",
    "clean",
  ]) {
    const args = command ? [command] : [];
    const output = cli(...args, "--help");
    assert.ok(output.startsWith("Usage: annotations " + command));
    assert.ok(reference.includes("\n" + output + "\n"));
    assert.equal(cli(...args, "--version"), "1.4.0");
  }
});
