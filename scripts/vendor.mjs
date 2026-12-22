import { build } from "esbuild";
import fs from "node:fs";
import { createRequire } from "node:module";

const fromRoot = createRequire(import.meta.url);
const fromRenderer = createRequire(
  fromRoot.resolve("@vscode/markdown-it-katex"),
);
if (fromRenderer.resolve("katex") !== fromRoot.resolve("katex"))
  throw Error("KaTeX renderer and assets must use the same installation");

const dir = "annotations/reader/vendor/";
await build({
  stdin: {
    contents: `export {default as MarkdownIt} from 'markdown-it'; export {default as footnote} from 'markdown-it-footnote'; export {default as tasks} from 'markdown-it-task-lists'; export {default as math} from '@vscode/markdown-it-katex'; export {default as Diff} from 'diff-match-patch'; export {parse} from 'parse5'; export {decodeHTML} from 'entities'`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  minify: true,
  format: "esm",
  outfile: dir + "libraries.mjs",
});
fs.mkdirSync(dir + "fonts", { recursive: true });
for (const f of fs.readdirSync("node_modules/katex/dist/fonts"))
  if (f.endsWith(".woff2"))
    fs.copyFileSync("node_modules/katex/dist/fonts/" + f, dir + "fonts/" + f);
fs.copyFileSync("node_modules/katex/dist/katex.min.css", dir + "katex.min.css");
let licenses = "";
for (const p of Object.keys(
  JSON.parse(fs.readFileSync("package-lock.json")).packages,
)) {
  if (!p || /playwright|prettier|esbuild|pngjs/.test(p)) continue;
  for (const f of fs.readdirSync(p))
    if (/^license/i.test(f))
      licenses += p + "\n" + fs.readFileSync(p + "/" + f) + "\n";
}
fs.writeFileSync(
  dir + "LICENSES.txt",
  licenses
    // Keep attribution and license terms, omit contact email addresses.
    .replace(/ <[^<>\s]+@[^<>\s]+>/g, "")
    .replace(/\([^()\s]+@[^()\s]+, https:/g, "(https:")
    .replace(/[ \t]+$/gm, "")
    .trimEnd() + "\n",
);
await build({
  stdin: {
    contents: "import Diff from 'diff-match-patch'; window.ReaderDiff=Diff",
    resolveDir: process.cwd(),
  },
  bundle: true,
  minify: true,
  format: "iife",
  outfile: dir + "diff.js",
});
