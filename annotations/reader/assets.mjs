import { parse } from "./vendor/libraries.mjs";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

const mime = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
};
// Discover static references in the rendered document, never by executing it.
// The opaque sandbox has no Reader credentials. Embed approved local
// resources in its authenticated /doc response.
export function resources(file, html, embed = false) {
  const root = path.dirname(file);
  const files = new Map();
  const edits = [];
  const base = "http://assets.invalid/";
  function add(value, from = base) {
    if (!value || /^[a-z]+:|^[/\\]/i.test(value.trim())) return;
    let url, target;
    try {
      url = new URL(value, from);
      if (url.origin !== "http://assets.invalid") return;
      target = path.resolve(root, decodeURIComponent(url.pathname.slice(1)));
    } catch {
      return;
    }
    if (files.has(target)) return files.get(target);
    if (!safeAsset(root, target)) return;
    files.set(target, null); // Break cyclic CSS imports.
    const type = mime[path.extname(target).toLowerCase()];
    if (!embed && type !== "text/css") return;
    let contents = fs.readFileSync(target);
    if (type === "text/css")
      contents = Buffer.from(css(contents.toString(), url));
    if (!embed) return;
    const data = "data:" + type + ";base64," + contents.toString("base64");
    files.set(target, data);
    return data;
  }
  function css(text, from) {
    return text.replace(
      /\/\*[^]*?\*\/|(?:url\(\s*|@import\s+)(?:"([^"]+)"|'([^']+)'|([^'"\s)]+))/gi,
      (match, double, single, bare) => {
        const ref = double ?? single ?? bare;
        const data = add(ref, from);
        return data ? match.replace(ref, data) : match;
      },
    );
  }
  function replace(loc, text) {
    if (embed && loc && text)
      edits.push([loc.startOffset, loc.endOffset, text]);
  }
  function visit(node) {
    const attrs = Object.fromEntries(
      (node.attrs || []).map((a) => [a.name, a.value]),
    );
    const locations = node.sourceCodeLocation?.attrs;
    let attr;
    if (["img", "script", "source"].includes(node.tagName)) attr = "src";
    if (
      node.tagName === "image" ||
      (node.tagName === "link" && attrs.rel?.toLowerCase() === "stylesheet")
    )
      attr = "href";
    if (attr) {
      const data = add(attrs[attr]);
      if (data) replace(locations?.[attr], attr + '="' + data + '"');
    }
    if (attrs.style) {
      const style = css(attrs.style);
      if (style !== attrs.style)
        replace(
          locations?.style,
          'style="' +
            style.replaceAll("&", "&amp;").replaceAll('"', "&quot;") +
            '"',
        );
    }
    for (const child of node.childNodes || []) {
      if (node.tagName === "style" && child.value)
        replace(child.sourceCodeLocation, css(child.value));
      else visit(child);
    }
  }
  visit(parse(html, { sourceCodeLocationInfo: embed }));
  for (const [start, end, text] of edits.sort((a, b) => b[0] - a[0]))
    html = html.slice(0, start) + text + html.slice(end);
  return { files, html };
}
function safeAsset(root, file) {
  const parts = path.relative(root, file).split(path.sep);
  return (
    mime[path.extname(file).toLowerCase()] &&
    !parts.some((p) => p.startsWith(".") || p === "node_modules") &&
    fs.statSync(file, { throwIfNoEntry: false })?.isFile() &&
    fs.realpathSync(file) === file
  );
}

// Opaque per-document roots keep CSS url() and nested script paths relative.
// Never serve documents, sidecars, hidden files or targets outside this tree.
export function assetRoots() {
  const roots = new Map(),
    ids = new Map();
  function base(file, html, owners = []) {
    if (!ids.has(file)) {
      const id = randomUUID();
      ids.set(file, id);
    }
    const id = ids.get(file);
    const root = path.dirname(file);
    const ownerSet = roots.get(id)?.owners ?? new Set();
    for (const owner of owners) ownerSet.add(owner);
    roots.set(id, {
      root,
      allowed: resources(file, html).files,
      owners: ownerSet,
    });
    return "/asset/" + id + "/";
  }
  function serve(url, res, send, deny, permit) {
    const [, , id, ...parts] = decodeURIComponent(url).split("/");
    const entry = roots.get(id);
    if (
      !entry ||
      (permit && !permit(entry.owners)) ||
      parts.some((p) => !p || p.startsWith("."))
    )
      return deny();
    const { root, allowed } = entry;
    const real = path.resolve(root, ...parts);
    if (!allowed.has(real) || !safeAsset(root, real)) return deny();
    const type = mime[path.extname(real).toLowerCase()];
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    res.setHeader("Access-Control-Allow-Origin", "null");
    return send(fs.readFileSync(real), type);
  }
  return {
    base,
    serve,
    clear() {
      ids.clear();
      roots.clear();
    },
  };
}
