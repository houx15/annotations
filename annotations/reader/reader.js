const $ = (id) => document.getElementById(id),
  pop = $("pop"),
  margin = $("margin"),
  article = $("article");
async function request(path, options) {
  try {
    return await window.readerFetch(path, options);
  } catch (error) {
    if (error.name !== "AbortError") disconnected();
    throw error;
  }
}
const params = new URLSearchParams(location.search);
const rootFile = params.get("file");
const resultIds = params.getAll("result");
const file = resultIds.length
  ? JSON.stringify([rootFile, ...resultIds])
  : rootFile;
const documentQuery = (ids) =>
  "?file=" +
  encodeURIComponent(rootFile) +
  ids.map((id) => "&result=" + encodeURIComponent(id)).join("");
const query = documentQuery(resultIds);
let restoreNote = params.get("focus"),
  quietTimer;
const annotationOnly = () => data.commentsOnly;

const zh = (localStorage.language || navigator.language).startsWith("zh");
const t = (en, cn) => (zh ? cn : en);
const narrow = matchMedia("(max-width: 740px)");
const notes = $("notes");
function showNotes(open) {
  margin.hidden = !open;
  document.querySelector("main").classList.toggle("closed", !open);
  notes.setAttribute("aria-expanded", String(open));
  notes.textContent = open ? t("Hide notes", "收起批注") : t("Notes", "批注");
  layout();
}
notes.onclick = () => showNotes(margin.hidden);
narrow.onchange = () => showNotes(!narrow.matches);

function focusNote(id) {
  if (!$(id)) {
    $("filter").value = "all";
    cards();
  }
  const card = $(id);
  if (!card) return;
  showNotes(true);
  card.focus({ preventScroll: true });
  if (narrow.matches) {
    margin.scrollTop = card.offsetTop - 12;
    // Leave the passage above the sheet, including when a live answer arrives.
    const top = tops[id] + (frame ? $("paper").offsetTop : 0);
    if (top - scrollY > innerHeight * 0.5) scrollTo(0, top - 160);
  } else card.scrollIntoView({ block: "nearest" });
}
const remote = params.get("remote") === "1";
const preference = "annotations.https:" + file;
// The server sets the page CSP on navigation. Restore the saved choice
// before fetching a document so it is only mounted once.
const restoring = file && !remote && localStorage.getItem(preference) === "1";
if (restoring) location.replace(query + "&remote=1");
function allowRemote(allow) {
  if (allow) localStorage.setItem(preference, "1");
  else localStorage.removeItem(preference);
  location.replace(query + (allow ? "&remote=1" : ""));
}
$("remote").checked = remote;
$("remoteLabel").textContent = t(
  "Allow HTTPS assets for this report",
  "允许此报告加载 HTTPS 资源",
);
$("remote").onchange = (e) => allowRemote(e.target.checked);
$("allowRemote").onclick = () => allowRemote(true);
$("allowRemote").textContent = t("Allow for this file", "允许此文件加载");
const blockedHosts = new Set();
let blockedRequests = 0;
function reportBlocked(url) {
  if (remote || typeof url !== "string" || !url.startsWith("https://")) return;
  let host;
  try {
    host = new URL(url).host;
  } catch {
    return;
  }
  blockedHosts.add(host);
  blockedRequests++;
  const hosts =
    [...blockedHosts].slice(0, 3).join(", ") +
    (blockedHosts.size > 3 ? "…" : "");
  $("blockedText").textContent = t(
    `Blocked ${blockedRequests} HTTPS request${blockedRequests === 1 ? "" : "s"} to ${hosts}.`,
    `已拦截 ${blockedRequests} 个发往 ${hosts} 的 HTTPS 请求。`,
  );
  $("blocked").hidden = false;
}
const colors = {
  sage: "#b5c4a8",
  sand: "#d9c9a8",
  rose: "#d4b2ad",
  lavender: "#bdb5cc",
  blue: "#9fb1c2",
};
let data = {},
  surface,
  frame,
  tops = {},
  selection,
  timer,
  toastTimer,
  seq = 0;
function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}
function button(label, fn, cls) {
  const b = el("button", label, cls);
  b.onclick = async (e) => {
    e.stopPropagation();
    b.disabled = true;
    try {
      await fn(e);
    } catch (err) {
      toast(err.message);
    } finally {
      b.disabled = false;
    }
  };
  return b;
}
function toast(message, undo) {
  if (
    connection &&
    /Failed to fetch|Session ended|aborted|timed out/i.test(message)
  )
    return;
  clearTimeout(toastTimer);
  const box = $("toast");
  box.replaceChildren(message);
  if (undo)
    box.append(
      button(t("Undo", "撤销"), () => {
        box.hidden = true;
        return undo();
      }),
    );
  box.hidden = false;
  toastTimer = setTimeout(() => (box.hidden = true), 10000);
}
async function api(endpoint, payload, passive) {
  const res = await request(
    endpoint + query + (payload ? "" : "&digest=" + (data.documentHash || "")),
    payload
      ? {
          method: "POST",
          signal: AbortSignal.timeout(15000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      : passive
        ? { headers: { "X-Annotations-Passive": "1" } }
        : {},
  );
  if (!res.ok) throw Error(await res.text());
  try {
    return await res.json();
  } catch (error) {
    // The response can also break after the headers have arrived.
    disconnected();
    throw error;
  }
}
async function change(action, fields = {}) {
  const result = await api("/change", {
    action,
    digest: data.documentHash,
    ...fields,
  });
  if (result.savedEarlier)
    throw Error(
      t(
        "The original comment was saved. Your edits are unsent.",
        "原批注已保存，修改的内容尚未发送。",
      ),
    );
  // A successful write is final even if the subsequent refresh drops.
  try {
    await load();
  } catch (error) {
    if (!connection) toast(error.message);
    return result;
  }
  if (action === "ask" && (narrow.matches || margin.hidden))
    focusNote(result.id);
  if (action === "delete" && !data.items.length && narrow.matches)
    showNotes(false);
  return result;
}
function send(msg) {
  if (frame) frame.contentWindow.postMessage(msg, "*");
  else surface?.receive(msg);
}
// Align text with its enclosing tag, so a generated SVG label cannot stand
// in for the same words inside a paragraph. Only unchanged runs are selectable.
function alignFrame(live) {
  const symbols = new Map();
  function encode({ plain, tags }) {
    const result = plain.split("");
    for (const [start, end, tag] of tags) {
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end > plain.length
      )
        continue;
      for (let i = start; i < end; i++) {
        const key = tag + "\0" + plain[i];
        if (!symbols.has(key))
          symbols.set(key, String.fromCharCode(symbols.size + 33));
        result[i] = symbols.get(key);
      }
    }
    return result.join("");
  }
  const runs = [];
  let source = 0,
    screen = 0;
  const diff = new ReaderDiff();
  for (const [op, text] of diff.diff_main(encode(data), encode(live), false)) {
    if (!op) runs.push({ source, screen, length: text.length });
    if (op !== 1) source += text.length;
    if (op !== -1) screen += text.length;
  }
  return function map(a, from, to) {
    const run = runs.find(
      (r) => r[from] <= a.start && a.end <= r[from] + r.length,
    );
    if (!run) return null;
    const delta = run[to] - run[from];
    return { ...a, start: a.start + delta, end: a.end + delta };
  };
}
let frameMap;
function paint() {
  const items = [];
  if (frame && !frameMap) return;
  for (const { id, anchor, color, kind } of data.items) {
    if (anchor.state === "orphaned") continue;
    const mapped = frame ? frameMap(anchor, "source", "screen") : anchor;
    if (mapped) items.push({ id, anchor: mapped, color: color || kind });
  }
  send({ kind: "paint", items });
}
function origin() {
  return frame ? frame.getBoundingClientRect().top : 0;
}
function surfaceEvent(m) {
  if (m.kind === "blocked") return reportBlocked(m.url);
  if (m.kind === "ready") {
    if (frame) {
      if (typeof m.plain !== "string" || !Array.isArray(m.tags)) return;
      frameMap = alignFrame(m);
    }
    paint();
  }
  if (m.kind === "positions") {
    tops = m.tops;
    if (frame && Number.isFinite(m.height))
      frame.style.height = Math.min(2e6, m.height) + "px";
    layout();
    if (restoreNote && /^Q[1-9]\d*$/.test(restoreNote)) {
      const id = restoreNote;
      restoreNote = null;
      focusNote(id);
      if (tops[id] != null) {
        scrollTo(0, tops[id] + (frame ? $("paper").offsetTop : 0) - 160);
        send({ kind: "jump", id });
      }
    }
  }
  if (m.kind === "focus" && /^[QHE]\d+$/.test(m.id)) focusNote(m.id);
  if (m.kind === "select") {
    if (data.documentType === "markdown" && data.export) return;
    const mapped = frame ? frameMap?.(m.anchor, "screen", "source") : m.anchor;
    if (
      !mapped ||
      data.plain.slice(mapped.start, mapped.end).replace(/\s/g, " ") !==
        m.anchor.quote
    ) {
      closePop(false);
      toast(
        t(
          "Generated or ambiguous text. Select a longer passage from the report.",
          "无法定位动态或重复文字，请选择更长的原文。",
        ),
      );
      return;
    }
    const { start, end } = mapped;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end > data.plain.length
    )
      return;
    if (narrow.matches && !margin.hidden) showNotes(false);
    selection = {
      start,
      end,
      digest: data.documentHash,
      quote: data.plain.slice(start, end).replace(/\s/g, " "),
      lines: m.anchor.sourceLines,
      rect: {
        top: m.rect.top + origin() + scrollY,
        bottom: m.rect.bottom + origin() + scrollY,
        left: m.rect.left + (frame?.getBoundingClientRect().left || 0),
        width: m.rect.width,
      },
    };
    menu();
    if (frame) {
      pop.tabIndex = -1;
      pop.focus({ preventScroll: true });
    }
  }
  if (m.kind === "clear") closePop(false);
  if (m.kind === "key") shortcut(m.key);
}
window.surfaceEvent = surfaceEvent;
window.onmessage = (e) => {
  if (
    frame &&
    e.source === frame.contentWindow &&
    ["ready", "positions", "focus", "select", "clear", "blocked"].includes(
      e.data?.kind,
    )
  )
    surfaceEvent(e.data);
};
function place() {
  if (!selection || pop.hidden) return;
  const r = selection.rect,
    above = r.top - scrollY - 10,
    below = r.bottom - scrollY + 10;
  pop.style.maxHeight = "";
  const height = pop.offsetHeight;
  const limit = document.querySelector("header").offsetHeight + 4;
  const up =
    above - height >= limit ||
    (innerHeight - below < height && above - limit > innerHeight - below);
  pop.style.maxHeight =
    Math.max(45, up ? above - limit : innerHeight - below - 6) + "px";
  pop.style.top = (up ? above - pop.offsetHeight : below) + "px";
  pop.style.left =
    Math.max(
      8,
      Math.min(
        innerWidth - pop.offsetWidth - 8,
        r.left + r.width / 2 - pop.offsetWidth / 2,
      ),
    ) + "px";
}
function closePop(clear = true) {
  clearTimeout(timer);
  pop.hidden = true;
  pop.replaceChildren();
  selection = null;
  if (clear) send({ kind: "clear" });
}
function show(...nodes) {
  clearTimeout(timer);
  pop.hidden = false;
  pop.className = "";
  pop.replaceChildren(...nodes);
  place();
}
function menu() {
  const icons = [
    "M3 4h18v13H10l-5 4v-4H3z",
    "M5 17l-2 4h5l12-12-5-5z M11 8l5 5",
    "M4 16l-1 5 5-1 13-13-5-5z M13 5l5 5",
  ];
  show(
    ...[t("Ask", "提问"), t("Highlight", "高亮"), t("Edit", "编辑")]
      .slice(0, annotationOnly() ? 2 : 3)
      .map((label, i) => {
        const b = button(label, [ask, highlight, edit][i]);
        b.insertAdjacentHTML(
          "afterbegin",
          '<svg viewBox="0 0 24 24"><path d="' + icons[i] + '"/></svg>',
        );
        return b;
      }),
  );
}
// After a stale selection, every new Ask for this document edits the same
// draft until it is sent or cleared. The new selection supplies the anchor.
const movedDraft = "annotations.reselect:" + file;
function newSubmissionId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
// Keep the attempt ID alongside the draft. Only a user action retries a
// submission. If the server already committed it, the same ID is harmless.
function draftButton(input, key, label, submit, cls) {
  const attempt = "annotations.pending:" + key;
  const save = button(
    label,
    async () => {
      if (!input.value.trim() || connection === "ended") return;
      let id = sessionStorage.getItem(attempt);
      if (!id) {
        id = newSubmissionId();
        sessionStorage.setItem(attempt, id);
      }
      input.readOnly = true;
      try {
        await submit(input.value, id);
        sessionStorage.removeItem(attempt);
        sessionStorage.removeItem(key);
        if (sessionStorage.getItem(movedDraft) === key)
          sessionStorage.removeItem(movedDraft);
      } catch (error) {
        if (!connection) {
          sessionStorage.removeItem(attempt);
          save.textContent = label;
          if (error.message === "The file changed, select again") {
            sessionStorage.setItem(key, input.value);
            sessionStorage.setItem(movedDraft, key);
          }
          throw error;
        }
        save.textContent = t("Retry save", "重试保存");
      } finally {
        input.readOnly = false;
      }
    },
    cls,
  );
  save.classList.add("send-comment");
  if (sessionStorage.getItem(attempt))
    save.textContent = t("Retry save", "重试保存");
  // Editing does not prove the previous save failed. Keep its ID for retry.
  input.oninput = () => sessionStorage.setItem(key, input.value);
  return save;
}
function compose(action, initial, submit, label = t("Send", "发送")) {
  const s = selection;
  let key = JSON.stringify([file, s.start, s.quote, action]);
  if (action === "ask") {
    const previous = sessionStorage.getItem(movedDraft);
    if (previous && sessionStorage.getItem(previous)) key = previous;
    else if (previous) sessionStorage.removeItem(movedDraft);
  }
  const input = el("textarea");
  input.rows = action === "edit" ? 5 : 3;
  input.value = sessionStorage.getItem(key) ?? initial;
  let save;
  if (action === "edit") {
    input.oninput = () => sessionStorage.setItem(key, input.value);
    save = button(
      label,
      async () => {
        await submit(input.value, s);
        sessionStorage.removeItem(key);
        closePop();
      },
      "primary",
    );
  } else {
    save = draftButton(
      input,
      key,
      label,
      async (text, submissionId) => {
        await submit(text, s, submissionId);
        if (selection === s) closePop();
      },
      "primary",
    );
  }
  input.onkeydown = (e) => {
    if (
      action !== "edit" &&
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.isComposing
    ) {
      e.preventDefault();
      save.click();
    }
  };
  show(
    el("div", s.quote, "quote"),
    input,
    save,
    button(t("Cancel", "取消"), () => closePop()),
  );
  pop.className = "wide";
  place();
  input.focus({ preventScroll: true });
  return input;
}
function ask() {
  compose("ask", "", (text, s, submissionId) =>
    change("ask", { ...s, text, submissionId }),
  );
}
async function highlight() {
  const s = selection;
  s.submissionId ??= newSubmissionId();
  const { id } = await change("highlight", {
    ...s,
    color: localStorage.color || "sage",
  });
  if (s !== selection) return;
  show(
    ...Object.entries(colors).map(([color, hex]) => {
      const b = button(
        "",
        async () => {
          localStorage.color = color;
          await change("color", { id, color });
          closePop();
        },
        "swatch",
      );
      b.style.background = hex;
      b.title = color;
      return b;
    }),
    button(t("Add note", "添加笔记"), () =>
      compose("note", "", (text, _, submissionId) =>
        change("note", { id, text, submissionId }),
      ),
    ),
  );
  timer = setTimeout(closePop, 3000);
}
function edit() {
  if (annotationOnly()) return;
  const s = selection;
  const before = frame
    ? s.quote
    : s.lines
      ? data.source
          .split("\n")
          .slice(s.lines[0] - 1, s.lines[1])
          .join("\n")
          .replace(/\r$/, "")
      : null;
  if (before === null)
    throw Error(t("No source lines for this passage", "无法定位源文件行"));
  const input = compose(
    "edit",
    before,
    async (text, s) => {
      try {
        await change("edit", { ...s, before, text });
      } catch (e) {
        if (e.message.includes("uniquely") && !pop.querySelector(".convert")) {
          pop.append(
            button(
              t("Ask agent instead", "请智能体修改"),
              () =>
                compose(
                  "ask",
                  t("Please change this to ", "请修改为 ") + text,
                  (text, s, submissionId) =>
                    change("ask", { ...s, text, submissionId }),
                ),
              "convert",
            ),
          );
          place();
        }
        throw e;
      }
    },
    t("Save", "保存"),
  );
  const i = input.value.indexOf(s.quote);
  if (i >= 0) input.setSelectionRange(i, i + s.quote.length);
}
function suggestion(card, item, index) {
  const s = item.thread[index].suggestion;
  card.append(el("del", s.old), el("ins", s.new));
  if (s.state === "pending" && annotationOnly()) return;
  if (s.state === "pending")
    for (const [action, label] of [
      ["accept", t("Accept", "接受")],
      ["reject", t("Reject", "拒绝")],
    ])
      card.append(
        button(label, async () => {
          try {
            await change(action, { id: item.id, index });
          } catch (error) {
            // Older sidecars may already contain proposals spanning formatting.
            if (
              action === "accept" &&
              !frame &&
              error.message.includes("formatting") &&
              !card.querySelector(".manual")
            ) {
              card.append(
                button(
                  t("Edit source block", "编辑源码段落"),
                  () => {
                    const rect = card.getBoundingClientRect();
                    selection = {
                      ...item.anchor,
                      lines: item.anchor.sourceLines,
                      digest: data.documentHash,
                      rect: {
                        left: rect.left,
                        width: rect.width,
                        top: rect.top + scrollY,
                        bottom: rect.top + scrollY + 20,
                      },
                    };
                    edit();
                    pop.querySelector("textarea").before(el("ins", s.new));
                    place();
                  },
                  "manual",
                ),
              );
            }
            throw error;
          }
        }),
      );
  else
    card.append(
      el(
        "small",
        s.state === "accepted"
          ? t("Accepted", "已接受")
          : t("Rejected", "已拒绝"),
      ),
    );
}
function editCard(card, item) {
  card.append(el("del", item.before), el("ins", item.after));
  if (item.status === "applied" && !annotationOnly())
    card.append(
      button(t("Revert", "还原"), () => change("revert", { id: item.id })),
    );
}
function shortcut(key) {
  if (key === "Escape") {
    $("toast").hidden = true;
    return closePop();
  }
  if (selection && $("shortcuts").checked && !pop.querySelector("textarea"))
    ({ a: ask, h: highlight, e: edit })[key.toLowerCase()]?.();
}
document.onkeydown = (e) => {
  if (!e.metaKey && !e.ctrlKey && !e.altKey) {
    if (
      selection &&
      $("shortcuts").checked &&
      !pop.querySelector("textarea") &&
      /^[ahe]$/i.test(e.key)
    )
      e.preventDefault();
    shortcut(e.key);
  }
};
document.onmousedown = (e) => {
  if (!pop.contains(e.target)) closePop(false);
};
document.onselectionchange = () => {
  if (
    !frame &&
    getSelection().isCollapsed &&
    !pop.querySelector("textarea") &&
    !pop.querySelector(".swatch")
  )
    closePop(false);
};
pop.onmousedown = (e) => {
  if (e.target.tagName !== "TEXTAREA") e.preventDefault();
};
function layout() {
  if (margin.hidden) return;
  if (narrow.matches) {
    margin.style.minHeight = "";
    return;
  }
  let y = margin.querySelector(":scope > h3")?.offsetHeight + 36 || 18;
  for (const card of margin.querySelectorAll(".card")) {
    if (card.classList.contains("after-orphans")) y += 34;
    const top = tops[card.id] ?? 0;
    y = Math.max(
      y,
      top + (frame ? $("paper").offsetTop : 0) - margin.offsetTop,
    );
    card.style.top = y + "px";
    y += card.offsetHeight + 12;
  }
  margin.style.minHeight = y + "px";
}
const resize = new ResizeObserver(layout);
function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "icon");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", "#icon-" + name);
  svg.append(use);
  return svg;
}
function answerBody(html) {
  const body = el("div", null, "answer-body");
  body.innerHTML = html;
  for (const link of body.querySelectorAll("a[href]")) {
    if (link.getAttribute("href").startsWith("#")) continue;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  return body;
}
const taskLabels = {
  expired: t("Session ended", "会话已结束"),
  changed: t("Content changed", "内容有变"),
  approval: t("Waiting for approval", "等你确认"),
  ready: t("Waiting for agent", "等待接手"),
  running: t("In progress", "进行中"),
  quiet: t("No recent activity", "没有动静"),
  done: t("Done", "已完成"),
  failed: t("Failed", "失败"),
  cancelled: t("Cancelled", "已取消"),
};
function unfinished(item) {
  return item.thread.flatMap((m) =>
    m.role === "agent" &&
    m.task?.interactive &&
    ["approval", "changed", "ready", "running", "quiet"].includes(m.task.state)
      ? [m.task.state]
      : [],
  );
}
function taskBody(task, item, index) {
  const body = el("div", null, "task");
  const plan = el(
    "p",
    task.plan + (task.cost ? t(" · Cost ", " · 费用 ") + task.cost : ""),
  );
  body.append(plan);
  const label = taskLabels[task.state];
  const status = el("div", null, "task-status " + task.state);
  status.setAttribute("role", "status");
  status.append(el("strong", label));
  if (task.step || task.error)
    status.append(el("span", task.step || task.error));
  body.append(status);
  const decision = (action, label, cls) =>
    button(
      label,
      () => change(action, { taskId: task.id, revision: task.revision }),
      cls,
    );
  if (
    task.state === "expired" &&
    !data.commentsOnly &&
    item.thread[index - 1]?.role === "user" &&
    item.status === "answered" &&
    item.thread.filter((m) => m.role === "agent" && m.task).at(-1)?.task ===
      task
  )
    status.append(
      button(t("Send again", "重新发送"), () => {
        // Earlier text may be imported. Only the reader can send the draft.
        const reply = $(item.id).querySelector("textarea");
        let start = index - 1;
        while (start > 0 && !item.thread[start - 1].task) start--;
        const draft = item.thread
          .slice(start, index)
          .filter((m) => m.role === "user")
          .map((m) => m.text)
          .join("\n\n");
        if (!reply.value.startsWith(draft))
          reply.value = [draft, reply.value].filter(Boolean).join("\n\n");
        reply.oninput();
        reply.focus();
        reply.setSelectionRange(0, 0);
        reply.scrollTop = 0;
      }),
    );
  if (task.interactive && ["approval", "changed"].includes(task.state)) {
    const row = el("div", null, "task-actions");
    row.append(
      task.state === "changed"
        ? decision("review", t("Review again", "重新确认"), "primary")
        : decision("approve", t("Approve", "同意"), "primary"),
      decision("decline", t("Decline", "不做")),
    );
    body.append(row);
  }
  if (task.interactive && ["failed", "quiet"].includes(task.state))
    status.append(decision("retry", t("Retry", "重试")));
  if (task.interactive && ["ready", "running", "quiet"].includes(task.state))
    status.append(decision("decline", t("Cancel", "不做")));
  if (task.resultText) body.append(el("p", task.resultText));
  if (task.state === "done" && task.result) {
    const result = task.result;
    const open = button(
      "",
      async () => {
        const target = documentQuery([...resultIds, result.id]);
        const response = await request("/state" + target);
        if (!response.ok) throw Error(t("Result unavailable.", "成果不可用。"));
        history.replaceState(
          null,
          "",
          query +
            "&focus=" +
            encodeURIComponent(item.id) +
            (remote ? "&remote=1" : ""),
        );
        location.assign(target + (remote ? "&remote=1" : ""));
      },
      "result-card",
    );
    const text = el("span");
    text.append(el("strong", result.title), el("small", result.summary));
    open.append(icon("document"), text, icon("next"));
    body.append(open);
  }
  return body;
}
function originLink(parent) {
  let back = $("origin-link");
  if (!back) {
    back = el("button");
    back.id = "origin-link";
    $("paper").prepend(back);
  }
  back.onclick = () =>
    location.assign(
      documentQuery(resultIds.slice(0, -1)) +
        (remote ? "&remote=1" : "") +
        (parent.id ? "&focus=" + encodeURIComponent(parent.id) : ""),
    );
  back.replaceChildren(
    icon("back"),
    el(
      "span",
      t("Back to ", "返回原文 · ") +
        parent.document +
        (parent.id ? " · " + parent.id : ""),
    ),
  );
  back.title = parent.quote || "";
}
function cardFor(item) {
  const { id, kind, anchor, status, thread } = item;
  const card = el("div", null, "card");
  card.id = id;
  card.tabIndex = 0;
  const active = unfinished(item);
  const state =
    active.find((s) => s === "approval") ??
    active.at(-1) ??
    (status === "answered"
      ? thread.filter((m) => m.role === "agent" && m.task).at(-1)?.task.state
      : null);
  const meta = el("div", null, "meta");
  meta.append(
    el("span", null, "dot " + status),
    id +
      " · " +
      (taskLabels[state] ??
        {
          open: t("Open", "待回答"),
          answered: t("Answered", "已回答"),
          resolved: t("Resolved", "已解决"),
          none: t("Highlight", "高亮"),
          applied: t("Edit", "编辑"),
          reverted: t("Reverted", "已还原"),
        }[status]),
  );
  if (kind === "highlight") {
    const swatch = meta.firstElementChild;
    swatch.style.background = swatch.style.borderColor =
      colors[item.color] || colors.sage;
  }
  const quote = el("div", anchor.quote, "quote");
  quote.style.borderColor = colors[item.color] || "#9fb1c2";
  card.append(meta, quote);
  const original = thread.find((m) => m.role === "agent" && m.task?.result)
    ?.task.result.quote;
  if (original && original !== anchor.quote)
    card.append(el("small", t("Original passage · ", "原引文 · ") + original));
  else if (original && anchor.state === "moved")
    card.append(el("small", t("Passage moved", "原文位置已更新")));
  card.onclick = (e) => {
    if (e.target.closest("button,textarea,a,summary") || tops[id] == null)
      return;
    scrollTo({
      top: tops[id] + (frame ? $("paper").offsetTop : 0) - 160,
      behavior: "smooth",
    });
    send({ kind: "jump", id });
  };
  for (const [index, m] of thread.entries()) {
    const agent = m.role === "agent";
    const message = el("div", null, "message");
    const avatar = el("span", null, agent ? "avatar bot" : "avatar");
    avatar.setAttribute("role", "img");
    avatar.setAttribute(
      "aria-label",
      agent ? m.agent || t("AI assistant", "智能体") : t("Reader", "读者"),
    );
    const symbol = agent ? "bot" : "user-round";
    const hasIcon = $("icon-" + symbol);
    if (hasIcon) avatar.append(icon(symbol));
    else message.style.display = "block";
    const time = new Date(m.at).toLocaleTimeString();
    const content = el("div", null, "message-content");
    message.append(
      ...(hasIcon ? [avatar] : []),
      el(
        "small",
        agent
          ? m.agent + " · " + time
          : hasIcon
            ? time
            : t("Reader", "读者") + " · " + time,
      ),
      content,
    );
    card.append(message);
    if (!agent) content.append(el("p", m.text, "user-text"));
    else {
      content.append(
        m.task ? taskBody(m.task, item, index) : answerBody(m.html),
      );
      if (m.detailHtml || m.detail) {
        const more = el("details");
        more.append(
          el("summary", t("More", "详情")),
          m.detailHtml
            ? answerBody(m.detailHtml)
            : el("div", m.detail, "user-text"),
        );
        content.append(more);
      }
      for (const src of m.sources || []) {
        const ref = el("small", src, "source");
        if (/^https?:\/\//i.test(src.trim())) {
          const a = el("a", src);
          a.href = src.trim();
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          ref.replaceChildren(a);
        }
        content.append(ref);
      }
      if (m.suggestion) suggestion(content, item, index);
    }
  }
  if (item.knowledge && !annotationOnly()) {
    const group = el("div", null, "knowledge");
    for (const [field, label] of [
      ["lesson", t("Learning", "学习")],
      ["pattern", t("Model shortcoming", "模型不足")],
    ]) {
      const value = item.knowledge[field];
      const toggle = button(label, () =>
        change("knowledge", { id, field, value: !value }),
      );
      toggle.setAttribute("aria-pressed", String(value));
      group.append(toggle);
    }
    card.append(group);
    if (item.knowledge.error) {
      const warning = el(
        "small",
        item.knowledge.error === "heading"
          ? t(
              "Restore the Cases heading, then run annotations kb sync.",
              "请恢复“案例”标题，再运行 annotations kb sync。",
            )
          : t(
              "Note not saved. Check the folder and retry with annotations kb sync.",
              "笔记未保存。请检查目录后用 annotations kb sync 重试。",
            ),
        "knowledge-error",
      );
      warning.setAttribute("role", "status");
      card.append(warning);
    }
  }
  if (kind === "question" && status === "open") {
    const slot = el("div", null, "presence");
    slot.setAttribute("role", "status");
    card.append(slot);
  }
  if (kind === "edit") editCard(card, item);
  if (status === "answered" || kind === "highlight") {
    const reply = el("textarea");
    reply.placeholder = t("Ask a follow-up…", "继续提问…");
    // A reply may already be visible after reconnecting even if its POST
    // response never arrived. Do not restore it as a draft on the next turn.
    const pending = "annotations.pending:" + file + id;
    const sent = sessionStorage.getItem(pending);
    if (
      sent &&
      thread.some(
        (m) => m.submissionId === sent && m.text === sessionStorage[file + id],
      )
    ) {
      sessionStorage.removeItem(pending);
      sessionStorage.removeItem(file + id);
    }
    reply.value = sessionStorage[file + id] || "";
    const submit = draftButton(
      reply,
      file + id,
      t("Reply", "追问"),
      (text, submissionId) => change("reply", { id, text, submissionId }),
    );
    reply.onkeydown = (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submit.click();
      }
    };
    card.append(reply, submit);
  }
  if (kind === "question" && status !== "resolved")
    card.append(button(t("Resolve", "解决"), () => change("resolve", { id })));
  const remove = button(
    "",
    async () => {
      await change("delete", { id });
      toast(t("Deleted", "已删除"), () => change("undo", { id }));
    },
    "delete",
  );
  remove.title = t("Delete", "删除");
  remove.setAttribute("aria-label", remove.title);
  if ($("icon-trash")) remove.append(icon("trash"));
  else remove.textContent = remove.title;
  card.append(remove);
  return card;
}
function cards() {
  const filter = $("filter").value;
  const items = data.items
    .filter((i) => filter === "all" || [i.status, i.kind].includes(filter))
    .sort(
      (a, b) =>
        Number(b.anchor.state === "orphaned") -
          Number(a.anchor.state === "orphaned") ||
        a.anchor.start - b.anchor.start,
    );
  const children = [];
  const typing = document.activeElement?.closest(".card textarea");
  const selection = typing && [typing.selectionStart, typing.selectionEnd];
  if (items[0]?.anchor.state === "orphaned")
    children.push(el("h3", t("Passage no longer found", "未找到原文")));
  resize.disconnect();
  for (const [index, item] of items.entries()) {
    const existing = $(item.id),
      key = JSON.stringify(item);
    const card = existing?.dataset.key === key ? existing : cardFor(item);
    if (existing && card !== existing && item.status === "answered")
      card.classList.add("pulse");
    card.dataset.key = key;
    card.classList.toggle(
      "after-orphans",
      item.anchor.state !== "orphaned" &&
        items[index - 1]?.anchor.state === "orphaned",
    );
    children.push(card);
    resize.observe(card);
  }
  if (
    children.some((n, i) => margin.children[i] !== n) ||
    children.length !== margin.children.length
  )
    margin.replaceChildren(...children);
  if (typing && !typing.isConnected) {
    const input = $(typing.closest(".card")?.id)?.querySelector("textarea");
    if (input) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(...selection);
    }
  }
  margin.dataset.empty = t("No matching notes", "暂无符合条件的批注");
  watch();
  layout();
}
let receivedAt;
async function copyPrompt() {
  // Quote shell metacharacters even if the user runs the embedded command.
  const path = /^[a-zA-Z0-9_./ -]+$/.test(rootFile)
    ? JSON.stringify(rootFile)
    : "'" + rootFile.replaceAll("'", "'\\''") + "'";
  const host = location.hostname.replace(/^\[|\]$/g, "");
  const wait = `annotations wait ${path} --follow --host ${host} --port ${location.port || 80}`;
  const prompt = annotationOnly()
    ? t(
        `Use the annotations skill, starting with ${wait}, to answer open and future questions only in this comments-only Reader.`,
        `请使用 annotations 技能，先运行 ${wait}，在此仅批注阅读器中只回答已有和后续问题。`,
      )
    : t(
        `Use the annotations skill, starting with ${wait}, to answer open questions and keep answering as I annotate.`,
        `请使用 annotations 技能，先运行 ${wait}，回答待回答的批注并继续边批边答。`,
      );
  if (navigator.clipboard) await navigator.clipboard.writeText(prompt);
  else {
    // HTTP on a private network may lack the async clipboard API.
    const input = el("textarea");
    input.value = prompt;
    input.style.position = "fixed";
    document.body.append(input);
    try {
      input.select();
      if (!document.execCommand("copy"))
        throw Error(t("Copy failed", "复制失败"));
    } finally {
      input.remove();
    }
  }
}
function watch() {
  if (!data.items) return;
  const time = data.serverTime + Date.now() - receivedAt;
  const age = (mark) => time - Date.parse(mark?.heartbeat);
  const waiting = [data.watch, data.rootWatch].find(
    (mark) => age(mark) >= 0 && age(mark) < 25000,
  );
  const open = data.items.filter(
    (i) => i.kind === "question" && i.status === "open",
  );
  const marks = [
    data.writing,
    ...(Array.isArray(data.otherWriters) ? data.otherWriters : []),
  ].filter((b) => Array.isArray(b?.ids));
  const live = (mark) => age(mark) >= 0 && age(mark) < 300000;
  const handoff =
    age(data.handoff) >= 0 && age(data.handoff) < 25000 ? data.handoff : null;
  const active = handoff ?? marks.find(live);
  const cards = open.map((item) => {
    const batch = marks.find((b) => b.ids.includes(item.id));
    const writer = live(batch) ? batch : null;
    const agent =
      writer?.agent ?? waiting?.agent ?? (batch ? null : active?.agent);
    return { item, batch, writer, agent };
  });
  // Show a single invitation. A follow-up can make an older card newest.
  const newest = cards
    .filter((c) => !c.agent)
    .reduce(
      (last, { item }) =>
        !last || item.thread.at(-1)?.at >= last.thread.at(-1)?.at ? item : last,
      null,
    );
  for (const { item, batch, writer, agent } of cards) {
    const slot = $(item.id)?.querySelector(":scope > .presence");
    if (!slot) continue;
    let message;
    if (writer && writer.ids[0] === item.id)
      message = agent + t(" is writing", " 正在回答");
    else if (agent) message = t(`Waiting for ${agent}`, `等待 ${agent} 回答`);
    else if (item !== newest) message = "";
    else if (batch) message = t("Taking longer than usual", "这次回答比平时慢");
    else message = t("Saved · No AI answering yet", "已保存，还没有 AI 在回答");
    if (slot.dataset.message === message) continue;
    slot.dataset.message = message;
    slot.classList.toggle("inactive", !agent);
    slot.replaceChildren();
    if (!message) continue;
    if (agent) {
      const avatar = el("span", null, "avatar bot");
      if ($("icon-bot")) avatar.append(icon("bot"));
      slot.append(avatar, el("span", message, "agent-state"));
      continue;
    }
    const copy = button(
      null,
      async () => {
        await copyPrompt();
        if (slot.dataset.message !== message) return;
        slot.replaceChildren(
          t(
            "Copied. Paste into Claude Code or Codex",
            "已复制，粘贴给 Claude Code 或 Codex",
          ),
        );
        setTimeout(() => {
          if (slot.isConnected && slot.dataset.message === message) {
            delete slot.dataset.message;
            watch();
          }
        }, 5000);
      },
      "copy-agent",
    );
    if ($("icon-copy")) copy.append(icon("copy"));
    copy.append(t("Ask AI to answer", "叫 AI 来回答"));
    slot.append(el("span", message), copy);
  }
}
async function loadImage(image, url) {
  try {
    const response = await request(url);
    if (!response.ok) return;
    const src = URL.createObjectURL(await response.blob());
    image.onload = image.onerror = () => URL.revokeObjectURL(src);
    image.src = src;
  } catch {
    /* Leave the alternative text visible when offline. */
  }
}

async function load(passive = false) {
  const n = ++seq,
    next = await api("/state", null, passive);
  if (n !== seq) return;
  if (next.files) {
    $("remote").parentElement.hidden = true;
    $("export").hidden = true;
    $("filter").hidden = true;
    notes.hidden = true;
    document.querySelector("main").classList.add("folder");
    article.replaceChildren(
      ...next.files.map(({ file, relative, open, mtime }) => {
        const a = el("a", relative);
        a.href = "?file=" + encodeURIComponent(file);
        const p = el("p");
        p.append(
          a,
          el(
            "small",
            open +
              t(" open", " 待回答") +
              " · " +
              new Date(mtime).toLocaleString(),
          ),
        );
        return p;
      }),
    );
    article.prepend(el("h2", t("Documents", "文档")));
    if (next.limited)
      article.append(
        el(
          "small",
          t(
            "Partial list. Open a smaller folder to see more.",
            "仅显示部分文件，请打开更小的文件夹。",
          ),
        ),
      );
    return;
  }
  const docURL = "/doc" + query + (remote ? "&remote=1" : "");
  let report;
  // Publish a new digest only after its document has finished loading. A
  // concurrent refresh must still request the source until then.
  if (next.source !== undefined && next.documentType === "html") {
    const response = await request(docURL);
    if (!response.ok) throw Error("Unable to load report");
    report = await response.text();
    if (n !== seq) return;
  }
  receivedAt = Date.now();
  data = {
    ...data,
    export: null,
    writing: null,
    otherWriters: null,
    handoff: null,
    ...next,
  };
  if (data.parent) {
    $("name").textContent = document.title = data.document;
    $("path").textContent =
      t("From ", "来自 ") + data.parent.document + " · " + data.parent.id;
    originLink(data.parent);
  }
  clearTimeout(quietTimer);
  let nextCheck = Infinity;
  for (const item of data.items)
    for (const m of item.thread) {
      if (
        m.role === "agent" &&
        m.task?.state === "running" &&
        m.task.interactive
      )
        nextCheck = Math.min(nextCheck, m.task.quietAt - data.serverTime);
    }
  if (Number.isFinite(nextCheck))
    quietTimer = setTimeout(
      () => load().catch((e) => toast(e.message)),
      Math.max(1000, nextCheck + 100),
    );

  if (next.source !== undefined) {
    const old = [...article.querySelectorAll("h1,h2,h3")]
      .filter((h) => h.getBoundingClientRect().top < 100)
      .at(-1);
    const offset = old?.getBoundingClientRect().top;
    blockedHosts.clear();
    blockedRequests = 0;
    $("blocked").hidden = true;
    surface?.destroy();
    surface = null;
    if (data.documentType === "html") {
      frame = el("iframe");
      frame.sandbox = "allow-scripts";
      frameMap = null;
      frame.addEventListener(
        "load",
        (e) => {
          e.target.contentWindow.postMessage({ report }, "*");
        },
        { once: true },
      );
      frame.src = "/unlock?frame=1" + (remote ? "&remote=1" : "");
      $("paper").replaceChildren(frame);
    } else {
      const template = el("template");
      template.innerHTML = data.html;
      for (const image of template.content.querySelectorAll("img[src]")) {
        const src = image.getAttribute("src");
        if (/^data:image\//i.test(src)) continue;
        const root = location.origin + data.assetRoot;
        let url;
        try {
          url = new URL(src, root);
        } catch {
          image.removeAttribute("src");
          continue;
        }
        if (url.href.startsWith(root)) {
          image.removeAttribute("src");
          loadImage(image, url);
        } else if (remote && url.protocol === "https:") image.src = url.href;
        else {
          reportBlocked(url.href);
          image.removeAttribute("src");
        }
      }
      article.replaceChildren(template.content);
      surface = mount(article);
      if (old) {
        const match = [...article.querySelectorAll("h1,h2,h3")].find(
          (h) => h.textContent === old.textContent,
        );
        if (match) scrollBy(0, match.getBoundingClientRect().top - offset);
      }
    }
  }
  const counts = { open: 0, answered: 0, resolved: 0, task: 0, approval: 0 };
  for (const item of data.items) {
    const active = unfinished(item);
    for (const state of active)
      counts[
        state === "approval" || state === "changed" ? "approval" : "task"
      ]++;
    if (
      (!active.length || item.status === "open") &&
      Object.hasOwn(counts, item.status)
    )
      counts[item.status]++;
  }
  const labels = {
    open: t("open", "待回答"),
    answered: t("answered", "已回答"),
    resolved: t("resolved", "已解决"),
    approval: t("awaiting approval", "项等你确认"),
    task: t(counts.task === 1 ? "task" : "tasks", "项任务"),
  };
  const order =
    counts.task || counts.approval
      ? ["approval", "task", "open", "answered"].filter((k) => counts[k])
      : ["open", "answered", "resolved"];
  $("counts").textContent = order
    .map((key) => counts[key] + " " + labels[key])
    .join(" · ");
  const exported = data.documentType === "markdown" && !!data.export;
  $("exported").hidden = !exported;
  margin.classList.toggle("readonly", exported);
  if (exported) {
    if (!pop.hidden) closePop();
    $("exported").textContent =
      data.documentHash === data.export.digest
        ? t(
            "Exported. Markup is hidden. Choose Clean file to resume annotating.",
            "已隐藏导出标记。点击“清除导出”可继续批注。",
          )
        : t(
            "The file changed after export. Check the markup and backup before cleaning.",
            "导出后文件有改动。请先核对导出标记和备份，再清除导出。",
          );
  }
  $("clean").hidden = annotationOnly() || !data.export;
  $("export").hidden = annotationOnly() || exported;
  $("export").disabled = !!data.export;
  cards();
  paint();
}
$("name").textContent = document.title = resultIds.length
  ? t("Result", "成果文档")
  : rootFile?.split("/").pop() || "Annotations";
$("path").textContent = rootFile || "annotations open <path>";
if (resultIds.length)
  originLink({
    document:
      resultIds.length === 1
        ? rootFile.split("/").pop()
        : t("Previous document", "上一级文档"),
  });
$("language").textContent = t("中文", "English");
$("language").onclick = () => {
  localStorage.language = zh ? "en" : "zh";
  location.reload();
};
$("shortcuts").checked = localStorage.shortcuts !== "off";
$("shortcuts").onchange = (e) =>
  (localStorage.shortcuts = e.target.checked ? "on" : "off");
for (const [i, value] of [
  "all",
  "open",
  "answered",
  "highlight",
  "edit",
].entries())
  $("filter").add(
    new Option(
      t(
        ["All", "Open", "Answered", "Highlights", "Edits"][i],
        ["全部", "待回答", "已回答", "高亮", "编辑"][i],
      ),
      value,
    ),
  );
showNotes(!narrow.matches);
$("filter").onchange = () => {
  cards();
  showNotes(true);
};
$("export").textContent = t("Export to file", "导出到文件");
$("clean").textContent = t("Clean file", "清除导出");
window.ondragover = (e) => e.preventDefault();
window.ondrop = async (e) => {
  e.preventDefault();
  const dropped = e.dataTransfer.files[0];
  if (data.parent) return;
  const path =
    dropped?.path || file?.slice(0, file.lastIndexOf("/") + 1) + dropped?.name;
  const url = "?file=" + encodeURIComponent(path);
  if (dropped) {
    const response = await request("/state" + url);
    if (
      response.ok &&
      (dropped.path ||
        (await response.json()).source === (await dropped.text()))
    ) {
      location.search = url;
      return;
    }
  }
  toast(t("Open it with ", "请使用 ") + "annotations open <path>");
};
window.onscroll = place;
window.onresize = place;
// Keep the last rendered document mounted until a new link is opened.
const line = el("div");
line.id = "connection";
line.hidden = true;
line.setAttribute("role", "status");
document.querySelector("header").append(line);
let connection = "",
  stream,
  retryTimer,
  failures = 0;
function connectionState(state) {
  if (connection === state || connection === "ended") return;
  connection = state;
  line.dataset.state = state;
  line.hidden = !state;
  line.textContent =
    state === "ended"
      ? t(
          "Session ended. Ask your agent for a new link.",
          "阅读已结束，请让智能体发送新链接。",
        )
      : state
        ? t(
            "Connection lost. Can’t save comments right now.",
            "连接已断开，暂时无法保存批注。",
          )
        : "";
  if (state === "ended") {
    clearTimeout(retryTimer);
    stream?.abort();
    document.body.classList.add("session-ended");
  }
  place();
}
window.addEventListener("reader-ended", () => connectionState("ended"));
function disconnected() {
  if (retryTimer || connection === "ended") return;
  connectionState("offline");
  stream?.abort();
  retryTimer = setTimeout(
    connect,
    Math.min(30000, 2000 * 2 ** Math.min(4, failures++)),
  );
}
// One authenticated stream at a time. Only a shutdown event or an expired
// key ends a session. A transport error alone says nothing about the link.
async function connect() {
  if (connection === "ended") return;
  clearTimeout(retryTimer);
  retryTimer = null;
  stream?.abort();
  stream = new AbortController();
  const { signal } = stream;
  let watchdog;
  const deadline = (ms) => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      if (!signal.aborted) disconnected();
    }, ms);
  };
  try {
    deadline(12000);
    const response = await request("/events" + query, {
      signal,
      headers: { "X-Annotations-Passive": "1" },
    });
    if (signal.aborted) return;
    if (response.status === 204) {
      connectionState("");
      return;
    }
    if (!response.ok) throw Error("Reader stream unavailable");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = "";
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (signal.aborted) return;
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const end = pending.lastIndexOf("\n\n");
      if (end < 0) continue;
      const blocks = pending.slice(0, end);
      pending = pending.slice(end + 2);
      if (/^event: ended$/m.test(blocks)) {
        window.readerEnded();
        return;
      }
      // Earlier Readers only write to a stream when the file changes.
      if (response.headers.has("X-Annotations-Heartbeat")) deadline(35000);
      else clearTimeout(watchdog);
      if (!/^: ready|^event:/m.test(blocks)) continue;
      await load(true);
      if (signal.aborted) return;
      failures = 0;
      connectionState("");
    }
  } catch (error) {
    if (signal.aborted) return;
  } finally {
    clearTimeout(watchdog);
  }
  disconnected();
}
if (file && !restoring) {
  // Only signs of actual reading extend the session. An idle tab and
  // background updates caused by a wait must still expire.
  let lastActivity = -Infinity;
  function activity() {
    if (connection || !data.activityInterval || document.hidden || !$("paper"))
      return;
    const now = performance.now();
    if (now - lastActivity < data.activityInterval) return;
    lastActivity = now;
    request("/activity").catch(() => {
      lastActivity = -Infinity;
    });
  }
  for (const event of [
    "scroll",
    "pointermove",
    "pointerdown",
    "selectionchange",
    "input",
    "keydown",
    "focus",
  ])
    window.addEventListener(event, activity, { capture: true, passive: true });
  window.addEventListener("offline", disconnected);
  window.addEventListener("online", connect);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) connect();
  });
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) {
      restoreNote = new URLSearchParams(location.search).get("focus");
      connect();
    }
  });
  connect();
  load().catch((e) => {
    if (!connection) toast(e.message);
  });
  const watchTimer = setInterval(() => {
    if ($("margin")) watch();
    else clearInterval(watchTimer);
  }, 1000);
}

for (const action of ["export", "clean"])
  $(action).onclick = async () => {
    try {
      if (
        action === "export" &&
        narrow.matches &&
        !confirm(
          t(
            "Export notes into the original file? A backup will be saved.",
            "将批注写入原文件？将先保存备份。",
          ),
        )
      )
        return;
      await change(action);
      toast(
        action === "export"
          ? t("Exported · Backup saved", "已导出并备份")
          : t("Export removed", "已清除导出"),
      );
    } catch (e) {
      toast(e.message);
    }
  };
