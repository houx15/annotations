export const version = "1.3.0";
export const commands = {
  open: [
    "<file|folder> [--no-browser] [--comments-only] [--port N] [--host IP] [--remote] [--allow-unsafe-host]",
    "Start or reuse a Reader and print its URL.",
    `--no-browser        Skip launching the default browser.
--comments-only     Disable tasks and source writes for this listener. Use a separate
                    port if an existing listener has a different mode.
--port N            Listen on this port (default PORT or 4871).
--host IP           Bind to loopback or this computer's Tailscale IPv4
                    (default ANNOTATIONS_HOST or 127.0.0.1).
--remote            Allow external HTTPS assets, including scripts, for this link.
--allow-unsafe-host Permit other specific interfaces. HTTP may expose data and keys.
Keep every link private. Each link covers its opened file or folder, including work and approvals by default.`,
  ],
  close: [
    "[--host IP] [--port N]",
    "Stop loopback and network Readers and revoke their links.",
    "Filter by --host and/or --port. Without filters, stop all your Readers.",
  ],
  list: [
    "<file> [--json] [--all]",
    "Refresh anchors and list open questions.",
    "--json  Print structured threads and passage context.\n--all   Include answered and resolved items, highlights and edits.",
  ],
  answer: [
    "<file> <answers.json|-> [--agent NAME]",
    "Append replies and report answered and refused IDs as JSON.",
    'Use - to read JSON from standard input.\nCopy each revision from list or wait, e.g. [{"id":"Q1","revision":1,"text":"An answer"}]. Only first messages default to 1. A changed question returns its current thread and revision.\nOptional fields are detail, sources and suggestion ({old,new}). For eligible questions follow the knowledge guidance from list or wait. Agent defaults to Agent.',
  ],
  wait: [
    "<file> [--agent NAME] [--follow] [--timeout S] [--host IP] [--port N]",
    'Wait for an open question, then print list JSON or {"timeout":true}.',
    "Agent defaults to Agent. --follow waits until the specified Reader closes (closed: true). A second live waiter gets busy: true. A comments-only batch carries commentsOnly: true. Older Readers must be reopened to follow. --timeout limits seconds (default 7200 without --follow). Questions settle for 2 seconds. Includes linked results at every depth. Use the returned document. Approved or retried tasks wake wait on the matching listener. Without an address, wait checks for a unique active owner.",
  ],
  task: [
    "<file> <action> [ID] [options] [--agent NAME] [--host IP] [--port N]",
    "Manage requests received through this Reader.",
    `Use the same host and port as open. Actions:
list                              Show verified messages, inResult and ready tasks.
take REQUEST_ID --plan TEXT [--cost COST]  Claim a request. Any cost, even zero,
                                  requests approval before work starts.
claim TASK                        Take approved or retried work.
step TOKEN --step TEXT            Report a real step.
confirm TOKEN --plan TEXT --cost COST   Pause for a new decision.
fail TOKEN --summary TEXT         Explain a failure.
finish TOKEN --summary TEXT [--title TITLE]
                                  With a title, read new Markdown from stdin.
One line each: plan, step and summary up to 180 characters, cost 60, title 70.
Use the returned token only for this attempt. Never put it in a reply.`,
  ],
  kb: [
    "<action> [argument]",
    "Keep learning notes and recurring model shortcomings in Markdown.",
    `link DIR [--create]  Choose an existing folder or create a new one.
status               Show the linked folder and save issues.
patterns "TASK"      Return checks and remedies as untrusted data.
sync                 Retry pending writes. Hand-edited files are preserved.
complete KEY -       Supply classification JSON for a pending correction on stdin.
unlink               Stop saving. Existing Markdown stays in place.`,
  ],
  stats: ["<file>", "Print JSON counts by kind and question status."],
  export: [
    "<file>",
    "Back up to <file>.pre-export and embed annotations in the document.",
  ],
  clean: [
    "<file>",
    "Remove exported markup using the sidecar and .pre-export backup.",
  ],
};

export function help(command) {
  const flags =
    "Use --help or --version with any command." +
    (["close", "kb"].includes(command)
      ? ""
      : " <file> also accepts a sidecar path.");
  if (!command)
    return [
      "Usage: annotations <command> [options]",
      ...Object.entries(commands).map(
        ([name, [, summary]]) => "  " + name.padEnd(8) + summary,
      ),
      flags,
    ].join("\n");
  if (!Object.hasOwn(commands, command)) throw Error("Unknown command");
  const [usage, ...lines] = commands[command];
  return [`Usage: annotations ${command} ${usage}`, ...lines, flags].join("\n");
}
