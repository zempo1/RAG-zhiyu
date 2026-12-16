import { jest } from "@jest/globals";
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DoclingParser,
  mapDoclingDocument,
} from "../src/modules/documents/parsers/docling.parser";

const bbox = (l: number, t: number, r: number, b: number) => ({
  l,
  t,
  r,
  b,
  coord_origin: "BOTTOMLEFT",
});
const prov = (page: number, box: any) => [{ page_no: page, bbox: box }];

function sampleDocument() {
  return {
    pages: { "1": { page_no: 1, size: { width: 100, height: 200 } } },
    body: {
      children: [
        { $ref: "#/texts/0" },
        { $ref: "#/texts/1" },
        { $ref: "#/texts/2" },
        { $ref: "#/texts/3" },
        { $ref: "#/texts/4" },
        { $ref: "#/tables/0" },
        { $ref: "#/pictures/0" },
      ],
    },
    texts: [
      {
        self_ref: "#/texts/0",
        label: "section_header",
        level: 1,
        text: "标题",
        prov: prov(1, bbox(10, 180, 60, 170)),
      },
      {
        self_ref: "#/texts/1",
        label: "paragraph",
        text: "第一段第一句。第一段第二句。",
        prov: prov(1, bbox(10, 150, 90, 130)),
      },
      {
        self_ref: "#/texts/2",
        label: "list_item",
        text: "列表一",
        prov: prov(1, bbox(10, 120, 50, 110)),
      },
      {
        self_ref: "#/texts/3",
        label: "list_item",
        text: "列表二",
        prov: prov(1, bbox(10, 100, 50, 90)),
      },
      {
        self_ref: "#/texts/4",
        label: "formula",
        text: "x^2",
        prov: prov(1, bbox(20, 80, 60, 70)),
      },
      {
        self_ref: "#/texts/5",
        label: "caption",
        text: "表1 示例",
        prov: prov(1, bbox(10, 60, 60, 55)),
      },
    ],
    tables: [
      {
        self_ref: "#/tables/0",
        captions: [{ $ref: "#/texts/5" }],
        prov: prov(1, bbox(10, 60, 90, 30)),
        data: {
          num_rows: 2,
          num_cols: 2,
          table_cells: [
            { start_row_offset_idx: 0, start_col_offset_idx: 0, text: "键" },
            { start_row_offset_idx: 0, start_col_offset_idx: 1, text: "值" },
            { start_row_offset_idx: 1, start_col_offset_idx: 0, text: "A" },
            { start_row_offset_idx: 1, start_col_offset_idx: 1, text: "7" },
          ],
        },
      },
    ],
    pictures: [
      {
        self_ref: "#/pictures/0",
        captions: [],
        prov: prov(1, bbox(10, 25, 80, 5)),
      },
    ],
  };
}

function pictureDocument() {
  return {
    pages: { "1": { page_no: 1, size: { width: 100, height: 200 } } },
    body: {
      children: [
        { $ref: "#/texts/0" },
        { $ref: "#/pictures/0" },
        { $ref: "#/texts/1" },
      ],
    },
    texts: [
      {
        self_ref: "#/texts/0",
        label: "list_item",
        text: "水裂解补充叶绿素失去的电子",
        prov: prov(1, bbox(10, 190, 80, 180)),
      },
      {
        self_ref: "#/texts/1",
        label: "text",
        text: "重复水印",
        prov: prov(1, bbox(10, 150, 80, 140)),
      },
      {
        self_ref: "#/texts/2",
        label: "text",
        text: "光子",
        prov: prov(1, bbox(20, 170, 30, 160)),
      },
      {
        self_ref: "#/texts/3",
        label: "text",
        text: "2H2O",
        prov: prov(1, bbox(35, 170, 55, 160)),
      },
      {
        self_ref: "#/texts/4",
        label: "text",
        text: "重复水印",
        prov: prov(1, bbox(20, 160, 30, 150)),
      },
    ],
    pictures: [
      {
        self_ref: "#/pictures/0",
        captions: [],
        prov: prov(1, bbox(10, 175, 90, 155)),
        children: [
          { $ref: "#/texts/2" },
          { $ref: "#/texts/3" },
          { $ref: "#/texts/4" },
        ],
      },
    ],
    tables: [],
  };
}

it("maps Docling paragraphs, lists, formulas, tables and pictures to SourceUnits", () => {
  const parsed = mapDoclingDocument(sampleDocument(), [
    { page: 1, width: 100, height: 200 },
  ]);
  expect(parsed.blocks.map((block) => block.location.sourceUnitType)).toEqual([
    "heading",
    "paragraph",
    "list",
    "formula",
    "table",
    "figure",
  ]);
  const paragraph = parsed.blocks[1];
  expect(paragraph.text).toBe("第一段第一句。第一段第二句。");
  expect(paragraph.location.sourceUnitId).toBe("docling:#/texts/1");
  expect(paragraph.location.anchors?.[0].rects[0]).toEqual([0.1, 0.25, 0.9, 0.35]);
  const list = parsed.blocks[2];
  expect(list.text).toBe("列表一\n列表二");
  expect(list.location.locations).toHaveLength(2);
  const table = parsed.blocks[4];
  expect(table.location.sourceUnitType).toBe("table");
  expect(table.text).toContain("表1 示例");
  expect(table.text).toContain("| 键 | 值 |");
  expect(table.text).toContain("| A | 7 |");
  expect(parsed.blocks[5].text).toBe("[图片]");
  expect(parsed.text.slice(paragraph.location.start, paragraph.location.end)).toBe(paragraph.text);
});

it("keeps picture child text and nearby body text as figure retrieval context", () => {
  const parsed = mapDoclingDocument(pictureDocument(), [{ page: 1, width: 100, height: 200 }]);
  const figure = parsed.blocks.find((block) => block.location.sourceUnitType === "figure");
  expect(figure?.text).toBe("光子\n2H2O");
  expect(figure?.contextText).toBe("水裂解补充叶绿素失去的电子");
});

it("logs Docling parse start and reports page progress after the document returns", async () => {
  const directory = mkdtempSync(join(tmpdir(), "docling-parser-"));
  const logs = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
  let releaseParse!: () => void;
  let parseCalled!: () => void;
  const parseGate = new Promise<void>((resolve) => (releaseParse = resolve));
  const parseStarted = new Promise<void>((resolve) => (parseCalled = resolve));
  try {
    const client = {
      health: jest.fn().mockResolvedValue({
        ready: true,
        manifest: "manifest",
        parserVersion: "docling-standard-v1",
      }),
      parse: jest.fn().mockImplementation(async () => {
        parseCalled();
        await parseGate;
        return {
          manifest: "manifest",
          parserVersion: "docling-standard-v1",
          pages: [{ page: 1, width: 100, height: 200 }],
          document: sampleDocument(),
        };
      }),
    };
    const parser = new DoclingParser(
      new ConfigService({ DOCLING_CACHE_DIR: directory }),
      client as any,
    );
    const progress = jest.fn().mockResolvedValue(undefined);
    const context = {
      userId: 1,
      documentId: 2,
      versionId: 3,
      progress: jest.fn().mockResolvedValue(undefined),
    };
    const running = parser.parseStructured(
      Buffer.from("%PDF-1.4"),
      "sample.pdf",
      progress,
      context as any,
    );
    await parseStarted;
    const eventNames = () =>
      logs.mock.calls.map(([message]) => {
        try {
          return JSON.parse(String(message)).event;
        } catch {
          return null;
        }
      });
    expect(eventNames()).toContain("docling-parse-start");
    expect(progress).not.toHaveBeenCalled();
    releaseParse();
    await running;
    expect(progress).toHaveBeenCalledWith(1, 1);
    expect(context.progress).toHaveBeenCalledWith({
      pages: 1,
      totalPages: 1,
      regions: 0,
      totalRegions: 0,
    });
    expect(eventNames()).toContain("docling-parse");
  } finally {
    logs.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("passes Docling bytes and context to vision fallback and maps enrichment", async () => {
  const directory = mkdtempSync(join(tmpdir(), "docling-parser-"));
  const bytes = Buffer.from("%PDF-1.4");
  const client = {
    health: jest.fn().mockResolvedValue({
      ready: true,
      manifest: "manifest",
      parserVersion: "docling-standard-v1",
    }),
    parse: jest.fn().mockResolvedValue({
      manifest: "manifest",
      parserVersion: "docling-standard-v1",
      pages: [{ page: 1, width: 100, height: 200 }],
      document: sampleDocument(),
    }),
  };
  const enrich = jest.fn().mockResolvedValue([
    {
      page: 1,
      bbox: [0.1, 0.25, 0.8, 0.95],
      kind: "picture",
      targetRef: "#/pictures/0",
      text: "视觉描述",
    },
  ]);
  try {
    const parser = new DoclingParser(
      new ConfigService({ DOCLING_CACHE_DIR: directory }),
      client as any,
      { enrich } as any,
    );
    const context = { userId: 1, documentId: 2, versionId: 3 };
    const parsed = await parser.parseStructured(
      bytes,
      "sample.pdf",
      undefined,
      context as any,
    );
    expect(enrich).toHaveBeenCalledTimes(1);
    const [result, input] = enrich.mock.calls[0] as any[];
    expect(result).toMatchObject({ manifest: "manifest" });
    expect(input.filename).toBe("sample.pdf");
    expect(input.context).toBe(context);
    expect(Buffer.from(input.bytes).equals(bytes)).toBe(true);
    const figure = parsed.blocks.find((block) => block.location.sourceUnitType === "figure");
    expect(figure?.text).toBe("视觉描述");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("still parses when no vision fallback service is injected", async () => {
  const directory = mkdtempSync(join(tmpdir(), "docling-parser-"));
  const client = {
    health: jest.fn().mockResolvedValue({
      ready: true,
      manifest: "manifest",
      parserVersion: "docling-standard-v1",
    }),
    parse: jest.fn().mockResolvedValue({
      manifest: "manifest",
      parserVersion: "docling-standard-v1",
      pages: [{ page: 1, width: 100, height: 200 }],
      document: sampleDocument(),
    }),
  };
  try {
    const parser = new DoclingParser(
      new ConfigService({ DOCLING_CACHE_DIR: directory }),
      client as any,
    );
    const parsed = await parser.parseStructured(Buffer.from("%PDF-1.4"), "sample.pdf");
    expect(parsed.blocks.find((block) => block.location.sourceUnitType === "figure")?.text).toBe(
      "[图片]",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function rangeResult(start: number, end: number) {
  const pages = Array.from({ length: end - start + 1 }, (_, index) => {
    const page = start + index;
    return { page, width: 100, height: 100 };
  });
  const texts = pages.map(({ page }) => ({
    self_ref: `#/texts/${page}`,
    label: "paragraph",
    text: `page ${page}`,
    prov: [
      {
        page_no: page,
        bbox: { l: 10, t: 10, r: 90, b: 20, coord_origin: "TOPLEFT" },
      },
    ],
    content_layer: "body",
  }));
  return {
    manifest: "manifest",
    parserVersion: "docling-standard-v1",
    pages,
    document: {
      pages: Object.fromEntries(
        pages.map(({ page }) => [String(page), { page_no: page, size: { width: 100, height: 100 } }]),
      ),
      body: { children: pages.map(({ page }) => ({ $ref: `#/texts/${page}` })) },
      texts,
      tables: [],
      pictures: [],
      groups: [],
    },
  };
}

it("selects OCR mode per native-text page and merges range results", async () => {
  const directory = mkdtempSync(join(tmpdir(), "docling-parser-"));
  const calls: any[] = [];
  const client = {
    health: jest.fn().mockResolvedValue({
      ready: true,
      manifest: "manifest",
      parserVersion: "docling-standard-v1",
    }),
    parse: jest.fn(async (_bytes: Buffer, _filename: string, options: any) => {
      calls.push(options);
      return rangeResult(options.pageStart ?? 1, options.pageEnd ?? 3);
    }),
  };
  const nativeText = {
    pageTextLengths: jest.fn().mockResolvedValue({
      numPages: 3,
      chars: new Map([
        [1, 100],
        [2, 100],
        [3, 0],
      ]),
    }),
  };
  try {
    const parser = new DoclingParser(
      new ConfigService({ DOCLING_CACHE_DIR: directory }),
      client as any,
      undefined,
      nativeText as any,
    );
    const parsed = await parser.parseStructured(Buffer.from("%PDF-1.4"), "sample.pdf");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(
      expect.objectContaining({ ocrMode: "default", pageStart: 1, pageEnd: 2 }),
    );
    expect(calls[1]).toEqual(
      expect.objectContaining({ ocrMode: "full_page", pageStart: 3, pageEnd: 3 }),
    );
    expect(parsed.blocks.map((block) => block.location.page)).toEqual([1, 2, 3]);
    expect(parsed.text).toBe("page 1\n\npage 2\n\npage 3");
    expect(new Set(parsed.blocks.map((block) => block.location.sourceUnitId)).size).toBe(3);
    for (const block of parsed.blocks)
      expect(parsed.text.slice(block.location.start, block.location.end)).toBe(block.text);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("uses one default-mode parse without page range when all pages have native text", async () => {
  const directory = mkdtempSync(join(tmpdir(), "docling-parser-"));
  const calls: any[] = [];
  const client = {
    health: jest.fn().mockResolvedValue({
      ready: true,
      manifest: "manifest",
      parserVersion: "docling-standard-v1",
    }),
    parse: jest.fn(async (_bytes: Buffer, _filename: string, options: any) => {
      calls.push(options);
      return rangeResult(1, 2);
    }),
  };
  const nativeText = {
    pageTextLengths: jest.fn().mockResolvedValue({
      numPages: 2,
      chars: new Map([
        [1, 100],
        [2, 100],
      ]),
    }),
  };
  try {
    const parser = new DoclingParser(
      new ConfigService({ DOCLING_CACHE_DIR: directory }),
      client as any,
      undefined,
      nativeText as any,
    );
    const parsed = await parser.parseStructured(Buffer.from("%PDF-1.4"), "sample.pdf");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(expect.objectContaining({ ocrMode: "default" }));
    expect(calls[0].pageStart).toBeUndefined();
    expect(calls[0].pageEnd).toBeUndefined();
    expect(parsed.blocks.map((block) => block.location.page)).toEqual([1, 2]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
