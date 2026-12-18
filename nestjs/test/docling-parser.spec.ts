import { jest } from "@jest/globals";
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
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

function crossPageListDocument(
  options: {
    previousText?: string;
    continuationText?: string;
    includeFurniture?: boolean;
    includeNextList?: boolean;
    nextHeading?: string;
  } = {},
) {
  const width = 595.32;
  const height = 841.92;
  const previousText =
    options.previousText ??
    "5） 颅神经损伤症状：三叉神经-面部麻木；滑车神经-复视；舌下神经-舌肌萎缩、伸舌";
  const continuationText =
    options.continuationText ?? "偏斜；动眼神经-眼睑下垂、眼球运动受限";
  const listTexts = [
    "1） 涕血",
    "2） 鼻塞",
    "3） 耳鸣、耳聋、听力减退",
    "4） 头痛",
    previousText,
  ];
  const texts: any[] = [
    {
      self_ref: "#/texts/527",
      label: "section_header",
      level: 1,
      text: "75、鼻咽癌临床常见表现（好发于咽隐窝）",
      content_layer: "body",
      prov: prov(15, bbox(90.024, 700, 300, 690)),
    },
    ...listTexts.map((text, index) => ({
      self_ref: `#/texts/${528 + index}`,
      label: "list_item",
      text,
      content_layer: "body",
      prov: prov(
        15,
        index === 4
          ? bbox(90.024, 88.992, 505.516, 78.83)
          : bbox(90.024, 700 - index * 20, 300, 690 - index * 20),
      ),
    })),
  ];
  const bodyChildren: any[] = [
    { $ref: "#/texts/527" },
    { $ref: "#/groups/118" },
  ];
  if (options.includeFurniture) {
    texts.push(
      {
        self_ref: "#/texts/533",
        label: "page_header",
        text: "16",
        content_layer: "furniture",
        prov: prov(16, bbox(90.264, 796.917, 99.324, 789.168)),
      },
      {
        self_ref: "#/texts/534",
        label: "page_header",
        text: "Copy right-阿呆",
        content_layer: "furniture",
        prov: prov(16, bbox(264.77, 797.931, 330.67, 788.688)),
      },
    );
    bodyChildren.push({ $ref: "#/texts/533" }, { $ref: "#/texts/534" });
  }
  if (options.nextHeading) {
    texts.push({
      self_ref: "#/texts/538",
      label: "section_header",
      level: 1,
      text: options.nextHeading,
      content_layer: "body",
      prov: prov(16, bbox(90.024, 780, 300, 770)),
    });
    bodyChildren.push({ $ref: "#/texts/538" });
  }
  texts.push({
    self_ref: "#/texts/535",
    label: "text",
    text: continuationText,
    content_layer: "body",
    prov: prov(16, bbox(108.02, 767.328, 307.749, 757.166)),
  });
  bodyChildren.push({ $ref: "#/texts/535" });
  const groups: any[] = [
    {
      self_ref: "#/groups/118",
      label: "list",
      name: "list",
      content_layer: "body",
      children: listTexts.map((_, index) => ({ $ref: `#/texts/${528 + index}` })),
    },
  ];
  if (options.includeNextList !== false) {
    texts.push(
      {
        self_ref: "#/texts/536",
        label: "list_item",
        text: "6） 颈部淋巴结肿大",
        content_layer: "body",
        prov: prov(16, bbox(90.024, 751.708, 181.708, 741.546)),
      },
      {
        self_ref: "#/texts/537",
        label: "list_item",
        text: "7） 远处转移常见于骨、肝、肺",
        content_layer: "body",
        prov: prov(16, bbox(90.024, 736.108, 234.148, 725.946)),
      },
    );
    groups.push({
      self_ref: "#/groups/119",
      label: "list",
      name: "list",
      content_layer: "body",
      children: [{ $ref: "#/texts/536" }, { $ref: "#/texts/537" }],
    });
    bodyChildren.push({ $ref: "#/groups/119" });
  }
  return {
    pages: {
      "15": { page_no: 15, size: { width, height } },
      "16": { page_no: 16, size: { width, height } },
    },
    body: { children: bodyChildren },
    texts,
    tables: [],
    pictures: [],
    groups,
  };
}

const crossPagePages = [
  { page: 15, width: 595.32, height: 841.92 },
  { page: 16, width: 595.32, height: 841.92 },
];

it("merges a cross-page list continuation and drops furniture headers", () => {
  const parsed = mapDoclingDocument(
    crossPageListDocument({ includeFurniture: true }),
    crossPagePages,
  );
  const list = parsed.blocks.find(
    (block) => block.location.sourceUnitId === "docling:#/texts/528",
  );
  expect(list?.text).toBe(
    "1） 涕血\n2） 鼻塞\n3） 耳鸣、耳聋、听力减退\n4） 头痛\n" +
      "5） 颅神经损伤症状：三叉神经-面部麻木；滑车神经-复视；舌下神经-舌肌萎缩、伸舌" +
      "偏斜；动眼神经-眼睑下垂、眼球运动受限",
  );
  expect(
    [...new Set(list?.location.locations?.map((location) => location.page))],
  ).toEqual([15, 16]);
  expect(list?.location.locations?.at(-1)?.page).toBe(16);
  expect(list?.location.page).toBe(15);
  expect(
    parsed.blocks.some(
      (block) => block.location.sourceUnitId === "docling:#/texts/535",
    ),
  ).toBe(false);
  expect(
    parsed.blocks.some(
      (block) => block.text === "16" || block.text === "Copy right-阿呆",
    ),
  ).toBe(false);
  const next = parsed.blocks.find(
    (block) => block.location.sourceUnitId === "docling:#/texts/536",
  );
  expect(next?.text).toBe("6） 颈部淋巴结肿大\n7） 远处转移常见于骨、肝、肺");
  expect(parsed.text).not.toContain("Copy right-阿呆");
});

it("does not merge a cross-page text that starts a new numbered item", () => {
  const parsed = mapDoclingDocument(
    crossPageListDocument({
      continuationText: "6） 颈部淋巴结肿大",
      includeNextList: false,
    }),
    crossPagePages,
  );
  const previous = parsed.blocks.find(
    (block) => block.location.sourceUnitId === "docling:#/texts/528",
  );
  const continuation = parsed.blocks.find(
    (block) => block.location.sourceUnitId === "docling:#/texts/535",
  );
  expect(previous?.text.endsWith("伸舌")).toBe(true);
  expect(previous?.text).not.toContain("6） 颈部淋巴结肿大");
  expect(continuation?.text).toBe("6） 颈部淋巴结肿大");
});

it("does not merge a cross-page continuation after terminal punctuation", () => {
  const parsed = mapDoclingDocument(
    crossPageListDocument({
      previousText:
        "5） 颅神经损伤症状：三叉神经-面部麻木；滑车神经-复视；舌下神经-舌肌萎缩、伸舌。",
      includeNextList: false,
    }),
    crossPagePages,
  );
  const previous = parsed.blocks.find(
    (block) => block.location.sourceUnitId === "docling:#/texts/528",
  );
  const continuation = parsed.blocks.find(
    (block) => block.location.sourceUnitId === "docling:#/texts/535",
  );
  expect(previous?.text.endsWith("伸舌。")).toBe(true);
  expect(previous?.text).not.toContain("偏斜");
  expect(continuation?.text).toBe("偏斜；动眼神经-眼睑下垂、眼球运动受限");
});

it("does not merge a cross-page continuation under a different heading", () => {
  const parsed = mapDoclingDocument(
    crossPageListDocument({
      nextHeading: "76、鼻咽癌诊断标准",
      includeNextList: false,
    }),
    crossPagePages,
  );
  const previous = parsed.blocks.find(
    (block) => block.location.sourceUnitId === "docling:#/texts/528",
  );
  const continuation = parsed.blocks.find(
    (block) => block.location.sourceUnitId === "docling:#/texts/535",
  );
  expect(previous?.text.endsWith("伸舌")).toBe(true);
  expect(previous?.text).not.toContain("偏斜");
  expect(continuation?.text).toBe("偏斜；动眼神经-眼睑下垂、眼球运动受限");
  expect(continuation?.location.heading).toBe("76、鼻咽癌诊断标准");
});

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

it("keeps a lead-in paragraph and its list items in one SourceUnit", () => {
  const parsed = mapDoclingDocument(
    {
      pages: { "1": { page_no: 1, size: { width: 100, height: 200 } } },
      body: {
        children: [{ $ref: "#/texts/0" }, { $ref: "#/texts/1" }, { $ref: "#/texts/2" }],
      },
      texts: [
        {
          self_ref: "#/texts/0",
          label: "paragraph",
          text: "第二十二条违反治安管理有下列情形之一的，从重处罚：",
          prov: prov(1, bbox(10, 180, 90, 170)),
        },
        {
          self_ref: "#/texts/1",
          label: "list_item",
          text: "（一）有较严重后果的；",
          prov: prov(1, bbox(10, 160, 90, 150)),
        },
        {
          self_ref: "#/texts/2",
          label: "list_item",
          text: "（二）教唆、胁迫、诱骗他人违反治安管理的；",
          prov: prov(1, bbox(10, 140, 90, 130)),
        },
      ],
      tables: [],
      pictures: [],
      groups: [],
    },
    [{ page: 1, width: 100, height: 200 }],
  );
  expect(parsed.blocks).toHaveLength(1);
  expect(parsed.blocks[0].location.sourceUnitType).toBe("paragraph");
  expect(parsed.blocks[0].text).toBe(
    "第二十二条违反治安管理有下列情形之一的，从重处罚：\n（一）有较严重后果的；\n（二）教唆、胁迫、诱骗他人违反治安管理的；",
  );
  expect(parsed.blocks[0].location.locations).toHaveLength(3);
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

it("forwards Docling page progress while parsing is still in flight", async () => {
  const directory = mkdtempSync(join(tmpdir(), "docling-parser-"));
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
      parse: jest.fn(async (...args: any[]) => {
        const onProgress = args[4];
        await onProgress?.({ stage: "waiting", completedPages: 0, totalPages: null });
        await onProgress?.({ stage: "initializing", completedPages: 0, totalPages: null });
        await onProgress?.({ stage: "parsing", completedPages: 1, totalPages: 2 });
        parseCalled();
        await parseGate;
        await onProgress?.({ stage: "finishing", completedPages: 2, totalPages: 2 });
        return rangeResult(1, 2);
      }),
    };
    const parser = new DoclingParser(
      new ConfigService({ DOCLING_CACHE_DIR: directory }),
      client as any,
    );
    const snapshots: any[] = [];
    const progress = jest.fn().mockResolvedValue(undefined);
    const context = {
      userId: 1,
      documentId: 2,
      versionId: 3,
      progress: jest.fn(async (value) => {
        snapshots.push(value);
      }),
    };
    const running = parser.parseStructured(
      Buffer.from("%PDF-1.4"),
      "sample.pdf",
      progress,
      context as any,
    );
    await parseStarted;
    expect(snapshots).toContainEqual(
      expect.objectContaining({
        pages: 1,
        totalPages: 2,
        doclingPhase: "parsing",
      }),
    );
    expect(progress).toHaveBeenCalledWith(1, 2);
    releaseParse();
    await running;
    expect(snapshots.at(-1)).toMatchObject({
      pages: 2,
      totalPages: 2,
      doclingPhase: "finishing",
    });
    expect(progress).toHaveBeenLastCalledWith(2, 2);
  } finally {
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

it("splits a large scanned document into bounded page batches", async () => {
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
      return rangeResult(options.pageStart ?? 1, options.pageEnd ?? 9);
    }),
  };
  const nativeText = {
    pageTextLengths: jest.fn().mockResolvedValue({
      numPages: 9,
      chars: new Map(Array.from({ length: 9 }, (_, index) => [index + 1, 0])),
    }),
  };
  try {
    const parser = new DoclingParser(
      new ConfigService({ DOCLING_CACHE_DIR: directory }),
      client as any,
      undefined,
      nativeText as any,
    );
    const parsed = await parser.parseStructured(Buffer.from("%PDF-1.4"), "scan.pdf");
    expect(calls).toHaveLength(3);
    expect(calls.map((call) => [call.ocrMode, call.pageStart, call.pageEnd])).toEqual([
      ["full_page", 1, 4],
      ["full_page", 5, 8],
      ["full_page", 9, 9],
    ]);
    expect(parsed.blocks.map((block) => block.location.page)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(parsed.text).toBe(
      Array.from({ length: 9 }, (_, index) => `page ${index + 1}`).join("\n\n"),
    );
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

it("counts requested pages when an uncached range returns fewer retained pages", async () => {
  const directory = mkdtempSync(join(tmpdir(), "docling-parser-"));
  const snapshots: any[] = [];
  const client = {
    health: jest.fn().mockResolvedValue({
      ready: true,
      manifest: "manifest",
      parserVersion: "docling-standard-v1",
    }),
    parse: jest.fn(async (_bytes: Buffer, _filename: string, options: any, _signal: any, onProgress: any) => {
      if (options.pageStart === 1) {
        await onProgress?.({ stage: "parsing", completedPages: 2, totalPages: 2 });
        return rangeResult(1, 1);
      }
      await onProgress?.({ stage: "parsing", completedPages: 1, totalPages: 1 });
      return rangeResult(3, 3);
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
    const context = {
      userId: 1,
      documentId: 2,
      versionId: 3,
      progress: jest.fn(async (value) => {
        snapshots.push(value);
      }),
    };
    const parsed = await parser.parseStructured(
      Buffer.from("%PDF-1.4"),
      "sample.pdf",
      undefined,
      context as any,
    );
    expect(parsed.blocks.map((block) => block.location.page)).toEqual([1, 3]);
    expect(snapshots.at(-1)).toMatchObject({ pages: 3, totalPages: 3 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("counts planned pages when a cached full-document result is partial", async () => {
  const directory = mkdtempSync(join(tmpdir(), "docling-parser-"));
  const bytes = Buffer.from("%PDF-1.4");
  const manifest = "manifest";
  const parserVersion = "docling-standard-v1";
  const options = {
    ocr: true,
    ocrLang: "ch",
    tableStructure: true,
    formulaEnrichment: false,
    pictureDescription: false,
    ocrMode: "default",
  };
  const key = createHash("sha256")
    .update(bytes)
    .update(JSON.stringify({ options, manifest, parserVersion }))
    .digest("hex");
  writeFileSync(join(directory, `${key}.json`), JSON.stringify(rangeResult(1, 3)));
  const client = {
    health: jest.fn().mockResolvedValue({ ready: true, manifest, parserVersion }),
    parse: jest.fn(),
  };
  const nativeText = {
    pageTextLengths: jest.fn().mockResolvedValue({
      numPages: 4,
      chars: new Map([1, 2, 3, 4].map((page) => [page, 100])),
    }),
  };
  try {
    const parser = new DoclingParser(
      new ConfigService({ DOCLING_CACHE_DIR: directory }),
      client as any,
      undefined,
      nativeText as any,
    );
    const snapshots: any[] = [];
    const parsed = await parser.parseStructured(bytes, "sample.pdf", undefined, {
      userId: 1,
      documentId: 2,
      versionId: 3,
      progress: jest.fn(async (value) => {
        snapshots.push(value);
      }),
    } as any);
    expect(client.parse).not.toHaveBeenCalled();
    expect(parsed.blocks).toHaveLength(3);
    expect(snapshots.at(-1)).toMatchObject({ pages: 4, totalPages: 4 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
