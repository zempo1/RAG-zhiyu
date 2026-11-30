import test from "node:test";
import assert from "node:assert/strict";
import MarkdownIt from "markdown-it";
import { mathMarkdown } from "../src/utils/math-markdown.ts";

const md = new MarkdownIt().use(mathMarkdown);
test("typesets inline chemistry and display math with original TeX accessible", () => {
  const html = md.render(String.raw`水的光解 $2H_2O \xrightarrow{光子} O_2$ [1]

\[
x^2
\]`);
  assert.equal((html.match(/class="katex"/g) || []).length, 2);
  assert.match(html, /katex-display/);
  assert.match(html, /<msub>/);
  assert.match(html, /\[1\]/);
});
test("leaves code, escaped currency and unfinished math alone", () => {
  const html = md.render("`$x$` 和 \\$5 或 $10，价格 $20。\n\n```tex\n$x$\n```\n\n$y");
  assert.doesNotMatch(html, /class="katex"/);
  assert.match(html, /<code>\$x\$<\/code>/);
});
