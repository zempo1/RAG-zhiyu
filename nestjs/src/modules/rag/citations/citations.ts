/** 定义引用结构并清除答案中无效的引用编号。 */
import { SourceLocation, PdfTableLocation } from "../../documents/parsers/parsed-document";

export interface Citation {
  number: number;
  documentId: number;
  knowledgeBaseId: number;
  versionId: number;
  indexRevisionId: number;
  chunkId: number;
  /** All original child chunks represented by an expanded parent or merged range. */
  chunkIds?: number[];
  filename: string;
  text: string;
  location: SourceLocation | null;
  /** Display title and exact original slices for a paragraph assembled in PDF reading order. */
  sectionTitle?: string;
  /** Native heading and its verified text continuation. Keep its segments together. */
  sectionEvidence?: boolean;
  sourceSegments?: { text: string; location: SourceLocation; chunkIds: number[] }[];
  /** Request-local geometry for legacy chunks; removed when forming citation slices. */
  tableRegions?: { page: number; table: PdfTableLocation }[];
  score: number;
  sourceDeleted?: boolean;
  sourceOutdated?: boolean;
}

/** 答案里被直接引用的原文片段（块级公式、中文引号内容），已去掉空白便于比对。 */
function quotedLiterals(text: string): string[] {
  const found: string[] = [];
  const push = (value: string | undefined) => {
    const normalized = (value || "").replace(/\s+/g, "");
    if (normalized.length >= 12) found.push(normalized);
  };
  for (const match of text.matchAll(/\\\[([\s\S]{4,400}?)\\\]/g)) push(match[1]);
  for (const match of text.matchAll(/“([^”]{10,120})”/g)) push(match[1]);
  return found;
}

/** 引用标记所在的这一句/这一段，避免把上一段的公式算到后面的引用上。 */
function precedingClause(answer: string, offset: number) {
  const head = answer.slice(Math.max(0, offset - 600), offset);
  const boundary = Math.max(
    head.lastIndexOf("\n\n"),
    head.lastIndexOf("。"),
    head.lastIndexOf("！"),
    head.lastIndexOf("？"),
    head.lastIndexOf("；"),
  );
  return boundary >= 0 ? head.slice(boundary + 1) : head;
}

/** 模型偶尔把页码当成引用编号。句中的引文只出现在唯一一条资料里时，把引用改到那一条。 */
function reanchored(
  preceding: string,
  cited: Citation,
  sources: Citation[],
  normalizedText: Map<number, string>,
): Citation | undefined {
  const literals = quotedLiterals(preceding);
  if (!literals.length) return undefined;
  const citedText = normalizedText.get(cited.number) || "";
  for (const literal of literals) {
    if (citedText.includes(literal)) continue;
    const matches = sources.filter((source) => (normalizedText.get(source.number) || "").includes(literal));
    if (matches.length === 1 && matches[0].number !== cited.number) return matches[0];
  }
  return undefined;
}

export function normalizeCitations(answer: string, sources: Citation[]) {
  const available = new Map(sources.map((source) => [source.number, source]));
  const normalizedText = new Map(
    sources.map((source) => [source.number, (source.text || "").replace(/\s+/g, "")]),
  );
  const used = new Map<number, Citation>();
  const normalized = answer.replace(/\[(\d+)\]/g, (marker, number, offset) => {
    const cited = available.get(Number(number));
    if (!cited) return "";
    const source =
      reanchored(precedingClause(answer, offset), cited, sources, normalizedText) ?? cited;
    used.set(source.number, source);
    return "[" + source.number + "]";
  });
  return {
    answer: normalized,
    citations: [...used.values()].map((source) => structuredClone(source)),
  };
}

export const NO_CONTEXT_ANSWER = "当前知识库中没有找到足够的相关资料，无法根据文档回答。";
