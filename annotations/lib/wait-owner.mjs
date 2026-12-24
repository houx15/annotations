import { execFileSync } from "node:child_process";
import path from "node:path";
import { readFileSync } from "node:fs";

const agents = new Set(["claude", "codex", "opencode", "antigravity", "agy"]);

// Linux field 2 can contain spaces and parentheses. After its final ')',
// the remaining fields start at 3 (state). Field 22 is ticks since boot,
// independent of wall-clock corrections. Keep its exact decimal value.
export function parseProcStat(stat) {
  const open = stat.indexOf("("),
    close = stat.lastIndexOf(")");
  if (open < 0 || close <= open) return;
  const fields = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  if (!/^\d+$/.test(fields[1]) || !/^\d+$/.test(fields[19])) return;
  return {
    parent: Number(fields[1]),
    name: stat.slice(open + 1, close),
    start: fields[19],
  };
}

function processInfo(pid) {
  try {
    if (process.platform === "linux")
      return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    // On macOS fix the locale and time zone for a stable start stamp.
    const row = execFileSync(
      "/bin/ps",
      ["-p", String(pid), "-o", "ppid=", "-o", "lstart=", "-o", "comm="],
      {
        encoding: "utf8",
        env: { LC_ALL: "C", TZ: "UTC0" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1000,
      },
    )
      .trim()
      .match(
        /^(\d+)\s+([A-Z][a-z]{2} [A-Z][a-z]{2}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.+)$/,
      );
    if (row)
      return {
        parent: Number(row[1]),
        start: row[2],
        name: path.basename(row[3]),
      };
  } catch {
    // Sandboxed hosts can deny process inspection. An unknown parent never ends a wait.
  }
}

// Search once, before a launcher can exit and the wait is reparented.
// Check the PID cheaply on each loop and verify its birth time at heartbeat
// and handoff. A changed name alone does not mean a different process.
export function agentExitCheck(pid = process.ppid, inspect = processInfo) {
  for (let depth = 0; depth < 12 && pid > 1; depth++) {
    const owner = inspect(pid);
    if (!owner) break;
    if (agents.has(owner.name)) {
      return (verifyStart = false) => {
        try {
          process.kill(pid, 0);
        } catch (error) {
          return error.code === "ESRCH";
        }
        if (!verifyStart) return false;
        const current = inspect(pid);
        return !!current && current.start !== owner.start;
      };
    }
    pid = owner.parent;
  }
  return () => false;
}
