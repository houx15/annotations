#!/usr/bin/env node
import { commands, help, version } from "./help.mjs";
import fs from "node:fs";
import { knowledgeCommand, agentBatch } from "../lib/knowledge.mjs";
import {
  documentPath,
  typeOf,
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
    command !== "close" ? process.env.ANNOTATIONS_HOST || undefined : undefined;
  if (
    ["open", "close", "wait", "task"].includes(command) &&
    params.includes("--host")
  ) {
    const [, value] = params.splice(params.indexOf("--host"), 2);
    host = value ?? "";
  }
  const commentsOnly = command === "open" && params.includes("--comments-only");
  if (commentsOnly) params.splice(params.indexOf("--comments-only"), 1);
  const [input, ...args] = params;
  const option = (name, fallback) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
  const agent = option("--agent", "Agent");
  const print = (value) => console.log(JSON.stringify(value, null, 2));
  try {
    if (
      ["open", "close", "wait", "task"].includes(command) &&
      params.some((p) => p.startsWith("--host="))
    )
      throw Error("Use --host <ip> with a space");
    if (command === "kb") {
      const result = knowledgeCommand(params);
      if (result.linked && ["status", "sync"].includes(input)) {
        const { pendingQuestions } = await import("../reader/control.mjs");
        result.pendingQuestions = await pendingQuestions(
          result.notes,
          input === "sync",
        );
      }
      return print(result);
    }
    if (!input && command !== "close")
      throw Error(
        "Usage: annotations open|close|list|task|answer|wait|stats|export|clean [file]",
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
        if (!fs.statSync(file).isDirectory()) typeOf(file);
        const { open } = await import("../reader/server.mjs");
        const unknown = args.find(
          (a) =>
            a.startsWith("--") &&
            ![
              "--comments-only",
              "--port",
              "--allow-unsafe-host",
              "--no-browser",
            ].includes(a),
        );
        if (unknown) throw Error("Unknown open option: " + unknown);
        await open(
          file,
          Number(option("--port", process.env.PORT || 4871)),
          args.includes("--no-browser"),
          remote,
          host,
          args.includes("--allow-unsafe-host"),
          commentsOnly,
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
        if (args.includes("--json")) print(agentBatch(result));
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
      case "task":
      case "wait": {
        const { taskRequest, readyTasks, followReader } =
          await import("../reader/control.mjs");
        const { readerAddress } = await import("../reader/address.mjs");
        const address = readerAddress(
          host ?? "127.0.0.1",
          Number(option("--port", process.env.PORT || 4871)),
          true,
        );
        if (command === "wait") {
          const follow = args.includes("--follow");
          const endpoint =
            follow || host || args.includes("--port") || process.env.PORT
              ? address
              : undefined;
          const warned = new Set();
          print(
            agentBatch(
              await wait(
                file,
                agent,
                Number(option("--timeout", follow ? Infinity : 7200)),
                async (target, ids) => {
                  try {
                    return await readyTasks(endpoint, target, ids);
                  } catch (error) {
                    if (!warned.has(error.message))
                      console.error(
                        "Task ready / 任务等待接手. " + error.message,
                      );
                    warned.add(error.message);
                    return [];
                  }
                },
                follow ? followReader(address, file) : undefined,
              ),
            ),
          );
          break;
        }
        const [op, id] = args;
        const flags = {
          "--port": "port",
          "--agent": "agent",
          "--plan": "plan",
          "--step": "step",
          "--cost": "cost",
          "--title": "title",
          "--summary": "summary",
        };
        const allowed = {
          list: [],
          take: ["plan", "cost"],
          claim: [],
          step: ["step"],
          confirm: ["plan", "cost"],
          fail: ["summary"],
          finish: ["title", "summary"],
        };
        if (!Object.hasOwn(allowed, op) || (op !== "list" && !id))
          throw Error(help("task"));
        const payload = { file, op, id: op === "list" ? undefined : id, agent };
        for (let i = op === "list" ? 1 : 2; i < args.length; i += 2) {
          const field = flags[args[i]];
          if (
            ![...allowed[op], "port", "agent"].includes(field) ||
            !args[i + 1] ||
            args[i + 1].startsWith("--")
          )
            throw Error(help("task"));
          payload[field] = args[i + 1];
        }
        if (op === "finish" && payload.title)
          payload.markdown = fs.readFileSync(0, "utf8");
        print(await taskRequest(address, payload));
        break;
      }
      default:
        throw Error("Unknown command");
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
