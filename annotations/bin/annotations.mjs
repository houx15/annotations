#!/usr/bin/env node
import { commands, help, version } from "./help.mjs";
import fs from "node:fs";
import {
  documentPath,
  list,
  answer,
  wait,
  stats,
  read,
} from "../lib/sidecar.mjs";
const [command, ...params] = process.argv.slice(2);
if (
  !command ||
  command === "--help" ||
  command === "--version" ||
  (Object.hasOwn(commands, command) &&
    (params.includes("--help") || params.includes("--version")))
) {
  const showVersion = command === "--version" || params.includes("--version");
  console.log(
    showVersion ? version : help(command === "--help" ? undefined : command),
  );
} else await run();

async function run() {
  const remote = command === "open" && params.includes("--remote");
  if (remote) params.splice(params.indexOf("--remote"), 1);
  let host =
    command === "open" ? process.env.ANNOTATIONS_HOST || undefined : undefined;
  if (["open", "close"].includes(command) && params.includes("--host")) {
    const [, value] = params.splice(params.indexOf("--host"), 2);
    host = value ?? "";
  }
  const [input, ...args] = params;
  const option = (name, fallback) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
  const agent = option("--agent", "Agent");
  const print = (value) => console.log(JSON.stringify(value, null, 2));
  try {
    if (
      ["open", "close"].includes(command) &&
      params.some((p) => p.startsWith("--host="))
    )
      throw Error("Use --host <ip> with a space");
    if (!input && command !== "close")
      throw Error(
        "Usage: annotations open|close|list|answer|wait|stats|export|clean [file]",
      );
    const file = command === "close" ? undefined : documentPath(input);
    switch (command) {
      case "close": {
        const { closeReaders } = await import("../reader/control.mjs");
        const { readerAddress } = await import("../reader/address.mjs");
        const i = params.indexOf("--port");
        const port = i === -1 ? undefined : Number(params[i + 1]);
        const address = readerAddress(host ?? "127.0.0.1", port ?? 4871, true);
        if (i !== -1) params.splice(i, 2);
        if (params.length)
          throw Error("Usage: annotations close [--host <ip>] [--port N]");
        print({ closed: await closeReaders(host && address.host, port) });
        break;
      }
      case "open": {
        const { open } = await import("../reader/server.mjs");
        await open(
          file,
          Number(option("--port", process.env.PORT || 4871)),
          args.includes("--no-browser"),
          remote,
          host,
          args.includes("--allow-unsafe-host"),
        );
        break;
      }
      case "export":
      case "clean": {
        const { transfer } = await import("../lib/export.mjs");
        print(await transfer(file, command));
        break;
      }
      case "list": {
        const result = await list(file, args.includes("--all"));
        if (args.includes("--json")) print(result);
        else
          console.table(
            result.items.map(({ id, status, quote, thread }) => ({
              id,
              status,
              quote,
              message: thread.at(-1)?.text,
            })),
          );
        break;
      }
      case "stats":
        print(stats(read(file)));
        break;
      case "answer":
        print(
          await answer(
            file,
            JSON.parse(fs.readFileSync(args[0] === "-" ? 0 : args[0], "utf8")),
            agent,
          ),
        );
        break;
      case "wait":
        print(await wait(file, agent, Number(option("--timeout", 900))));
        break;
      default:
        throw Error("Unknown command");
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
