import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
const [file, old, replacement] = process.argv.slice(2);
const cli = (command, ...args) =>
  JSON.parse(
    execFileSync(process.execPath, [
      "annotations/bin/annotations.mjs",
      command,
      file,
      ...args,
    ]),
  );
const path = file + randomUUID() + ".json";
try {
  const { items } = cli("list", "--json");
  fs.writeFileSync(
    path,
    JSON.stringify(
      items.map((i) => ({
        id: i.id,
        revision: i.revision,
        text: "The **field notes** confirm this observation.",
        detail: "Weekday visits only.",
        sources: ["Table 1"],
        suggestion: old ? { old, new: replacement } : null,
      })),
    ),
  );
  console.log(cli("answer", path, "--agent", "Codex"));
} finally {
  fs.rmSync(path, { force: true });
}
