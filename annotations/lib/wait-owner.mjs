import { execFileSync } from "node:child_process";
import path from "node:path";

const agents = new Set(["claude", "codex", "opencode", "antigravity", "agy"]);

// BSD and GNU ps both support these fields. Never inspect command arguments.
// Fix the locale and time zone so a running agent keeps the same start stamp.
function processInfo(pid) {
  try {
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
    // Sandboxed hosts can deny ps. An unknown parent never ends a wait.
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
