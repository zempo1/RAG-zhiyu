import type MarkdownIt from "markdown-it";
import katex from "katex";
import "katex/contrib/mhchem";

// Tokenize before Markdown consumes TeX escapes. Backticks and fences retain their own rules.
export function mathMarkdown(md: MarkdownIt) {
  md.block.ruler.before("paragraph", "display_math", (state, line, end, silent) => {
    const first = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
    const open = first.startsWith("$$") ? "$$" : first.startsWith("\\[") ? "\\[" : "";
    if (!open || state.sCount[line] - state.blkIndent >= 4) return false;
    const close = open === "$$" ? "$$" : "\\]";
    let last = line;
    let body = first.slice(open.length).trimEnd();
    while (!body.endsWith(close)) {
      if (++last >= end || (state.sCount[last] < state.blkIndent && !state.isEmpty(last))) return false;
      const next = state.src.slice(state.bMarks[last] + state.tShift[last], state.eMarks[last]);
      body += "\n" + next.trimEnd();
    }
    const content = body.slice(0, -close.length);
    if (!content.trim() || content.includes(close)) return false;
    if (silent) return true;
    const token = state.push("math", "math", 0);
    token.block = true;
    token.map = [line, last + 1];
    token.content = content;
    token.markup = open;
    state.line = last + 1;
    return true;
  }, { alt: ["paragraph"] });
  md.inline.ruler.before("escape", "math", (state, silent) => {
    const { src, pos, posMax } = state;
    const open = ["$$", "\\[", "\\(", "$"].find((mark) => src.startsWith(mark, pos));
    if (!open) return false;
    const start = pos + open.length;
    if (open === "$" && /\s/.test(src[start] || " ")) return false;
    const close = open === "\\[" ? "\\]" : open === "\\(" ? "\\)" : open;
    let end = src.indexOf(close, start);
    while (end >= start && end < posMax) {
      let slash = end;
      while (slash > start && src[slash - 1] === "\\") slash--;
      if ((end - slash) % 2 === 0) break;
      end = src.indexOf(close, end + close.length);
    }
    if (end <= start || end + close.length > posMax) return false;
    if (open === "$" && (/\s/.test(src[end - 1]) || /\d/.test(src[end + 1] || ""))) return false;
    if (!silent) {
      const token = state.push("math", "math", 0);
      token.content = src.slice(start, end);
      token.markup = open;
    }
    state.pos = end + close.length;
    return true;
  });
  md.renderer.rules.math = (tokens, idx) => {
    const token = tokens[idx];
    return katex.renderToString(token.content, {
      displayMode: token.markup === "$$" || token.markup === "\\[",
      throwOnError: false,
      trust: false,
      strict: "ignore",
      maxSize: 20,
    });
  };
}
