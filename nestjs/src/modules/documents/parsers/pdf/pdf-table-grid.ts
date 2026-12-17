import { Injectable } from "@nestjs/common";
import { RegionBox } from "../parsed-document";

export interface PdfTableGrid {
  page: number;
  bbox: RegionBox;
  columns: number[];
  rows: number[];
  tableRows: string[][];
}

interface Segment {
  horizontal: boolean;
  at: number;
  start: number;
  end: number;
}

interface GridGeometry {
  bbox: RegionBox;
  columns: number[];
  rows: number[];
}

interface TextPosition {
  text: string;
  bbox: RegionBox;
}

type Matrix = number[];

const TOLERANCE = 0.003;

const multiply = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[2] * b[1],
  a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3],
  a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4],
  a[1] * b[4] + a[3] * b[5] + a[5],
];

function clustered(values: number[]): number[] {
  const clusters: number[][] = [];
  for (const value of [...values].sort((a, b) => a - b)) {
    const last = clusters.at(-1);
    if (last && value - last[0] <= TOLERANCE * 1.5) last.push(value);
    else clusters.push([value]);
  }
  return clusters.map((group) => (Math.min(...group) + Math.max(...group)) / 2);
}

/**
 * Recover tables drawn with vector rules. Docling's table model can merge rows
 * or turn a continuation page into paragraphs; the PDF rules preserve the
 * original grid even when the text layer is fragmented.
 */
function detectPdfTableGrids(
  list: any,
  ops: any,
  viewport: any,
): GridGeometry[] {
  let matrix: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Matrix[] = [];
  const segments: Segment[] = [];
  const point = (x: number, y: number) => {
    const m = multiply(Array.from(viewport.transform), matrix);
    return [
      (m[0] * x + m[2] * y + m[4]) / viewport.width,
      (m[1] * x + m[3] * y + m[5]) / viewport.height,
    ];
  };
  const line = (a: number[], b: number[]) => {
    if (![...a, ...b].every(Number.isFinite)) return;
    const dx = Math.abs(a[0] - b[0]);
    const dy = Math.abs(a[1] - b[1]);
    if (dy <= 0.0005 && dx >= 0.008)
      segments.push({
        horizontal: true,
        at: (a[1] + b[1]) / 2,
        start: Math.min(a[0], b[0]),
        end: Math.max(a[0], b[0]),
      });
    else if (dx <= 0.0005 && dy >= 0.008)
      segments.push({
        horizontal: false,
        at: (a[0] + b[0]) / 2,
        start: Math.min(a[1], b[1]),
        end: Math.max(a[1], b[1]),
      });
  };
  const stroke = new Set([
    ops.stroke,
    ops.closeStroke,
    ops.fillStroke,
    ops.eoFillStroke,
    ops.closeFillStroke,
    ops.closeEOFillStroke,
  ]);
  for (let i = 0; i < list.fnArray.length; i++) {
    const op = list.fnArray[i];
    const args = list.argsArray[i];
    if (op === ops.save || op === ops.paintFormXObjectBegin) {
      stack.push([...matrix]);
      if (op === ops.paintFormXObjectBegin && args?.[0])
        matrix = multiply(matrix, Array.from(args[0]));
      continue;
    }
    if (op === ops.restore || op === ops.paintFormXObjectEnd) {
      matrix = stack.pop() || matrix;
      continue;
    }
    if (op === ops.transform) {
      matrix = multiply(matrix, Array.from(args));
      continue;
    }
    if (op !== ops.constructPath || args?.[0] === ops.endPath || !args?.[2]) continue;
    const bounds = Array.from(args[2]) as number[];
    const corners = [
      point(bounds[0], bounds[1]),
      point(bounds[2], bounds[1]),
      point(bounds[0], bounds[3]),
      point(bounds[2], bounds[3]),
    ];
    const box = [
      Math.min(...corners.map((p) => p[0])),
      Math.min(...corners.map((p) => p[1])),
      Math.max(...corners.map((p) => p[0])),
      Math.max(...corners.map((p) => p[1])),
    ];
    const width = box[2] - box[0];
    const height = box[3] - box[1];
    // Filled hairline rectangles are common Word/PDF table borders. Large fills are backgrounds.
    if (height <= TOLERANCE && width >= 0.008) {
      line([box[0], (box[1] + box[3]) / 2], [box[2], (box[1] + box[3]) / 2]);
      continue;
    }
    if (width <= TOLERANCE && height >= 0.008) {
      line([(box[0] + box[2]) / 2, box[1]], [(box[0] + box[2]) / 2, box[3]]);
      continue;
    }
    if (!stroke.has(args[0])) continue;
    const path = args[1]?.[0];
    if (!ArrayBuffer.isView(path) && !Array.isArray(path)) continue;
    const data = Array.from(path as ArrayLike<number>);
    let current: number[] | undefined;
    let first: number[] | undefined;
    for (let n = 0; n < data.length; ) {
      const command = data[n++];
      if (command === 0 || command === 1) {
        const next = point(data[n++], data[n++]);
        if (command === 0) first = next;
        else if (current) line(current, next);
        current = next;
      } else if (command === 2 || command === 3) {
        const count = command === 2 ? 6 : 4;
        current = point(data[n + count - 2], data[n + count - 1]);
        n += count;
      } else if (command === 4) {
        if (current && first) line(current, first);
        current = first;
      } else break;
    }
  }
  // Join border fragments, including the two parallel edges of a filled border.
  const merged: Segment[] = [];
  for (const segment of segments) {
    if (segment.at < 0 || segment.at > 1 || segment.end < 0 || segment.start > 1) continue;
    let value = { ...segment };
    for (let i = merged.length - 1; i >= 0; i--) {
      const other = merged[i];
      if (
        value.horizontal !== other.horizontal ||
        Math.abs(value.at - other.at) > TOLERANCE ||
        value.start > other.end + TOLERANCE ||
        other.start > value.end + TOLERANCE
      )
        continue;
      value = {
        ...value,
        at: (value.at + other.at) / 2,
        start: Math.min(value.start, other.start),
        end: Math.max(value.end, other.end),
      };
      merged.splice(i, 1);
    }
    merged.push(value);
  }
  const touching = (a: Segment, b: Segment) => {
    if (a.horizontal === b.horizontal) return false;
    const h = a.horizontal ? a : b;
    const v = a.horizontal ? b : a;
    return (
      v.at >= h.start - TOLERANCE &&
      v.at <= h.end + TOLERANCE &&
      h.at >= v.start - TOLERANCE &&
      h.at <= v.end + TOLERANCE
    );
  };
  const remaining = new Set(merged);
  const grids: GridGeometry[] = [];
  while (remaining.size) {
    const group = [remaining.values().next().value!];
    remaining.delete(group[0]);
    for (let i = 0; i < group.length; i++)
      for (const segment of remaining)
        if (touching(group[i], segment)) {
          group.push(segment);
          remaining.delete(segment);
        }
    const columns = clustered(group.filter((s) => !s.horizontal).map((s) => s.at));
    const rows = clustered(group.filter((s) => s.horizontal).map((s) => s.at));
    if (columns.length < 3 || rows.length < 2) continue;
    const bbox: RegionBox = [columns[0], rows[0], columns.at(-1)!, rows.at(-1)!];
    if (
      Math.max(bbox[2] - bbox[0], bbox[3] - bbox[1]) < 0.12 ||
      Math.min(bbox[2] - bbox[0], bbox[3] - bbox[1]) < 0.015 ||
      columns.some((x) => x < 0 || x > 1) ||
      rows.some((y) => y < 0 || y > 1)
    )
      continue;
    if (
      rows.length === 2 &&
      rows.some(
        (y) =>
          !group.some(
            (s) =>
              s.horizontal &&
              Math.abs(s.at - y) <= TOLERANCE &&
              s.start <= bbox[0] + TOLERANCE &&
              s.end >= bbox[2] - TOLERANCE,
          ),
      )
    )
      continue;
    // Each boundary must span the grid. Fragmentary chart axes are insufficient evidence.
    if (
      columns.some((x) => {
        const lines = group.filter((s) => !s.horizontal && Math.abs(s.at - x) <= TOLERANCE * 1.5);
        return (
          Math.min(...lines.map((s) => s.start)) > bbox[1] + TOLERANCE * 2 ||
          Math.max(...lines.map((s) => s.end)) < bbox[3] - TOLERANCE * 2
        );
      })
    )
      continue;
    grids.push({ bbox, columns, rows });
  }
  return grids.sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0]);
}

function textPositions(content: any, viewport: any): TextPosition[] {
  return content.items
    .filter((item: any) => typeof item.str === "string")
    .map((item: any) => {
      const [a, b, c, d, e, f] = viewport.transform;
      const x = item.transform[4];
      const y = item.transform[5];
      const width = item.width || 0;
      const height = Math.abs(item.height || 10);
      const corners = [
        [x, y],
        [x + width, y],
        [x, y + height],
        [x + width, y + height],
      ];
      const points = corners.map(([px, py]) => [
        (a * px + c * py + e) / viewport.width,
        (b * px + d * py + f) / viewport.height,
      ]);
      return {
        text: item.str,
        bbox: [
          Math.min(...points.map((p) => p[0])),
          Math.min(...points.map((p) => p[1])),
          Math.max(...points.map((p) => p[0])),
          Math.max(...points.map((p) => p[1])),
        ] as RegionBox,
      };
    });
}

function refineTableRows(
  rows: number[],
  columns: number[],
  bbox: RegionBox,
  texts: TextPosition[],
): number[] {
  const lines = new Map<number, TextPosition[][]>();
  for (const item of texts
    .filter((text) => text.text.trim())
    .sort((a, b) => a.bbox[1] - b.bbox[1])) {
    const [x0, y0, x1, y1] = item.bbox;
    const y = (y0 + y1) / 2;
    const x = (x0 + x1) / 2;
    if (y <= bbox[1] || y >= bbox[3] || x <= bbox[0] || x >= bbox[2]) continue;
    const col = columns.findIndex((value, index) => x >= value && x < columns[index + 1]);
    if (col < 0 || x0 < columns[col] - 0.008 || x1 > columns[col + 1] + 0.008) continue;
    const key =
      [...lines.keys()].find((value) => Math.abs(value - y) < (y1 - y0) * 0.4) ?? y;
    const line = lines.get(key) ?? columns.slice(1).map(() => [] as TextPosition[]);
    line[col].push(item);
    lines.set(key, line);
  }
  const added: number[] = [];
  const ordered = [...lines.entries()].sort(([a], [b]) => a - b);
  for (let i = 1; i < ordered.length; i++) {
    const [y, line] = ordered[i];
    const [previousY, previous] = ordered[i - 1];
    if (
      line.some((cell) => !cell.length) ||
      previous.some((cell) => !cell.length) ||
      rows.some((edge) => edge > previousY && edge < y)
    )
      continue;
    const wrapped = previous.some((cell, col) => {
      const last = [...cell].sort((a, b) => b.bbox[2] - a.bbox[2])[0];
      return (
        /[，、,（(：:]$/.test(last.text.trim()) ||
        columns[col + 1] - last.bbox[2] < 0.009
      );
    });
    if (!wrapped) added.push((previousY + y) / 2);
  }
  return [...rows, ...added].sort((a, b) => a - b);
}

function joinCellText(items: TextPosition[]): string {
  if (!items.length) return "";
  const lines: TextPosition[][] = [];
  for (const item of [...items].sort((a, b) => a.bbox[1] - b.bbox[1] || a.bbox[0] - b.bbox[0])) {
    const center = (item.bbox[1] + item.bbox[3]) / 2;
    const height = item.bbox[3] - item.bbox[1];
    const line = lines.find(
      (candidate) =>
        Math.abs(
          (candidate[0].bbox[1] + candidate[0].bbox[3]) / 2 - center,
        ) <
        Math.max(height, candidate[0].bbox[3] - candidate[0].bbox[1]) * 0.4,
    );
    if (line) line.push(item);
    else lines.push([item]);
  }
  const join = (parts: string[]) => {
    let result = "";
    for (const part of parts) {
      const value = part.trim();
      if (!value) continue;
      if (result && /[A-Za-z0-9]$/.test(result) && /^[A-Za-z0-9]/.test(value)) result += " ";
      result += value;
    }
    return result;
  };
  return lines
    .map((line) => join(line.sort((a, b) => a.bbox[0] - b.bbox[0]).map((item) => item.text)))
    .filter(Boolean)
    .reduce((result, line) => {
      if (!result) return line;
      const separator = /[A-Za-z0-9]$/.test(result) && /^[A-Za-z0-9]/.test(line) ? " " : "";
      return result + separator + line;
    }, "");
}

function gridTableRows(texts: TextPosition[], grid: GridGeometry): string[][] {
  const { bbox, columns, rows } = grid;
  const cells = rows.slice(0, -1).map(() => columns.slice(0, -1).map(() => [] as TextPosition[]));
  for (const item of texts) {
    if (!item.text.trim()) continue;
    const centerX = (item.bbox[0] + item.bbox[2]) / 2;
    const centerY = (item.bbox[1] + item.bbox[3]) / 2;
    if (centerX < bbox[0] || centerX > bbox[2] || centerY < bbox[1] || centerY > bbox[3]) continue;
    const col = columns.findIndex((value, index) => centerX >= value && centerX < columns[index + 1]);
    const row = rows.findIndex((value, index) => centerY >= value && centerY < rows[index + 1]);
    if (col < 0 || col >= columns.length - 1 || row < 0 || row >= rows.length - 1) continue;
    cells[row][col].push(item);
  }
  return cells.map((row) =>
    row.map((items) =>
      joinCellText(items).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim(),
    ),
  );
}

@Injectable()
export class PdfTableGridService {
  async detect(bytes: Uint8Array, signal?: AbortSignal): Promise<Map<number, PdfTableGrid[]>> {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: true,
      verbosity: 0,
    });
    let document: any;
    try {
      document = await task.promise;
    } catch (error) {
      await task.destroy();
      throw error;
    }
    try {
      const result = new Map<number, PdfTableGrid[]>();
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
        signal?.throwIfAborted();
        const page = await document.getPage(pageNumber);
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        const texts = textPositions(content, viewport);
        if (!texts.some((text) => text.text.trim())) continue;
        const list = await page.getOperatorList();
        const grids = detectPdfTableGrids(list, pdfjs.OPS, viewport);
        const tables: PdfTableGrid[] = [];
        for (const grid of grids) {
          const rows = refineTableRows(grid.rows, grid.columns, grid.bbox, texts);
          const tableRows = gridTableRows(texts, { ...grid, rows });
          const nonEmptyRows = tableRows.filter((row) => row.some(Boolean)).length;
          const nonEmptyColumns = Math.max(
            0,
            ...tableRows.map((row) => row.filter(Boolean).length),
          );
          if (nonEmptyRows < 2 || nonEmptyColumns < 2) continue;
          tables.push({ page: pageNumber, ...grid, rows, tableRows });
        }
        if (tables.length) result.set(pageNumber, tables);
      }
      return result;
    } finally {
      await task.destroy();
    }
  }
}
