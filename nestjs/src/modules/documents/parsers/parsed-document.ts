export interface PageImageRef {
  versionId: number;
  page: number;
  profile: string;
}
/** 归一化坐标，原点为旋转后的页面左上角。 */
export type RegionBox = [number, number, number, number];
export interface RegionImageRef extends PageImageRef {
  regionId: string;
  bbox: RegionBox;
  kind: "region" | "scan" | "fallback";
}
export type ContentType = "native" | "ocr" | "table" | "figure" | "formula";
export type SourceUnitType = "paragraph" | "list" | "table" | "formula" | "figure" | "heading";
export interface SourceUnitLocation {
  page: number;
  bbox: RegionBox;
  rects?: RegionBox[];
}
export interface PdfFormula {
  latex: string;
  transcription: string;
  status: "verified" | "uncertain";
}
/** UTF-16 half-open range in final parsed text; normalized intrinsic page viewport. */
export interface PdfSourceAnchor {
  page: number;
  start: number;
  end: number;
  rects: RegionBox[];
  kind: "native" | "ocr" | "region";
}
/** A local vector grid. Coordinates follow the same rotated viewport as source anchors. */
export interface PdfTableLocation {
  id: string;
  groupId: string;
  bbox: RegionBox;
  columns: number[];
  rows: number[];
  title?: string;
  titleBox?: RegionBox;
  continuedFrom?: number;
  continuedTo?: number;
}
export interface SourceLocation {
  anchorVersion?: 1;
  anchors?: PdfSourceAnchor[];
  /** Stable document-unit identity used to merge retrieval chunks into one citation. */
  sourceUnitId?: string;
  sourceUnitType?: SourceUnitType;
  /** Per-page geometry for units that span pages (paragraphs/tables). */
  locations?: SourceUnitLocation[];
  contentType?: ContentType;
  pageImage?: PageImageRef;
  regionImage?: RegionImageRef;
  relatedParagraphs?: number[];
  table?: PdfTableLocation;
  formula?: PdfFormula;
  page: number | null;
  paragraph: number | null;
  heading: string | null;
  headingPath?: string[];
  start: number;
  end: number;
}
export interface ParsedBlock {
  text: string;
  location: SourceLocation;
  structure?: "heading" | "list-item" | "table" | "formula" | "code";
  /** 仅用于检索与父块展开，不计入原文偏移。 */
  contextText?: string;
  /** 跨 SourceUnit 的上下文组：任一块命中时展开为整组原文证据。 */
  contextParent?: { id: string; text: string; location: SourceLocation };
}
export interface ParsedDocument {
  text: string;
  blocks: ParsedBlock[];
}

/** Source ranges are always UTF-16 offsets in the parsed text, including for repeated lines. */
export function paragraphBlocks(text: string, page: number | null, offset = 0): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  const headings: string[] = [];
  const lines = text.split("\n");
  const starts: number[] = [0];
  for (const line of lines) starts.push(starts[starts.length - 1] + line.length + 1);
  const title = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/;
  const list = /^\s*(?:[-+*•]|\d+[.)、])[ \t]+/;
  const fence = /^ {0,3}(`{3,}|~{3,})/;
  const delimiterRow = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
  const isTable = (i: number) => lines[i].includes("|") && delimiterRow.test(lines[i + 1] || "");
  const mathEnd = (line: string) => {
    const value = line.trimStart();
    if (value.startsWith("$$")) return "$$";
    if (value.startsWith("\\[")) return "\\]";
    return undefined;
  };
  const structureAt = (i: number): ParsedBlock["structure"] => {
    const line = lines[i];
    if (fence.test(line)) return "code";
    if (mathEnd(line)) return "formula";
    if (title.test(line)) return "heading";
    if (list.test(line)) return "list-item";
    if (isTable(i)) return "table";
    return undefined;
  };

  for (let i = 0; i < lines.length;) {
    if (!lines[i].trim()) {
      i++;
      continue;
    }
    const first = i++;
    const line = lines[first];
    const structure = structureAt(first);
    if (structure === "heading") {
      const [, hashes, name] = title.exec(line)!;
      headings.length = hashes.length - 1;
      headings.push(name.trim());
    } else if (structure === "code") {
      const marker = fence.exec(line)![1];
      const close = new RegExp("^ {0,3}" + marker[0] + "{" + marker.length + ",}[ \\t]*$");
      while (i < lines.length && !close.test(lines[i])) i++;
      if (i < lines.length) i++;
    } else if (structure === "formula") {
      const end = mathEnd(line)!;
      if (!line.trimStart().slice(2).trimEnd().endsWith(end)) {
        while (i < lines.length && !lines[i].trimEnd().endsWith(end)) i++;
        if (i < lines.length) i++;
      }
    } else if (structure === "table") {
      i++; // Delimiter line
      while (i < lines.length && lines[i].includes("|") && !structureAt(i)) i++;
    } else {
      while (i < lines.length && lines[i].trim() && !structureAt(i)) i++;
    }
    const start = starts[first];
    const end = starts[i - 1] + lines[i - 1].length;
    const value = text.slice(start, end).trimEnd();
    const previous = blocks.at(-1);
    const introduction = previous?.text.split("\n").at(-1)?.trim();
    const listTitle =
      structure === "list-item" && previous
        ? previous.structure === "list-item"
          ? previous.contextText
          : introduction && /[：:]$/.test(introduction)
            ? introduction
            : undefined
        : undefined;
    blocks.push({
      text: value,
      ...(structure ? { structure } : {}),
      ...(listTitle ? { contextText: listTitle } : {}),
      location: {
        page,
        paragraph: blocks.length + 1,
        heading: headings.at(-1) ?? null,
        headingPath: headings.filter(Boolean),
        start: offset + start,
        end: offset + start + value.length,
      },
    });
  }
  return blocks;
}
