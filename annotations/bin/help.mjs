export const version = "1.0.2";
export const commands = {
  open: [
    "<file|folder> [--no-browser] [--port N] [--host IP] [--remote] [--allow-unsafe-host]",
    "Start or reuse a Reader and print its URL.",
    `--no-browser        Skip launching the default browser.
--port N            Listen on this port (default PORT or 4871).
--host IP           Bind to loopback or this computer's Tailscale IPv4
                    (default ANNOTATIONS_HOST or 127.0.0.1).
--remote            Allow external HTTPS assets, including scripts, for this link.
--allow-unsafe-host Permit other specific interfaces. HTTP may expose data and keys.
Keep every link private. Each grants read/write access to the entire listener.`,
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
    'Use - to read JSON from standard input.\nSupply an array like [{"id":"Q1","text":"An answer"}].\nOptional fields are detail, sources and suggestion ({old,new}). Agent defaults to Agent.',
  ],
  wait: [
    "<file> [--agent NAME] [--timeout S]",
    'Wait for an open question, then print list JSON or {"timeout":true}.',
    "Agent defaults to Agent. Timeout is in seconds (default 900). Questions settle for 2 seconds.",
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
    (command === "close" ? "" : " <file> also accepts a sidecar path.");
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
