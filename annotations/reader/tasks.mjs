import { randomUUID } from "node:crypto";
import { transaction, now, read } from "../lib/sidecar.mjs";
import { authenticCard, createResult, line } from "./results.mjs";

const quietAfter = 15 * 60 * 1000;
const unchanged = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const stale = () => {
  throw Error(
    "Request or task changed. Refresh and check again / 请求或任务已更新，请重新核对",
  );
};
const silent = (task) =>
  task.state === "running" &&
  Date.now() - Date.parse(task.updatedAt) >= quietAfter;

// Only the listener that actually accepted a message can attest to it.
// Keep live claims here, never in a user-editable file or an HTTP response.
export function taskBoard(commentsOnly = false) {
  const receipts = new Map(),
    jobs = new Map();
  function mark(file, item, verify, afterSave) {
    const message = item.thread.at(-1);
    // Keep the restriction if the same document is read through another listener.
    if (commentsOnly) {
      message.commentsOnly = true;
      return;
    }
    message.requestId = randomUUID();
    afterSave(() =>
      receipts.set(message.requestId, {
        file,
        id: item.id,
        index: item.thread.length - 1,
        message: { ...message },
        verify,
      }),
    );
  }
  function valid(file, item, message) {
    const receipt = receipts.get(message?.requestId);
    return (
      receipt &&
      receipt.file === file &&
      receipt.id === item.id &&
      item.thread[receipt.index] === message &&
      unchanged(receipt.message, message)
    );
  }
  function active(file, item, message) {
    const job = jobs.get(message?.task?.id);
    return (
      job &&
      job.file === file &&
      job.itemId === item.id &&
      item.thread[job.index] === message &&
      unchanged(job.message, message) &&
      valid(file, item, item.thread[job.index - 1]) &&
      item.status !== "resolved" &&
      !item.deleted
    );
  }
  function changed(job, data, item) {
    return (
      ["approval", "ready"].includes(job.message.task.state) &&
      !currentApproval(job, data, item)
    );
  }
  function view(file, item, message, data) {
    const task = message.task;
    if (!task) return null;
    if (!active(file, item, message)) {
      if (authenticCard(file, item, task))
        return { ...task, interactive: false };
      if (["approval", "ready", "running"].includes(task.state))
        return {
          state: item.status === "resolved" ? "cancelled" : "expired",
          plan: task.plan,
          interactive: false,
        };
      if (["done", "failed", "cancelled"].includes(task.state))
        return {
          state: task.state,
          plan: task.plan,
          step: task.step,
          resultText:
            task.state === "done" && task.result
              ? [task.result.title, task.result.summary].join(" · ")
              : undefined,
          error: task.error,
          interactive: false,
        };
      return null;
    }
    return {
      ...task,
      interactive: true,
      state: changed(jobs.get(task.id), data, item)
        ? "changed"
        : silent(task)
          ? "quiet"
          : task.state,
      quietAt:
        task.state === "running"
          ? Date.parse(task.updatedAt) + quietAfter
          : undefined,
    };
  }
  function verified(file, item) {
    return item.thread.filter((m) => valid(file, item, m)).map((m) => m.text);
  }
  function queue(file, data) {
    const requests = [],
      ready = [];
    for (const item of data.items) {
      if (item.deleted || item.kind !== "question") continue;
      const m = item.thread.at(-1);
      if (
        item.status === "open" &&
        valid(file, item, m) &&
        !receipts.get(m.requestId).taken
      )
        requests.push({
          id: item.id,
          requestId: m.requestId,
          text: m.text,
          messages: verified(file, item),
          inResult: !!receipts.get(m.requestId).verify,
        });
      for (const msg of item.thread) {
        if (
          msg.task?.state === "ready" &&
          active(file, item, msg) &&
          currentApproval(jobs.get(msg.task.id), data, item)
        )
          ready.push({
            id: item.id,
            taskId: msg.task.id,
            plan: msg.task.plan,
            cost: msg.task.cost,
          });
      }
    }
    return { requests, ready };
  }
  // A decision covers one version of the proposal, request and source.
  function currentApproval(job, data, item) {
    if (job.revised || job.digest !== data.documentHash) return false;
    if (job.threadLength === item.thread.length) return true;
    // Only an explicit new approval can cover a longer thread. Never
    // reactivate a prior claim based on an answer read from disk.
    if (
      job.message.task.state !== "approval" ||
      item.status !== "answered" ||
      item.thread.length < job.threadLength
    )
      return false;
    for (let i = job.threadLength; i < item.thread.length; i += 2) {
      const question = item.thread[i],
        reply = item.thread[i + 1];
      if (
        !valid(job.file, item, question) ||
        reply?.role !== "agent" ||
        reply.task
      )
        return false;
    }
    return true;
  }
  function update(job, message, state, fields = {}) {
    const task = message.task;
    Object.assign(task, fields, {
      state,
      updatedAt: now(),
      revision: randomUUID(),
    });
    if (state !== "running") delete job.token;
    message.text = [
      task.plan,
      task.cost,
      task.state,
      task.step,
      task.error,
      task.result?.title,
      task.result?.summary,
    ]
      .filter(Boolean)
      .join(" · ");
    job.message = structuredClone(message);
    job.afterSave(() => {
      delete job.afterSave;
      jobs.set(task.id, job);
      receipts.get(task.requestId).taken = true;
    });
    return {
      taskId: task.id,
      state,
      plan: task.plan,
      cost: task.cost,
      request: receipts.get(task.requestId).message.text,
      inResult: !!receipts.get(task.requestId).verify,
      token: job.token,
      result: task.result?.name,
    };
  }
  function find(file, data, id, afterSave) {
    const job = jobs.get(id);
    const item = data.items.find((i) => i.id === job?.itemId);
    const message = item?.thread[job?.index];
    if (!job || !item || !active(file, item, message)) stale();
    receipts.get(message.task.requestId).verify?.();
    return { job: { ...job, afterSave }, item, message, task: message.task };
  }
  function decide(file, data, { action, taskId, revision, digest }, afterSave) {
    if (commentsOnly) stale();
    const { job, item, message, task } = find(file, data, taskId, afterSave);
    if (task.revision !== revision || digest !== data.documentHash) stale();
    if (
      action === "decline" &&
      ["approval", "ready", "running"].includes(task.state)
    )
      return update(job, message, "cancelled", { step: null });
    if (action === "retry" || action === "review") {
      if (
        action === "review"
          ? !changed(job, data, item)
          : !silent(task) && task.state !== "failed"
      )
        stale();
      job.revised = false;
      job.digest = data.documentHash;
      job.threadLength = item.thread.length;
      return update(
        job,
        message,
        action === "review" || task.cost ? "approval" : "ready",
        {
          step: null,
          error: null,
        },
      );
    }
    if (task.state !== "approval") stale();
    if (action !== "approve" || !currentApproval(job, data, item)) stale();
    job.threadLength = item.thread.length;
    return update(job, message, "ready");
  }
  function command({
    file,
    op,
    id,
    agent,
    plan,
    cost,
    step,
    summary,
    title,
    markdown,
  }) {
    if (commentsOnly) throw Error("Comments only / 仅批注");
    return transaction(
      file,
      (data, source, doc, disk, afterSave) => {
        if (op === "list") return queue(file, data);
        if (data.export) throw Error("Clean the export first");
        if (op === "take") {
          const receipt = receipts.get(id);
          if (!receipt) throw Error("Unknown request ID / 未知请求 ID");
          const item = data.items.find((i) => i.id === receipt.id);
          if (
            !item ||
            item.deleted ||
            item.kind !== "question" ||
            item.status !== "open" ||
            receipt.taken ||
            !valid(file, item, item.thread.at(-1)) ||
            item.thread.at(-1).requestId !== id
          )
            stale();
          receipt.verify?.();
          const task = {
            id: randomUUID(),
            requestId: id,
            plan: line(plan),
            cost: cost === undefined ? undefined : line(cost, 60),
          };
          const message = {
            role: "agent",
            agent: line(agent, 80),
            at: now(),
            task,
          };
          const job = {
            afterSave,
            file,
            itemId: item.id,
            index: item.thread.length,
            threadLength: item.thread.length + 1,
            digest: data.documentHash,
          };
          if (!task.cost) job.token = randomUUID();
          item.status = "answered";
          item.thread.push(message);
          return update(job, message, task.cost ? "approval" : "running");
        }
        if (op === "claim") {
          const { job, item, message, task } = find(file, data, id, afterSave);
          if (task.state !== "ready" || !currentApproval(job, data, item))
            stale();
          message.agent = line(agent, 80);
          job.token = randomUUID();
          return update(job, message, "running");
        }
        const entry = [...jobs].find(([, j]) => j.token && j.token === id);
        if (!entry) stale();
        const { job, item, message, task } = find(
          file,
          data,
          entry[0],
          afterSave,
        );
        if (task.state !== "running") stale();
        switch (op) {
          case "step":
            if (line(step) === task.step) throw Error("Report a new step");
            return update(job, message, "running", { step: step.trim() });
          case "confirm": {
            const fields = {
              plan: line(plan),
              cost: line(cost, 60),
              step: null,
            };
            job.revised =
              task.cost !== undefined &&
              (task.plan !== fields.plan ||
                task.cost !== fields.cost ||
                job.digest !== data.documentHash);
            job.digest = data.documentHash;
            job.threadLength = item.thread.length;
            return update(job, message, "approval", fields);
          }
          case "fail":
            return update(job, message, "failed", {
              error: line(summary),
              step: null,
            });
          case "finish": {
            const result =
              title !== undefined
                ? createResult(file, item, task, { title, summary, markdown })
                : undefined;
            return update(job, message, "done", {
              result,
              step: result ? null : line(summary),
            });
          }
          default:
            throw Error("Unknown task action");
        }
      },
      { readOnly: op === "list" },
    );
  }
  function pending() {
    // Read each document once, even with a long history of answered questions.
    const checked = new Set();
    for (const { file, taken } of receipts.values()) {
      if (taken || checked.has(file)) continue;
      checked.add(file);
      try {
        for (const item of read(file).items) {
          const latest = item.thread.at(-1);
          if (
            !item.deleted &&
            item.kind === "question" &&
            item.status === "open" &&
            valid(file, item, latest) &&
            !receipts.get(latest.requestId).taken
          )
            return true;
        }
      } catch {
        /* Removed document. */
      }
    }
    for (const job of jobs.values()) {
      if (!["approval", "ready", "running"].includes(job.message.task.state))
        continue;
      try {
        const item = read(job.file).items.find((i) => i.id === job.itemId);
        if (item && active(job.file, item, item.thread[job.index])) return true;
      } catch {
        /* Removed document. */
      }
    }
    return false;
  }
  // Polling by wait is passive. Only an explicit task command resets idle time.
  async function poll(file, ids) {
    if (!ids.some((id) => jobs.get(id)?.file === file)) return;
    return (await command({ file, op: "list" })).ready;
  }
  return { mark, command, decide, view, pending, poll };
}
