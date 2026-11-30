/** 将解析内容切为检索片段并保留上下文元数据。 */
import { Injectable } from "@nestjs/common";
import { ParsedBlock, ParsedDocument } from "../parsers/parsed-document";
import { TokenizerService } from "../../embeddings/tokenizer.service";
import { ModelProfile, SEMANTIC_CHUNKING_VERSION } from "../../embeddings/model-profile";
import { budgetedContext, SemanticWindows } from "./semantic-windows";
import { tableHeaderCells } from "../parsers/pdf/layout/pdf-table-layout";
import { sliceSourceLocation, mergeSourceLocations } from "../parsers/pdf/layout/source-anchors";

@Injectable()
export class RecursiveChunker {
  async splitTokenStructured(
    document: ParsedDocument,
    tokenizer: TokenizerService,
    profile: ModelProfile,
    textOffset = 0,
  ) {
    const semantic = profile.chunkingVersion === SEMANTIC_CHUNKING_VERSION;
    // 先合并同页、同标题下的顺序段落，保留章节边界，避免跨页混合上下文。
    const groups: ParsedBlock[] = [];
    for (const block of document.blocks) {
      const previous = groups.at(-1);
      if (
        previous &&
        (!semantic ||
          ((!previous.structure || previous.structure === "heading") &&
            !block.structure &&
            block.location.contentType !== "formula")) &&
        previous.location.page === block.location.page &&
        previous.location.heading === block.location.heading &&
        previous.location.contentType === block.location.contentType &&
        previous.location.pageImage?.profile === block.location.pageImage?.profile &&
        previous.location.regionImage?.regionId === block.location.regionImage?.regionId &&
        previous.location.table?.id === block.location.table?.id &&
        previous.contextText === block.contextText &&
        block.location.start >= previous.location.end &&
        !document.text.slice(previous.location.end, block.location.start).trim()
      ) {
        previous.location = mergeSourceLocations(previous.location, block.location);
        previous.text = document.text.slice(previous.location.start, block.location.end);
      } else groups.push({ ...block, location: { ...block.location } });
    }
    const output: (ParsedBlock & { retrievalMetadata: Record<string, unknown> })[] = [];
    for (const group of groups) {
      const count = (value: string) => tokenizer.count(value, profile.tokenizer);
      const context = semantic
        ? await budgetedContext(this.retrievalContext(document, group), count)
        : group.contextText
          ? (await tokenizer.windows(group.contextText, 96, 0, profile.tokenizer))[0]?.text || ""
          : "";
      const contextRanges = this.contextRanges(document, group, textOffset);
      // 父块保留较完整上下文；子块负责精确检索，命中后可展开父块补足语义。
      const planner = semantic
        ? new SemanticWindows(
            group.text,
            count,
            Boolean(
              group.location.table ||
              group.location.contentType === "table" ||
              group.location.contentType === "formula" ||
              ["code", "table", "formula"].includes(group.structure || ""),
            ),
            group.structure === "heading" ? group.text.match(/^[^\n]*\n\s*/)?.[0].length : 0,
          )
        : undefined;
      const parents = planner
        ? await planner.windows(0, group.text.length, 1536)
        : await tokenizer.windows(group.text, 1536, 0, profile.tokenizer);
      for (const parent of parents) {
        const parentStart = group.location.start + parent.start;
        const parentLocation = sliceSourceLocation(
          group.location,
          parentStart,
          group.location.start + parent.end,
          textOffset,
        );
        const parentId = `${parentLocation.page ?? "legacy"}:${parentLocation.start}:${parentLocation.end}`;
        const children = planner
          ? await planner.windows(parent.start, parent.end, 384, 64)
          : (await tokenizer.windows(parent.text, 384, 64, profile.tokenizer)).map((child) => ({
              ...child,
              start: parent.start + child.start,
              end: parent.start + child.end,
            }));
        for (const child of children) {
          if (!child.text.trim()) continue;
          const start = group.location.start + child.start,
            end = group.location.start + child.end;
          const initialBlock = [...document.blocks]
            .reverse()
            .find((b) => b.location.start <= start && b.location.page === group.location.page);
          // 将词频随片段保存，构建关键词索引时可直接复用，减少重复分词。
          const terms: Record<string, number> = {};
          const embeddingText = context ? `${child.text}\n\n相关正文：\n${context}` : child.text;
          const normalized = embeddingText.normalize("NFKC").toLowerCase();
          const words = [...new Intl.Segmenter("zh", { granularity: "word" }).segment(normalized)]
            .filter((w) => w.isWordLike && /\p{Script=Han}/u.test(w.segment))
            .map((w) => w.segment);
          words.push(...(normalized.match(/[a-z0-9][a-z0-9_.:/-]*/g) || []));
          for (const word of words) terms[word] = (terms[word] || 0) + 1;
          output.push({
            text: child.text,
            location: {
              ...sliceSourceLocation(group.location, start, end, textOffset),
              paragraph: initialBlock?.location.paragraph ?? group.location.paragraph,
              start: start + textOffset,
              end: end + textOffset,
            },
            retrievalMetadata: {
              parentId,
              parentText: parent.text,
              parentLocation,
              embeddingText,
              contextRanges,
              sectionId: group.location.heading || `${group.location.page ?? "legacy"}`,
              terms,
              tokenCount: child.tokenCount,
            },
          });
        }
      }
    }
    return output;
  }
  private retrievalContext(document: ParsedDocument, group: ParsedBlock) {
    const table = group.location.table;
    const isTable =
      !!table || group.structure === "table" || group.location.contentType === "table";
    const context: string[] = [];
    if (isTable) {
      if (table?.title) context.push(table.title);
      if (table && !table.continuedFrom) {
        const cells = tableHeaderCells(document, table).filter((cell) => cell.trim());
        if (cells.length) context.push(cells.join(" | "));
      } else if (!table) {
        const lines = group.text.split("\n");
        const header = lines.findIndex(
          (line, i) => line.includes("|") && /^\s*\|?\s*:?-+:?\s*\|/.test(lines[i + 1] || ""),
        );
        if (header >= 0) context.push(lines[header]);
      }
    }
    if (group.contextText) context.push(group.contextText);
    if (group.location.table?.title) context.push(group.location.table.title);
    if ((isTable || group.structure === "list-item") && group.location.heading)
      context.push(group.location.headingPath?.join(" / ") || group.location.heading);
    return context.join("\n");
  }
  private contextRanges(document: ParsedDocument, block: ParsedBlock, textOffset: number) {
    if (!block.location.relatedParagraphs?.length) return [];
    return document.blocks
      .filter(
        (b) =>
          b.location.contentType === "native" &&
          b.location.page === block.location.page &&
          block.location.relatedParagraphs?.includes(b.location.paragraph!),
      )
      .map((b) => ({ start: b.location.start + textOffset, end: b.location.end + textOffset }));
  }
  splitStructured(document: ParsedDocument, size = 500, overlap = 50, textOffset = 0) {
    const result: (ParsedBlock & { retrievalMetadata?: Record<string, unknown> })[] = [];
    for (const block of document.blocks) {
      let cursor = 0;
      for (const text of this.split(block.text, size, overlap)) {
        const index = block.text.indexOf(text, cursor);
        const start = textOffset + block.location.start + index;
        result.push({
          text,
          location: sliceSourceLocation(
            block.location,
            start - textOffset,
            start - textOffset + text.length,
            textOffset,
          ),
          ...(block.contextText
            ? {
                retrievalMetadata: {
                  embeddingText: text + "\n\n相关正文：\n" + block.contextText.slice(0, 300),
                  contextRanges: this.contextRanges(document, block, textOffset),
                },
              }
            : {}),
        });
        cursor = Math.max(index + text.length - overlap, index + 1);
      }
    }
    return result;
  }
  split(text: string, size = 500, overlap = 50): string[] {
    if (size <= overlap || overlap < 0) throw new Error("Invalid chunk size/overlap");
    const result: string[] = [];
    let start = 0;
    text = text.trim();
    while (start < text.length) {
      let end = Math.min(start + size, text.length);
      if (end < text.length) {
        const window = text.slice(start, end);
        // Prefer paragraph, line, sentence and word boundaries before character fallback.
        for (const separator of ["\n\n", "\n", "。", ". ", "！", "？", " "]) {
          const index = window.lastIndexOf(separator);
          if (index >= size / 2) {
            end = start + index + separator.length;
            break;
          }
        }
      }
      const chunk = text.slice(start, end).trim();
      if (chunk) result.push(chunk);
      if (end === text.length) break;
      start = end - overlap;
    }
    return result;
  }
}
