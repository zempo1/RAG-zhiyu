import { Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError } from "../../../common/api-error";
import {
  ParsedBlock,
  ParsedDocument,
  PdfSourceAnchor,
  RegionBox,
  SourceLocation,
  SourceUnitLocation,
  SourceUnitType,
} from "./parsed-document";
import {
  DoclingClient,
  DoclingParseOptions,
  DoclingParseResult,
  DoclingProgress,
} from "./docling.client";
import { DoclingPageProgressTracker, DoclingProgressCounts } from "./docling-progress";
import { ParseContext } from "./parse-context";
import { VisionEnrichment } from "./vision-fallback.types";
import { VisionFallbackService } from "./vision-fallback.service";
import { PdfTextLayer } from "./pdf/pdf-text-layer";
import { PdfTableGrid, PdfTableGridService } from "./pdf/pdf-table-grid";
import {
  DoclingNode,
  DoclingPageInfo,
  doclingBodyOrder,
  doclingCaptionText,
  doclingNodeLocations,
  doclingNodes,
  doclingPictureChildTexts,
  isFurnitureNode,
} from "./docling-document";

interface Unit {
  id: string;
  type: SourceUnitType;
  text: string;
  contextText?: string;
  locations: SourceUnitLocation[];
  headingPath: string[];
  contentType: ParsedBlock["location"]["contentType"];
  structure?: ParsedBlock["structure"];
  formula?: ParsedBlock["location"]["formula"];
  tableRows?: string[][];
  tableCaption?: string;
  listItems?: number;
}

interface DoclingMapState {
  headingStack: { level: number; text: string }[];
}

function tableMatrix(node: DoclingNode): string[][] {
  const data = node.data || {};
  const cells: any[] = Array.isArray(data.table_cells) ? data.table_cells : [];
  if (!cells.length) return [];
  const rows = new Map<number, Map<number, string>>();
  let maxRow = 0,
    maxCol = 0;
  for (const cell of cells) {
    const row = Number(cell.start_row_offset_idx ?? cell.row ?? 0);
    const col = Number(cell.start_col_offset_idx ?? cell.col ?? 0);
    const text = String(cell.text ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
    maxRow = Math.max(maxRow, row);
    maxCol = Math.max(maxCol, col);
    if (!rows.has(row)) rows.set(row, new Map());
    rows.get(row)!.set(col, text);
  }
  const rowCount = Number(data.num_rows || maxRow + 1);
  const colCount = Number(data.num_cols || maxCol + 1);
  const result: string[][] = [];
  for (let row = 0; row < rowCount; row++)
    result.push(Array.from({ length: colCount }, (_, col) => rows.get(row)?.get(col) || ""));
  return result;
}

function tableMarkdownFromRows(rows: string[][]): string {
  const lines: string[] = [];
  for (let row = 0; row < rows.length; row++) {
    const values = rows[row];
    lines.push("| " + values.join(" | ") + " |");
    if (row === 0 && rows.length > 1)
      lines.push("| " + values.map(() => "---").join(" | ") + " |");
  }
  return lines.join("\n");
}

function tableMarkdown(node: DoclingNode): string {
  const rows = tableMatrix(node);
  return rows.length ? tableMarkdownFromRows(rows) : String(node.text || node.orig || "[表格]");
}

const boxArea = (box: RegionBox) =>
  Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);

const boxCenter = (box: RegionBox): [number, number] => [
  (box[0] + box[2]) / 2,
  (box[1] + box[3]) / 2,
];

function insideGrid(location: SourceUnitLocation, grid: PdfTableGrid): boolean {
  if (location.page !== grid.page) return false;
  const [x, y] = boxCenter(location.bbox);
  if (
    x >= grid.bbox[0] - 0.002 &&
    x <= grid.bbox[2] + 0.002 &&
    y >= grid.bbox[1] - 0.002 &&
    y <= grid.bbox[3] + 0.002
  )
    return true;
  const overlapX = Math.max(0, Math.min(location.bbox[2], grid.bbox[2]) - Math.max(location.bbox[0], grid.bbox[0]));
  const overlapY = Math.max(0, Math.min(location.bbox[3], grid.bbox[3]) - Math.max(location.bbox[1], grid.bbox[1]));
  const overlap = overlapX * overlapY;
  const smaller = Math.min(boxArea(location.bbox), boxArea(grid.bbox));
  return smaller > 0 && overlap / smaller > 0.5;
}

function sameGridColumns(left: PdfTableGrid, right: PdfTableGrid): boolean {
  return (
    left.columns.length >= 3 &&
    left.columns.length === right.columns.length &&
    left.columns.every((value, index) => Math.abs(value - right.columns[index]) <= 0.006) &&
    Math.abs(left.bbox[0] - right.bbox[0]) <= 0.006 &&
    Math.abs(left.bbox[2] - right.bbox[2]) <= 0.006
  );
}

function adjacentGrids(left: PdfTableGrid, right: PdfTableGrid): boolean {
  return (
    right.page === left.page + 1 &&
    left.bbox[3] >= 0.7 &&
    right.bbox[1] <= 0.3 &&
    sameGridColumns(left, right)
  );
}

function applyTableGrids(
  units: Unit[],
  pages: Map<number, DoclingPageInfo>,
  gridsInput?: Map<number, PdfTableGrid[]>,
): void {
  if (!gridsInput?.size) return;
  const grids = [...gridsInput.entries()]
    .flatMap(([page, entries]) => entries.map((grid) => ({ ...grid, page })))
    .filter((grid) => pages.has(grid.page));
  if (!grids.length) return;
  const tableUnits = units.filter((unit) => unit.type === "table");
  const overlapsTable = (grid: PdfTableGrid) =>
    tableUnits.some((unit) =>
      unit.locations.some((location) => insideGrid(location, grid)),
    );
  const used = grids.filter(
    (grid) =>
      overlapsTable(grid) ||
      grids.some((other) => adjacentGrids(grid, other) || adjacentGrids(other, grid)),
  );
  if (!used.length) return;

  const removed = new Set<Unit>();
  const insertions = new Map<number, Unit[]>();
  const sortGrids = [...used].sort(
    (a, b) => a.page - b.page || a.bbox[1] - b.bbox[1],
  );
  for (const grid of sortGrids) {
    const selected = units.filter(
      (unit) =>
        unit.type !== "heading" &&
        unit.locations.some((location) => insideGrid(location, grid)),
    );
    for (const unit of selected) removed.add(unit);
    let insertAt = selected.length
      ? units.findIndex((unit) => unit === selected[0])
      : units.findIndex((unit) => {
          const location = unit.locations[0];
          if (!location) return false;
          if (location.page > grid.page) return true;
          if (location.page !== grid.page) return false;
          return boxCenter(location.bbox)[1] > grid.bbox[3];
        });
    if (insertAt < 0) insertAt = units.length;
    const overlapping = selected.find((unit) => unit.type === "table");
    const headingPath =
      selected[0]?.headingPath ??
      [...units]
        .reverse()
        .find((unit) => {
          const location = unit.locations[0];
          return (
            location &&
            (location.page < grid.page ||
              (location.page === grid.page && location.bbox[1] < grid.bbox[1]))
          );
        })?.headingPath ??
      [];
    const caption = overlapping?.tableCaption;
    const rows = grid.tableRows;
    const id =
      overlapping?.id ??
      `pdf-table:${grid.page}:${createHash("sha256")
        .update(JSON.stringify([grid.page, grid.bbox, grid.columns, rows]))
        .digest("hex")
        .slice(0, 20)}`;
    const unit: Unit = {
      id,
      type: "table",
      text: caption ? caption + "\n\n" + tableMarkdownFromRows(rows) : tableMarkdownFromRows(rows),
      locations: [{ page: grid.page, bbox: grid.bbox }],
      headingPath,
      contentType: "table",
      structure: "table",
      tableRows: rows,
      ...(caption ? { tableCaption: caption } : {}),
    };
    const existing = insertions.get(insertAt) || [];
    existing.push(unit);
    insertions.set(insertAt, existing);
  }
  const output: Unit[] = [];
  for (let index = 0; index <= units.length; index++) {
    const additions = insertions.get(index);
    if (additions) output.push(...additions);
    if (index === units.length) break;
    const unit = units[index];
    if (!removed.has(unit)) output.push(unit);
  }
  units.splice(0, units.length, ...output);
}

const TERMINAL_PUNCTUATION = /[。！？.!?]$/;
const LIST_MARKER = /^\s*(?:[（(]?\d+[）).、]|[一二三四五六七八九十]+[、）)]|[-•·●▪])/u;

function joinContinuationText(left: string, right: string) {
  const leftText = left.trimEnd();
  const rightText = right.trimStart();
  if (/[A-Za-z]-$/.test(leftText) && /^[a-z]/.test(rightText))
    return leftText.slice(0, -1) + rightText;
  if (/[A-Za-z0-9]$/.test(leftText) && /^[A-Za-z0-9]/.test(rightText))
    return leftText + " " + rightText;
  return leftText + rightText;
}

function canMergeCrossPageContinuation(previous: Unit, current: Unit): boolean {
  if (
    (previous.type !== "list" && previous.type !== "paragraph") ||
    (current.type !== "paragraph" &&
      !(current.type === "list" && previous.type === "list")) ||
    previous.contentType !== "native" ||
    current.contentType !== "native" ||
    previous.headingPath.join("\u0000") !== current.headingPath.join("\u0000") ||
    !previous.locations.length ||
    !current.locations.length
  )
    return false;
  const previousLocation = previous.locations.at(-1)!;
  const currentLocation = current.locations[0];
  if (currentLocation.page !== previousLocation.page + 1) return false;
  if (previousLocation.bbox[3] <= 0.7 || currentLocation.bbox[1] >= 0.3) return false;
  if (Math.abs(currentLocation.bbox[0] - previousLocation.bbox[0]) > 0.05) return false;
  if (TERMINAL_PUNCTUATION.test(previous.text.trim())) return false;
  if (LIST_MARKER.test(current.text.trim())) return false;
  return true;
}

function mergeCrossPageContinuations(units: Unit[]): void {
  const output: Unit[] = [];
  for (const unit of units) {
    const previous = output.at(-1);
    if (previous && canMergeCrossPageContinuation(previous, unit)) {
      previous.text = joinContinuationText(previous.text, unit.text);
      previous.locations.push(...unit.locations);
      if (previous.type === "list" && unit.type === "list")
        previous.listItems =
          (previous.listItems ?? 0) + Math.max(0, (unit.listItems ?? 1) - 1);
      continue;
    }
    output.push(unit);
  }
  units.splice(0, units.length, ...output);
}

function mergeAdjacentTables(units: Unit[]): void {
  for (let index = 0; index < units.length; index++) {
    const previous = units[index];
    if (previous.type !== "table" || !previous.tableRows?.length) continue;
    let previousRows = previous.tableRows;
    while (true) {
      const previousLocation = previous.locations.at(-1);
      if (!previousLocation) break;
      if (previous.locations.length === 1 && previousLocation.bbox[3] < 0.7) break;
      const nextIndex = units.findIndex(
        (unit, candidateIndex) =>
          candidateIndex !== index &&
          unit.type === "table" &&
          unit.tableRows?.length &&
          unit.locations[0]?.page === previousLocation.page + 1 &&
          unit.locations[0].bbox[1] <= 0.3,
      );
      if (nextIndex < 0) break;
      const next = units[nextIndex];
      const nextLocation = next.locations[0];
      const nextRows = next.tableRows;
      if (!nextLocation || !nextRows?.length) break;
      if (
        Math.abs(previousLocation.bbox[0] - nextLocation.bbox[0]) > 0.05 ||
        Math.abs(previousLocation.bbox[2] - nextLocation.bbox[2]) > 0.05
      )
        break;
      const previousColumns = previousRows[0]?.length || 0;
      const nextColumns = nextRows[0]?.length || 0;
      if (!previousColumns || previousColumns !== nextColumns) break;
      const duplicateHeader =
        previousRows[0].join("\u0000") === nextRows[0].join("\u0000");
      const rows: string[][] = [
        ...previousRows,
        ...(duplicateHeader ? nextRows.slice(1) : nextRows),
      ];
      previousRows = rows;
      previous.tableRows = rows;
      previous.text = previous.tableCaption
        ? previous.tableCaption + "\n\n" + tableMarkdownFromRows(rows)
        : tableMarkdownFromRows(rows);
      previous.locations.push(...next.locations);
      units.splice(nextIndex, 1);
      if (nextIndex < index) index--;
    }
  }
}

interface ParseRange {
  start: number;
  end: number;
  mode: "default" | "full_page";
  fullDocument?: boolean;
}

const NATIVE_TEXT_MIN_CHARS = 20;
const DEFAULT_PAGE_BATCH_SIZE = 4;

function markdownColumnCount(text: string): number {
  const row = text
    .split("\n")
    .find((line) => line.includes("|") && !/^\s*\|?\s*:?-+/.test(line));
  if (!row) return 0;
  return Math.max(0, row.split("|").length - 2);
}

function tableContinuation(previous: ParsedBlock, next: ParsedBlock): boolean {
  if (
    previous.location.sourceUnitType !== "table" ||
    next.location.sourceUnitType !== "table"
  )
    return false;
  const previousLocation = previous.location.locations?.at(-1);
  const nextLocation = next.location.locations?.[0];
  if (!previousLocation || !nextLocation) return false;
  if (nextLocation.page !== previousLocation.page + 1) return false;
  if (previousLocation.bbox[3] < 0.7 || nextLocation.bbox[1] > 0.3) return false;
  if (
    Math.abs(previousLocation.bbox[0] - nextLocation.bbox[0]) > 0.05 ||
    Math.abs(previousLocation.bbox[2] - nextLocation.bbox[2]) > 0.05
  )
    return false;
  const previousColumns = markdownColumnCount(previous.text);
  const nextColumns = markdownColumnCount(next.text);
  return !previousColumns || !nextColumns || previousColumns === nextColumns;
}

/**
 * Page batching parses ranges independently, so a table spanning a batch
 * boundary arrives as two adjacent table blocks. Link the chain into one
 * retrieval group so either half expands to the complete table.
 */
export function linkCrossPartTables(parsed: ParsedDocument): void {
  const blocks = parsed.blocks;
  for (let index = 0; index < blocks.length; ) {
    if (blocks[index].location.sourceUnitType !== "table") {
      index++;
      continue;
    }
    const group = [blocks[index]];
    let cursor = index;
    while (cursor + 1 < blocks.length && tableContinuation(blocks[cursor], blocks[cursor + 1])) {
      cursor++;
      group.push(blocks[cursor]);
    }
    if (group.length > 1) {
      const first = group[0];
      const last = group[group.length - 1];
      const groupId = `table-context:${first.location.sourceUnitId}:${last.location.sourceUnitId}`;
      const groupText = group.map((block) => block.text).join("\n\n");
      const groupLocation: SourceLocation = {
        ...first.location,
        sourceUnitId: groupId,
        start: first.location.start,
        end: last.location.end,
        ...(group.some((block) => block.location.anchors)
          ? {
              anchorVersion: 1 as const,
              anchors: group.flatMap((block) => block.location.anchors || []),
            }
          : {}),
        locations: group.flatMap((block) => block.location.locations || []),
      };
      const contextParent = { id: groupId, text: groupText, location: groupLocation };
      for (const block of group) block.contextParent = contextParent;
      for (const block of group.slice(1)) {
        if (!block.contextText) block.contextText = first.text;
      }
    }
    index = cursor + 1;
  }
}

function mapDoclingUnits(
  document: DoclingNode,
  pagesInput: DoclingPageInfo[],
  enrichmentsInput: VisionEnrichment[] = [],
  sourceUnitPrefix = "",
  tableGrids?: Map<number, PdfTableGrid[]>,
  state?: DoclingMapState,
): Unit[] {
  const pages = new Map<number, DoclingPageInfo>();
  for (const page of pagesInput) pages.set(Number(page.page), page);
  const docPages = document.pages || {};
  for (const [key, value] of Object.entries<any>(docPages)) {
    const page = Number(value?.page_no ?? key);
    if (!pages.has(page))
      pages.set(page, {
        page,
        width: Number(value?.size?.width || 0),
        height: Number(value?.size?.height || 0),
      });
  }
  const nodes = doclingNodes(document);
  const enrichments = enrichmentsInput.filter((enrichment) => enrichment.text.trim());
  const pictureEnrichments = new Map<string, VisionEnrichment>();
  const tableEnrichments = new Map<string, VisionEnrichment>();
  const formulaEnrichments = new Map<string, VisionEnrichment>();
  const pageEnrichments = new Map<number, VisionEnrichment>();
  for (const enrichment of enrichments) {
    if (enrichment.kind === "page") {
      pageEnrichments.set(enrichment.page, enrichment);
      continue;
    }
    if (!enrichment.targetRef) continue;
    if (enrichment.kind === "picture") pictureEnrichments.set(enrichment.targetRef, enrichment);
    else if (enrichment.kind === "table") tableEnrichments.set(enrichment.targetRef, enrichment);
    else if (enrichment.kind === "formula")
      formulaEnrichments.set(enrichment.targetRef, enrichment);
  }

  const captionOwners = new Map<string, DoclingNode>();
  for (const kind of ["texts", "tables", "pictures"]) {
    for (const node of document[kind] || [])
      for (const caption of node?.captions || [])
        if (typeof caption?.$ref === "string") captionOwners.set(caption.$ref, node);
  }
  const captionText = (owner: DoclingNode): string => doclingCaptionText(owner, nodes);
  const ordered = doclingBodyOrder(document, nodes);
  const headingPages = new Map<string, Set<number>>();
  for (const entry of ordered) {
    if (entry.kind !== "text" || String(entry.node.label || "") !== "section_header") continue;
    const value = String(entry.node.text ?? entry.node.orig ?? "").trim();
    if (!value) continue;
    const page = doclingNodeLocations(entry.node, pages)[0]?.page;
    if (page === undefined) continue;
    const pagesForText = headingPages.get(value) ?? new Set<number>();
    pagesForText.add(page);
    headingPages.set(value, pagesForText);
  }
  const repeatedHeadings = new Set(
    [...headingPages.entries()]
      .filter(([, pagesForText]) => pagesForText.size > 1)
      .map(([value]) => value),
  );

  const bodyTextValues = new Set<string>();
  for (const entry of ordered) {
    if (entry.kind !== "text" || isFurnitureNode(entry.node)) continue;
    const value = String(entry.node.text ?? entry.node.orig ?? "").trim();
    if (value) bodyTextValues.add(value);
  }
  const childTexts = (node: DoclingNode): string[] =>
    doclingPictureChildTexts(node, nodes, bodyTextValues);

  const headingStack = state?.headingStack ?? [];
  const units: Unit[] = [];
  let previousList: Unit | undefined;
  for (const entry of ordered) {
    const node = entry.node;
    if (isFurnitureNode(node)) continue;
    const selfRef = String(node.self_ref || "");
    if (captionOwners.has(selfRef)) continue;
    const locations = doclingNodeLocations(node, pages);
    const headingPath = headingStack.map((item) => item.text);
    if (entry.kind === "text") {
      const label = String(node.label || "paragraph");
      const formulaEnrichment = formulaEnrichments.get(selfRef);
      const text =
        String(node.text ?? node.orig ?? "").trim() || formulaEnrichment?.text.trim() || "";
      if (!text) continue;
      if (label === "section_header") {
        // Running headers are sometimes labelled section_header by Docling.
        if (repeatedHeadings.has(text)) continue;
        const level = Math.max(1, Number(node.level || 1));
        while (headingStack.length && headingStack.at(-1)!.level >= level) headingStack.pop();
        headingStack.push({ level, text });
        previousList = undefined;
        units.push({
          id: `${sourceUnitPrefix}docling:${selfRef}`,
          type: "heading",
          text,
          locations,
          headingPath: headingStack.map((item) => item.text),
          contentType: "native",
          structure: "heading",
        });
        continue;
      }
      if (label === "list_item") {
        const heading = headingStack.map((item) => item.text);
        if (
          previousList &&
          previousList.headingPath.join("\u0000") === heading.join("\u0000")
        ) {
          previousList.text += "\n" + text;
          previousList.locations.push(...locations);
          previousList.listItems = (previousList.listItems ?? 0) + 1;
          continue;
        }
        previousList = {
          id: `${sourceUnitPrefix}docling:${selfRef}`,
          type: "list",
          text,
          locations: [...locations],
          headingPath: heading,
          contentType: "native",
          structure: "list-item",
          listItems: 1,
        };
        units.push(previousList);
        continue;
      }
      previousList = undefined;
      if (label === "formula") {
        units.push({
          id: `${sourceUnitPrefix}docling:${selfRef}`,
          type: "formula",
          text,
          locations,
          headingPath,
          contentType: "formula",
          structure: "formula",
          formula: {
            latex: text,
            transcription: text,
            status: formulaEnrichment ? "uncertain" : "verified",
          },
        });
        continue;
      }
      units.push({
        id: `${sourceUnitPrefix}docling:${selfRef}`,
        type: "paragraph",
        text,
        locations,
        headingPath,
        contentType: "native",
      });
      continue;
    }
    if (entry.kind === "table") {
      previousList = undefined;
      const caption = captionText(node);
      const tableEnrichment = tableEnrichments.get(selfRef);
      const rows = tableEnrichment ? [] : tableMatrix(node);
      const markdown = tableEnrichment
        ? tableEnrichment.text.trim()
        : rows.length
          ? tableMarkdownFromRows(rows)
          : tableMarkdown(node);
      units.push({
        id: `${sourceUnitPrefix}docling:${selfRef}`,
        type: "table",
        text: caption ? caption + "\n\n" + markdown : markdown,
        locations,
        headingPath,
        contentType: "table",
        structure: "table",
        ...(rows.length ? { tableRows: rows, tableCaption: caption } : {}),
      });
      continue;
    }
    const caption = captionText(node);
    const pictureEnrichment = pictureEnrichments.get(selfRef);
    const pictureText = pictureEnrichment
      ? caption
        ? caption + "\n" + pictureEnrichment.text.trim()
        : pictureEnrichment.text.trim()
      : [caption, ...childTexts(node)].filter(Boolean).join("\n");
    if (pictureText.trim() && pictureText.trim() !== "[图片]") previousList = undefined;
    units.push({
      id: `${sourceUnitPrefix}docling:${selfRef}`,
      type: "figure",
      text: pictureText || "[图片]",
      locations,
      headingPath,
      contentType: "figure",
    });
  }

  applyTableGrids(units, pages, tableGrids);
  mergeAdjacentTables(units);
  mergeCrossPageContinuations(units);

  for (const [page, enrichment] of [...pageEnrichments.entries()].sort((a, b) => a[0] - b[0])) {
    const firstOnPage = units.find((unit) => unit.locations.some((location) => location.page === page));
    const headingPath = firstOnPage?.headingPath || [];
    for (let index = units.length - 1; index >= 0; index--) {
      const unit = units[index];
      if (unit.type === "heading") continue;
      if (unit.locations.some((location) => location.page === page)) units.splice(index, 1);
    }
    let insertAt = units.findIndex(
      (unit) => (unit.locations[0]?.page ?? page) > page,
    );
    if (insertAt < 0) insertAt = units.length;
    units.splice(insertAt, 0, {
      id: `${sourceUnitPrefix}vision:page:${page}`,
      type: "paragraph",
      text: enrichment.text.trim(),
      locations: [{ page, bbox: enrichment.bbox }],
      headingPath,
      contentType: "ocr",
    });
  }

  for (let index = 0; index < units.length; index++) {
    const unit = units[index];
    if (unit.type !== "figure") continue;
    const location = unit.locations[0];
    if (!location) continue;
    const [, top, , bottom] = location.bbox;
    const contextFor = (candidate: Unit, candidateLocation: SourceUnitLocation): string => {
      if (candidate.type === "list" && candidate.locations.length === candidate.text.split("\n").length) {
        const itemIndex = candidate.locations.indexOf(candidateLocation);
        if (itemIndex >= 0) return candidate.text.split("\n")[itemIndex];
      }
      return candidate.text;
    };
    let best: { text: string; distance: number } | undefined;
    for (let otherIndex = 0; otherIndex < units.length; otherIndex++) {
      if (otherIndex === index) continue;
      const other = units[otherIndex];
      if (other.type === "figure" || other.type === "heading") continue;
      for (const nearby of other.locations) {
        if (nearby.page !== location.page) continue;
        const [, otherTop, , otherBottom] = nearby.bbox;
        let distance: number | undefined;
        if (otherBottom <= top + 0.005) distance = top - otherBottom;
        else if (otherTop >= bottom - 0.005) distance = otherTop - bottom;
        if (distance == null || distance > 0.08) continue;
        if (!best || distance < best.distance)
          best = { text: contextFor(other, nearby), distance };
      }
    }
    if (best) unit.contextText = best.text;
  }

  return units;
}

function buildParsedDocument(units: Unit[]): ParsedDocument {
  const blocks: ParsedBlock[] = [];
  const blockUnits: { unit: Unit; block: ParsedBlock }[] = [];
  let offset = 0;
  for (const unit of units) {
    const text = unit.text.trim();
    if (!text) continue;
    if (blocks.length) offset += 2;
    const start = offset;
    const end = start + text.length;
    const locations = unit.locations.length
      ? unit.locations
      : [{ page: 1, bbox: [0, 0, 1, 1] as RegionBox }];
    const anchors: PdfSourceAnchor[] = locations.map((location) => ({
      page: location.page,
      start,
      end,
      rects: (location.rects?.length ? location.rects : [location.bbox]).map(
        (rect) => [...rect] as RegionBox,
      ),
      kind:
        unit.contentType === "ocr"
          ? "ocr"
          : unit.type === "paragraph" || unit.type === "list" || unit.type === "heading"
            ? "native"
            : "region",
    }));
    const heading = unit.headingPath.at(-1) ?? null;
    const block: ParsedBlock = {
      text,
      ...(unit.structure ? { structure: unit.structure } : {}),
      ...(unit.contextText ? { contextText: unit.contextText } : {}),
      location: {
        page: locations[0].page,
        paragraph: blocks.length + 1,
        heading,
        headingPath: unit.headingPath,
        start,
        end,
        contentType: unit.contentType,
        sourceUnitId: unit.id,
        sourceUnitType: unit.type,
        locations,
        anchorVersion: 1,
        anchors,
        ...(unit.formula ? { formula: unit.formula } : {}),
      },
    };
    blocks.push(block);
    blockUnits.push({ unit, block });
    offset = end;
  }

  const meaningfulDependent = (unit: Unit) => {
    if (unit.type === "list") return (unit.listItems ?? 0) >= 2;
    if (unit.type === "table") return Boolean(unit.text.trim());
    if (unit.type === "figure") {
      const value = unit.text.trim();
      return Boolean(value) && value !== "[图片]";
    }
    return false;
  };
  // Link a paragraph with the list/table/figure blocks that directly follow it
  // in the same section, independent of punctuation. The group is used as the
  // retrieval parent so any member brings the complete context into evidence.
  for (let index = 0; index < blockUnits.length; index++) {
    const { unit, block } = blockUnits[index];
    if (unit.type !== "paragraph") continue;
    let end = index + 1;
    while (end < blockUnits.length) {
      const next = blockUnits[end];
      if (next.unit.headingPath.join("\u0000") !== unit.headingPath.join("\u0000")) break;
      if (!["list", "table", "figure"].includes(next.unit.type)) break;
      if (!meaningfulDependent(next.unit)) break;
      end++;
    }
    if (end === index + 1) continue;
    const group = blockUnits.slice(index, end);
    const firstLocation = group[0].block.location;
    const lastLocation = group[group.length - 1].block.location;
    const groupId = `context:${firstLocation.sourceUnitId}:${lastLocation.sourceUnitId}`;
    const groupText = group.map((item) => item.block.text).join("\n\n");
    const groupLocation: SourceLocation = {
      ...firstLocation,
      sourceUnitId: groupId,
      start: firstLocation.start,
      end: lastLocation.end,
      ...(group.some((item) => item.block.location.anchors)
        ? {
            anchorVersion: 1 as const,
            anchors: group.flatMap((item) => item.block.location.anchors || []),
          }
        : {}),
      locations: group.flatMap((item) => item.block.location.locations || []),
    };
    for (const item of group)
      item.block.contextParent = { id: groupId, text: groupText, location: groupLocation };
    for (const item of group.slice(1)) {
      if (!item.block.contextText) item.block.contextText = block.text;
    }
    index = end - 1;
  }
  // Blocks that are not part of a group still get the immediately preceding
  // paragraph as retrieval context (for example a one-item list or a table).
  for (let index = 1; index < blockUnits.length; index++) {
    const { unit, block } = blockUnits[index];
    if (!["list", "table", "figure"].includes(unit.type) || block.contextText) continue;
    if (unit.type === "figure" && block.text.trim() === "[图片]") continue;
    const previous = blockUnits[index - 1];
    if (
      previous.unit.type === "paragraph" &&
      previous.unit.headingPath.join("\u0000") === unit.headingPath.join("\u0000")
    )
      block.contextText = previous.block.text;
  }

  const text = blocks.map((block) => block.text).join("\n\n");
  return { text, blocks };
}

export function mapDoclingDocument(
  document: DoclingNode,
  pagesInput: DoclingPageInfo[],
  enrichmentsInput: VisionEnrichment[] = [],
  sourceUnitPrefix = "",
  tableGrids?: Map<number, PdfTableGrid[]>,
  state?: DoclingMapState,
): ParsedDocument {
  return buildParsedDocument(
    mapDoclingUnits(document, pagesInput, enrichmentsInput, sourceUnitPrefix, tableGrids, state),
  );
}

@Injectable()
export class DoclingParser {
  private readonly logger = new Logger(DoclingParser.name);
  constructor(
    private readonly config: ConfigService,
    private readonly client: DoclingClient,
    @Optional() private readonly visionFallback?: VisionFallbackService,
    @Optional() private readonly nativeText?: PdfTextLayer,
    @Optional() private readonly tableGrids?: PdfTableGridService,
  ) {}

  private cacheDirectory() {
    const root = String(this.config.get("DOCLING_CACHE_DIR") || ".data/docling-parsed");
    return root;
  }

  private configuredOcrMode(): "auto" | "default" | "full_page" {
    const value = this.config.get("DOCLING_OCR_MODE");
    return value === "default" || value === "full_page" ? value : "auto";
  }

  private pageBatchSize(): number {
    const value = Number(this.config.get("DOCLING_PAGE_BATCH_SIZE") || DEFAULT_PAGE_BATCH_SIZE);
    return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_PAGE_BATCH_SIZE;
  }

  private options(
    mode: "default" | "full_page",
    pageStart?: number,
    pageEnd?: number,
  ): DoclingParseOptions {
    return {
      ocr: this.config.get("DOCLING_OCR") !== false,
      ocrLang: String(this.config.get("DOCLING_OCR_LANG") || "ch"),
      tableStructure: this.config.get("DOCLING_TABLE_STRUCTURE") !== false,
      formulaEnrichment: this.config.get("DOCLING_FORMULA_ENRICHMENT") === true,
      pictureDescription: this.config.get("DOCLING_PICTURE_DESCRIPTION") === true,
      ocrMode: mode,
      ...(pageStart && pageEnd ? { pageStart, pageEnd } : {}),
    };
  }

  private async rangePlan(
    bytes: Buffer,
    context?: ParseContext,
  ): Promise<{ ranges: ParseRange[]; totalPages?: number }> {
    const configured = this.configuredOcrMode();
    if (!this.nativeText) {
      return {
        ranges: [
          {
            start: 1,
            end: 0,
            mode: configured === "default" ? "default" : "full_page",
            fullDocument: true,
          },
        ],
      };
    }
    let stats: { numPages: number; chars: Map<number, number> };
    try {
      stats = await this.nativeText.pageTextLengths(bytes, context?.signal);
    } catch (error) {
      if (context?.signal?.aborted || configured === "auto") throw error;
      return {
        ranges: [
          {
            start: 1,
            end: 0,
            mode: configured === "default" ? "default" : "full_page",
            fullDocument: true,
          },
        ],
      };
    }
    if (configured !== "auto") {
      const ranges: ParseRange[] = [
        {
          start: 1,
          end: stats.numPages,
          mode: configured === "default" ? "default" : "full_page",
        },
      ];
      return this.splitRanges(ranges, stats.numPages);
    }
    const ranges: ParseRange[] = [];
    for (let page = 1; page <= stats.numPages; page++) {
      const mode: "default" | "full_page" =
        (stats.chars.get(page) ?? 0) >= NATIVE_TEXT_MIN_CHARS ? "default" : "full_page";
      const last = ranges.at(-1);
      if (last && last.mode === mode) last.end = page;
      else ranges.push({ start: page, end: page, mode });
    }
    if (!ranges.length) ranges.push({ start: 1, end: 0, mode: "full_page", fullDocument: true });
    return this.splitRanges(ranges, stats.numPages);
  }

  private splitRanges(
    ranges: ParseRange[],
    totalPages: number,
  ): { ranges: ParseRange[]; totalPages?: number } {
    const batch = this.pageBatchSize();
    const chunked: ParseRange[] = [];
    for (const range of ranges) {
      const pages = range.end - range.start + 1;
      if (!range.fullDocument && range.end >= range.start && pages > batch) {
        for (let start = range.start; start <= range.end; start += batch)
          chunked.push({
            start,
            end: Math.min(range.end, start + batch - 1),
            mode: range.mode,
          });
      } else {
        chunked.push(range);
      }
    }
    if (chunked.length === 1) chunked[0].fullDocument = true;
    return { ranges: chunked, totalPages };
  }

  private async loadRange(
    bytes: Buffer,
    filename: string,
    options: DoclingParseOptions,
    health: { manifest: string; parserVersion: string },
    directory: string,
    context?: ParseContext,
    onProgress?: (event: DoclingProgress) => void | Promise<void>,
  ): Promise<{ result: DoclingParseResult; cacheHit: boolean }> {
    const key = createHash("sha256")
      .update(bytes)
      .update(JSON.stringify({ options, manifest: health.manifest, parserVersion: health.parserVersion }))
      .digest("hex");
    const cachePath = join(directory, `${key}.json`);
    let result: DoclingParseResult | undefined;
    let cacheHit = false;
    try {
      const cached = JSON.parse(await readFile(cachePath, "utf8")) as DoclingParseResult;
      if (cached?.manifest === health.manifest && cached?.document) result = cached;
    } catch (error: any) {
      if (error?.code && error.code !== "ENOENT") throw error;
    }
    if (result) cacheHit = true;
    if (!result) {
      this.logger.log(
        JSON.stringify({
          event: "docling-parse-start",
          filename,
          bytes: bytes.length,
          ocrMode: options.ocrMode,
          ...(options.pageStart ? { pageStart: options.pageStart } : {}),
          ...(options.pageEnd ? { pageEnd: options.pageEnd } : {}),
        }),
      );
      context?.beforeRequest?.();
      result = await this.client.parse(
        bytes,
        filename,
        options,
        context?.signal,
        onProgress,
      );
      await mkdir(directory, { recursive: true });
      await writeFile(cachePath, JSON.stringify(result));
    }
    return { result, cacheHit };
  }

  async parseStructured(
    bytes: Buffer,
    filename: string,
    progress?: (done: number, total: number) => void | Promise<void>,
    context?: ParseContext,
  ): Promise<ParsedDocument> {
    const startedAt = Date.now();
    if (!bytes.length) throw new ApiError(400, "文件不能为空");
    await context?.guard?.();
    context?.signal?.throwIfAborted();
    const health = await this.client.health(context?.signal);
    const directory = this.cacheDirectory();
    const plan = await this.rangePlan(bytes, context);
    let tableGrids: Map<number, PdfTableGrid[]> | undefined;
    if (this.tableGrids) {
      try {
        tableGrids = await this.tableGrids.detect(bytes, context?.signal);
      } catch (error) {
        if (context?.signal?.aborted) throw error;
        this.logger.warn(
          JSON.stringify({
            event: "pdf-table-grid-failed",
            filename,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
    const units: Unit[] = [];
    const mapState: DoclingMapState = { headingStack: [] };
    const visionBudget = { calls: 0 };
    let pageCount = plan.totalPages ?? 0;
    const tracker = new DoclingPageProgressTracker(plan.totalPages);
    const reportCounts = async (counts: DoclingProgressCounts) => {
      if (counts.totalPages !== null) await progress?.(counts.pages, counts.totalPages);
      await context?.progress?.(counts);
    };
    let totalTexts = 0;
    let totalTables = 0;
    let totalPictures = 0;
    let totalEnrichments = 0;
    let cacheHits = 0;
    for (const range of plan.ranges) {
      await context?.guard?.();
      context?.signal?.throwIfAborted();
      const options = this.options(
        range.mode,
        range.fullDocument ? undefined : range.start,
        range.fullDocument ? undefined : range.end,
      );
      let rangeReportedTotal: number | null = null;
      const onProgress = async (event: DoclingProgress) => {
        if (event.totalPages !== null) rangeReportedTotal = event.totalPages;
        await reportCounts(tracker.update(event));
      };
      const { result, cacheHit } = await this.loadRange(
        bytes,
        filename,
        options,
        health,
        directory,
        context,
        onProgress,
      );
      if (cacheHit) cacheHits++;
      if (!pageCount) pageCount = result.pages.length;
      const requestedPages = range.fullDocument
        ? (plan.totalPages ?? rangeReportedTotal ?? result.pages.length)
        : range.end - range.start + 1;
      await reportCounts(tracker.finishRange(requestedPages));
      const enrichments = this.visionFallback
        ? await this.visionFallback.enrich(result, {
            bytes,
            context,
            filename,
            budget: visionBudget,
          })
        : [];
      await context?.guard?.();
      totalTexts += result.document?.texts?.length || 0;
      totalTables += result.document?.tables?.length || 0;
      totalPictures += result.document?.pictures?.length || 0;
      totalEnrichments += enrichments.length;
      const prefix = plan.ranges.length > 1 ? `range-${range.start}-${range.end}:` : "";
      units.push(
        ...mapDoclingUnits(
          result.document,
          result.pages,
          enrichments,
          prefix,
          tableGrids,
          mapState,
        ),
      );
    }
    mergeAdjacentTables(units);
    mergeCrossPageContinuations(units);
    const parsed = buildParsedDocument(units);
    if (plan.ranges.length > 1) linkCrossPartTables(parsed);
    await context?.guard?.();
    const pageTotal = Math.max(1, pageCount);
    await progress?.(pageTotal, pageTotal);
    await context?.progress?.(tracker.finishRange(0));
    this.logger.log(
      JSON.stringify({
        event: "docling-parse",
        filename,
        pages: pageTotal,
        texts: totalTexts,
        tables: totalTables,
        pictures: totalPictures,
        visionEnrichments: totalEnrichments,
        cacheHit: cacheHits === plan.ranges.length,
        ranges: plan.ranges.length,
        elapsedMs: Date.now() - startedAt,
      }),
    );
    return parsed;
  }
}
