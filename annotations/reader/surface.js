// Observe early stylesheet and script requests before DOMContentLoaded.
if (window !== parent)
  document.addEventListener("securitypolicyviolation", (event) => {
    if (
      /^(img|font|style|script)-src/.test(event.effectiveDirective) &&
      event.blockedURI.startsWith("https://")
    )
      parent.postMessage({ kind: "blocked", url: event.blockedURI }, "*");
  });
// This exact script runs both on the Markdown article and inside the isolated HTML frame.
function mount(root) {
  const local = window === parent;
  const emit = (message) =>
    local ? window.surfaceEvent(message) : parent.postMessage(message, "*");
  let doc = walk(root);
  const listeners = new AbortController();
  const listen = (target, name, handler) =>
    target.addEventListener(name, handler, {
      capture: true,
      signal: listeners.signal,
    });
  const ranges = new Map();
  let active = false;
  function inspect() {
    const selection = getSelection();
    if (!selection.rangeCount || selection.isCollapsed)
      return emit({ kind: "clear" });
    const r = selection.getRangeAt(0);
    if (!root.contains(r.commonAncestorContainer)) return;
    function offset(node, i, end) {
      if (node.nodeType !== 3) {
        const edge = document.createRange();
        edge.setStart(node, i);
        edge.collapse(true);
        const seg = end
          ? doc.segments.findLast(
              (s) => edge.comparePoint(s.node, s.raw.length) <= 0,
            )
          : doc.segments.find((s) => edge.comparePoint(s.node, 0) >= 0);
        return end ? seg?.end : seg?.start;
      }
      const seg = doc.segments.find((s) => s.node === node);
      if (!seg) return;
      const ix = seg.offsets.findIndex((x) => x >= i);
      return ix < 0 ? seg.end : seg.start + ix;
    }
    const start = offset(r.startContainer, r.startOffset, false),
      end = offset(r.endContainer, r.endOffset, true);
    if (!(end > start) || !doc.plain.slice(start, end).trim())
      return emit({ kind: "clear" });
    const anchor = anchorAt(doc, start, end);
    const rect = r.getBoundingClientRect();
    active = true;
    emit({ kind: "select", anchor, rect: rect.toJSON() });
  }
  listen(root, "mouseup", inspect);
  // iOS can finalize a long press or move a selection handle after touchend.
  let touching = navigator.maxTouchPoints > 0;
  let pending;
  const schedule = () => {
    clearTimeout(pending);
    pending = setTimeout(() => {
      if (
        !listeners.signal.aborted &&
        !getSelection().isCollapsed &&
        !document.activeElement?.matches("textarea,input")
      )
        inspect();
    }, 80);
  };
  listen(document, "selectionchange", () => {
    if (touching) schedule();
  });
  listen(root, "touchend", () => {
    touching = true;
    schedule();
  });
  listen(root, "keyup", (e) => {
    if (e.shiftKey) inspect();
  });
  if (!local) listen(document, "mousedown", () => emit({ kind: "clear" }));
  function position() {
    const tops = {};
    for (const [id, r] of ranges)
      tops[id] = r.getBoundingClientRect().top + scrollY;
    emit({
      kind: "positions",
      tops,
      height: document.documentElement.scrollHeight,
    });
  }
  function receive({ kind, items, id }) {
    if (kind === "clear") {
      if (active) getSelection().removeAllRanges();
      active = false;
    }
    if (kind === "jump") {
      const range = ranges.get(id);
      if (range) {
        CSS.highlights.set("flash", new Highlight(range));
        setTimeout(() => CSS.highlights.delete("flash"), 850);
      }
    }
    if (kind !== "paint") return;
    ranges.clear();
    CSS.highlights.clear();
    const groups = {};
    for (const { id, anchor: a, color } of items) {
      if (a.state === "orphaned") continue;
      const { start, end } = a;
      const first = doc.segments.find((s) => s.end > start),
        last = doc.segments.find((s) => s.end >= end);
      if (!first || !last) continue;
      const r = document.createRange();
      r.setStart(first.node, first.offsets[start - first.start]);
      r.setEnd(last.node, last.offsets[end - last.start - 1] + 1);
      ranges.set(id, r);
      (groups[color] ??= []).push(r);
    }
    for (const [color, rs] of Object.entries(groups))
      CSS.highlights.set(color, new Highlight(...rs));
    position();
  }
  listen(root, "click", (e) => {
    if (!getSelection().isCollapsed) return;
    for (const [id, r] of ranges)
      if (
        [...r.getClientRects()].some(
          (b) =>
            b.left <= e.clientX &&
            e.clientX <= b.right &&
            b.top <= e.clientY &&
            e.clientY <= b.bottom,
        )
      ) {
        emit({ kind: "focus", id });
        break;
      }
  });
  const observer = new ResizeObserver(position);
  observer.observe(root);
  if (!local)
    listen(window, "message", (e) => {
      if (e.source === parent) receive(e.data);
    });
  const style = document.createElement("style");
  style.textContent =
    Object.entries({
      question: "#cbdbe9",
      sage: "#b5c4a8",
      sand: "#d9c9a8",
      rose: "#d4b2ad",
      lavender: "#bdb5cc",
      blue: "#9fb1c2",
      flash: "#f4cd77",
    })
      .map(([k, c]) => "::highlight(" + k + "){background:" + c + "}")
      .join("") + "::highlight(edit){text-decoration: underline 2px #6e917e}";
  document.head.append(style);
  function ready() {
    emit(
      local
        ? { kind: "ready" }
        : {
            kind: "ready",
            plain: doc.plain,
            tags: doc.segments.map((s) => [
              s.start,
              s.end,
              s.node.parentElement.localName,
            ]),
          },
    );
  }
  ready();
  // The document may insert labels after DOMContentLoaded too.
  if (!local) {
    let queued = false;
    new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        doc = walk(root);
        ready();
      });
    }).observe(root, { childList: true, characterData: true, subtree: true });
  }
  return {
    receive,
    destroy() {
      listeners.abort();
      observer.disconnect();
      style.remove();
      CSS.highlights.clear();
    },
  };
}
