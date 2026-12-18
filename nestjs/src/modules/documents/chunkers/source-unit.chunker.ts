import { Injectable } from "@nestjs/common";
import { ParsedBlock, ParsedDocument } from "../parsers/parsed-document";
import { TokenizerService } from "../../embeddings/tokenizer.service";
import { ModelProfile, SEMANTIC_CHUNKING_VERSION } from "../../embeddings/model-profile";
import { budgetedContext, SemanticWindows } from "./semantic-windows";
import { shiftSourceLocation, sliceSourceLocation } from "../parsers/pdf/layout/source-anchors";

type Chunk = ParsedBlock & { retrievalMetadata: Record<string, unknown> };

/**
 * One RetrievalChunk belongs to exactly one SourceUnit (paragraph/list/table/
 * formula/figure). Splitting only happens inside an oversized SourceUnit.
 */
@Injectable()
export class SourceUnitChunker {
  async splitTokenStructured(
    document: ParsedDocument,
    tokenizer: TokenizerService,
    profile: ModelProfile,
    textOffset = 0,
  ): Promise<Chunk[]> {
    const semantic = profile.chunkingVersion === SEMANTIC_CHUNKING_VERSION;
    const count = (value: string) => tokenizer.count(value, profile.tokenizer);
    const output: Chunk[] = [];
    for (const block of document.blocks) {
      if (block.structure === "heading" || block.location.sourceUnitType === "heading") continue;
      const context = semantic
        ? await budgetedContext(this.retrievalContext(block), count)
        : block.contextText
          ? (await tokenizer.windows(block.contextText, 96, 0, profile.tokenizer))[0]?.text || ""
          : "";
      const parts = await this.parts(block, tokenizer, profile, count, semantic);
      const contextParent = block.contextParent;
      const parentLocation = contextParent
        ? textOffset
          ? shiftSourceLocation(contextParent.location, textOffset)
          : contextParent.location
        : sliceSourceLocation(
            block.location,
            block.location.start,
            block.location.end,
            textOffset,
          );
      const parentId =
        contextParent?.id ||
        block.location.sourceUnitId ||
        `${block.location.page ?? "legacy"}:${block.location.start}:${block.location.end}`;
      const parentText = contextParent?.text ?? block.text;
      for (const part of parts) {
        if (!part.text.trim()) continue;
        const start = block.location.start + part.start;
        const end = block.location.start + part.end;
        const location = {
          ...sliceSourceLocation(block.location, start, end, textOffset),
          paragraph: block.location.paragraph,
          start: start + textOffset,
          end: end + textOffset,
        };
        // Section titles and nearby context are part of the lexical evidence too.
        // Tables often contain only cell values, so without their heading a query
        // such as "肺癌的国际分期" cannot match the TNM table at all.
        const lexicalContext = [
          block.location.headingPath?.length
            ? block.location.headingPath.join("\n")
            : block.location.heading,
          block.contextText,
        ]
          .filter(Boolean)
          .join("\n");
        const terms = this.terms(
          lexicalContext ? `${part.text}\n${lexicalContext}` : part.text,
        );
        output.push({
          text: part.text,
          location,
          retrievalMetadata: {
            parentId,
            parentText,
            parentLocation,
            embeddingText: context ? `${part.text}\n\n相关正文：\n${context}` : part.text,
            contextRanges: [],
            sectionId: block.location.heading || `${block.location.page ?? "legacy"}`,
            terms,
            tokenCount: part.tokenCount,
          },
        });
      }
    }
    return output;
  }

  private async parts(
    block: ParsedBlock,
    tokenizer: TokenizerService,
    profile: ModelProfile,
    count: (value: string) => Promise<number>,
    semantic: boolean,
  ) {
    const text = block.text;
    const type = block.location.sourceUnitType;
    if (type === "table" || block.location.contentType === "table") {
      return this.tableParts(block, count);
    }
    if (type === "formula" || type === "figure" || block.location.contentType === "formula" || block.location.contentType === "figure") {
      const tokenCount = await count(text);
      return [{ text, start: 0, end: text.length, tokenCount }];
    }
    if (!semantic) {
      return (await tokenizer.windows(text, 384, 64, profile.tokenizer)).map((part) => ({
        ...part,
        start: part.start,
        end: part.end,
      }));
    }
    const planner = new SemanticWindows(text, count, false, 0);
    return planner.windows(0, text.length, 384, 64);
  }

  private async tableParts(block: ParsedBlock, count: (value: string) => Promise<number>) {
    const text = block.text;
    if ((await count(text)) <= 384) {
      return [{ text, start: 0, end: text.length, tokenCount: await count(text) }];
    }
    const lines = text.split("\n");
    const offsets: number[] = [];
    let cursor = 0;
    for (const line of lines) {
      offsets.push(cursor);
      cursor += line.length + 1;
    }
    const headerLines = lines.length > 1 && /^\s*\|?\s*:?-+/.test(lines[1]) ? 2 : 1;
    const header = lines.slice(0, headerLines).join("\n");
    const parts: { text: string; start: number; end: number; tokenCount: number }[] = [];
    let rowStart = headerLines;
    while (rowStart < lines.length) {
      let rowEnd = rowStart;
      let current = header;
      while (rowEnd < lines.length) {
        const candidate = (current ? current + "\n" : "") + lines[rowEnd];
        if (rowEnd > rowStart && (await count(candidate)) > 384) break;
        current = candidate;
        rowEnd++;
      }
      if (rowEnd === rowStart) rowEnd++;
      const start = offsets[rowStart];
      const end = rowEnd < offsets.length ? offsets[rowEnd] - 1 : text.length;
      parts.push({
        text: current,
        start,
        end,
        tokenCount: await count(current),
      });
      rowStart = rowEnd;
    }
    return parts.length ? parts : [{ text, start: 0, end: text.length, tokenCount: await count(text) }];
  }

  private retrievalContext(block: ParsedBlock) {
    return [...(block.location.headingPath || []), block.contextText].filter(Boolean).join("\n");
  }

  private terms(text: string) {
    const terms: Record<string, number> = {};
    const normalized = text.normalize("NFKC").toLowerCase();
    const words = [...new Intl.Segmenter("zh", { granularity: "word" }).segment(normalized)]
      .filter((word) => word.isWordLike && /\p{Script=Han}/u.test(word.segment))
      .map((word) => word.segment);
    words.push(...(normalized.match(/[a-z0-9][a-z0-9_.:/-]*/g) || []));
    for (const word of words) terms[word] = (terms[word] || 0) + 1;
    return terms;
  }

  splitStructured(document: ParsedDocument, size = 500, overlap = 50, textOffset = 0) {
    const result: (ParsedBlock & { retrievalMetadata?: Record<string, unknown> })[] = [];
    for (const block of document.blocks) {
      if (block.structure === "heading") continue;
      const text = block.text.trim();
      let cursor = 0;
      while (cursor < text.length) {
        const end = Math.min(cursor + size, text.length);
        const chunk = text.slice(cursor, end).trim();
        if (chunk) {
          const start = block.location.start + cursor;
          result.push({
            text: chunk,
            location: sliceSourceLocation(block.location, start, start + chunk.length, textOffset),
            retrievalMetadata: {
              parentId: block.location.sourceUnitId,
              parentText: block.text,
              parentLocation: sliceSourceLocation(
                block.location,
                block.location.start,
                block.location.end,
                textOffset,
              ),
            },
          });
        }
        if (end >= text.length) break;
        cursor = Math.max(end - overlap, cursor + 1);
      }
    }
    return result;
  }
}
