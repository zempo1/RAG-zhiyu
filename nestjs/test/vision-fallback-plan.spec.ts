import {
  planVisionFallback,
  type VisionFallbackOptions,
} from "../src/modules/documents/parsers/vision-fallback.plan";

const options: VisionFallbackOptions = {
  minPageTextChars: 30,
  minPageInkRatio: 0.005,
  minPictureTextChars: 4,
  minPictureAreaRatio: 0.02,
  repeatedPictureMinPages: 2,
  repeatedTextMinPages: 3,
  repeatedTextMaxChars: 100,
};
const longText =
  "这一页有足够长的正文内容，用于说明页面文字已经足够完整，不会触发整页视觉兜底逻辑。";

const prov = (page: number, box: [number, number, number, number]) => [
  {
    page_no: page,
    bbox: {
      l: box[0],
      t: box[1],
      r: box[2],
      b: box[3],
      coord_origin: "TOPLEFT",
    },
  },
];

function text(
  ref: string,
  page: number,
  value: string,
  label = "paragraph",
  box: [number, number, number, number] = [10, 10, 90, 20],
) {
  return {
    self_ref: ref,
    label,
    text: value,
    prov: prov(page, box),
    content_layer: "body",
  };
}

function picture(
  ref: string,
  page: number,
  box: [number, number, number, number],
  children: string[] = [],
  captions: string[] = [],
) {
  return {
    self_ref: ref,
    label: "picture",
    prov: prov(page, box),
    content_layer: "body",
    captions: captions.map((caption) => ({ $ref: caption })),
    children: children.map((child) => ({ $ref: child })),
  };
}

function table(
  ref: string,
  page: number,
  box: [number, number, number, number],
  cells: string[] = [],
  captions: string[] = [],
) {
  return {
    self_ref: ref,
    label: "table",
    prov: prov(page, box),
    content_layer: "body",
    captions: captions.map((caption) => ({ $ref: caption })),
    data: { table_cells: cells.map((value) => ({ text: value })) },
  };
}

function documentFixture(input: {
  pages: Record<string, { page_no: number; size: { width: number; height: number } }>;
  body: { children: { $ref: string }[] };
  texts?: any[];
  tables?: any[];
  pictures?: any[];
}) {
  return {
    pages: input.pages,
    body: input.body,
    texts: input.texts || [],
    tables: input.tables || [],
    pictures: input.pictures || [],
    groups: [],
  };
}

const pageMap = (numbers: number[]) =>
  Object.fromEntries(
    numbers.map((page) => [
      String(page),
      { page_no: page, size: { width: 100, height: 100 } },
    ]),
  );

const body = (...refs: string[]) => ({ children: refs.map(($ref) => ({ $ref })) });

const pageInfosFor = (document: any) =>
  Object.values(document.pages).map((page: any) => ({
    page: page.page_no,
    width: page.size.width,
    height: page.size.height,
  }));

it("returns no candidates for a text-rich page", () => {
  const document = documentFixture({
    pages: pageMap([1]),
    body: body("#/texts/0"),
    texts: [text("#/texts/0", 1, longText)],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([]);
});

it("creates a page candidate for a low-text page even without a picture", () => {
  const document = documentFixture({
    pages: pageMap([2]),
    body: body("#/texts/0"),
    texts: [text("#/texts/0", 2, "短")],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([
    expect.objectContaining({ kind: "page", page: 2, bbox: [0, 0, 1, 1] }),
  ]);
});

it("suppresses picture candidates on a page already covered by page fallback", () => {
  const document = documentFixture({
    pages: pageMap([3]),
    body: body("#/texts/0", "#/pictures/0"),
    texts: [text("#/texts/0", 3, "短")],
    pictures: [picture("#/pictures/0", 3, [10, 10, 60, 60])],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([
    expect.objectContaining({ kind: "page", page: 3 }),
  ]);
});

it("skips repeated picture geometry and pictures below the minimum area", () => {
  const document = documentFixture({
    pages: pageMap([4, 5, 6]),
    body: body(
      "#/texts/0",
      "#/texts/1",
      "#/texts/2",
      "#/pictures/0",
      "#/pictures/1",
      "#/pictures/2",
    ),
    texts: [
      text("#/texts/0", 4, longText + "第一页"),
      text("#/texts/1", 5, longText + "第二页"),
      text("#/texts/2", 6, longText + "第三页"),
    ],
    pictures: [
      picture("#/pictures/0", 4, [10, 10, 60, 60]),
      picture("#/pictures/1", 5, [10, 10, 60, 60]),
      picture("#/pictures/2", 6, [10, 10, 20, 20]),
    ],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([]);
});

it("counts table cells, captions and picture text in effective page text", () => {
  const document = documentFixture({
    pages: pageMap([7]),
    body: body("#/texts/0", "#/tables/0", "#/pictures/0"),
    texts: [
      text("#/texts/0", 7, "正文"),
      text("#/texts/1", 7, "表1 示例", "caption", [10, 80, 90, 90]),
      text("#/texts/2", 7, "图1 示例", "caption", [10, 70, 90, 80]),
      text("#/texts/3", 7, "图内说明文字", "text", [20, 30, 80, 40]),
    ],
    tables: [
      table("#/tables/0", 7, [10, 50, 90, 70], [
        "单元格内容一",
        "单元格内容二",
        "单元格内容三",
      ], ["#/texts/1"]),
    ],
    pictures: [picture("#/pictures/0", 7, [10, 20, 60, 50], ["#/texts/3"], ["#/texts/2"])],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([]);
});

it("attributes multi-page nodes to every page", () => {
  const document = documentFixture({
    pages: pageMap([1, 2]),
    body: body("#/texts/0"),
    texts: [
      {
        ...text("#/texts/0", 1, longText),
        prov: [...prov(1, [10, 10, 90, 20]), ...prov(2, [10, 10, 90, 20])],
      },
    ],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([]);
});

it("creates a picture candidate when usable picture text is below the threshold", () => {
  const document = documentFixture({
    pages: pageMap([8]),
    body: body("#/texts/0", "#/pictures/0"),
    texts: [text("#/texts/0", 8, longText)],
    pictures: [picture("#/pictures/0", 8, [10, 10, 60, 60])],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([
    expect.objectContaining({ kind: "picture", page: 8, selfRef: "#/pictures/0" }),
  ]);
});

it("creates a picture candidate for fragmented formula text", () => {
  const document = documentFixture({
    pages: pageMap([14]),
    body: body("#/texts/0", "#/pictures/0"),
    texts: [
      text("#/texts/0", 14, longText),
      text("#/texts/1", 14, "光子", "text", [20, 20, 40, 30]),
      text("#/texts/2", 14, "2H2O", "text", [20, 30, 40, 40]),
      text("#/texts/3", 14, "4e +", "text", [20, 40, 40, 50]),
      text("#/texts/4", 14, "O2", "text", [20, 50, 40, 60]),
      text("#/texts/5", 14, "+ 4H+", "text", [20, 60, 40, 70]),
    ],
    pictures: [
      picture(
        "#/pictures/0",
        14,
        [10, 10, 60, 60],
        ["#/texts/1", "#/texts/2", "#/texts/3", "#/texts/4", "#/texts/5"],
      ),
    ],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([
    expect.objectContaining({ kind: "picture", page: 14, selfRef: "#/pictures/0" }),
  ]);
});

it("does not treat a captioned picture as fragmented formula text", () => {
  const document = documentFixture({
    pages: pageMap([15]),
    body: body("#/texts/0", "#/pictures/0"),
    texts: [
      text("#/texts/0", 15, longText),
      text("#/texts/1", 15, "图1 水裂解", "caption", [10, 20, 90, 30]),
      text("#/texts/2", 15, "光子", "text", [20, 20, 40, 30]),
      text("#/texts/3", 15, "2H2O", "text", [20, 30, 40, 40]),
      text("#/texts/4", 15, "4e +", "text", [20, 40, 40, 50]),
    ],
    pictures: [
      picture(
        "#/pictures/0",
        15,
        [10, 10, 60, 60],
        ["#/texts/2", "#/texts/3", "#/texts/4"],
        ["#/texts/1"],
      ),
    ],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([]);
});

it("creates a table candidate even when the table has a caption", () => {
  const document = documentFixture({
    pages: pageMap([9]),
    body: body("#/texts/0", "#/tables/0"),
    texts: [
      text("#/texts/0", 9, longText),
      text("#/texts/1", 9, "表1 示例", "caption", [10, 80, 90, 90]),
    ],
    tables: [table("#/tables/0", 9, [10, 20, 90, 70], [], ["#/texts/1"])],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([
    expect.objectContaining({ kind: "table", page: 9, selfRef: "#/tables/0" }),
  ]);
});

it("creates a formula candidate for an empty formula node", () => {
  const document = documentFixture({
    pages: pageMap([10]),
    body: body("#/texts/0", "#/texts/1"),
    texts: [
      text("#/texts/0", 10, longText),
      text("#/texts/1", 10, "", "formula", [20, 20, 80, 40]),
    ],
  });
  expect(planVisionFallback(document, pageInfosFor(document), options)).toEqual([
    expect.objectContaining({ kind: "formula", page: 10, selfRef: "#/texts/1" }),
  ]);
});

it("filters repeated boilerplate text from effective page text", () => {
  const watermark = "更多内容请关注B站公考李致";
  const document = documentFixture({
    pages: pageMap([11, 12, 13]),
    body: body("#/texts/0", "#/texts/1", "#/texts/2"),
    texts: [
      text("#/texts/0", 11, watermark),
      text("#/texts/1", 12, watermark),
      text("#/texts/2", 13, watermark),
    ],
  });
  expect(
    planVisionFallback(document, pageInfosFor(document), options).map((candidate) => [
      candidate.kind,
      candidate.page,
    ]),
  ).toEqual([
    ["page", 11],
    ["page", 12],
    ["page", 13],
  ]);
});

it("orders page candidates before table/formula/picture candidates", () => {
  const document = documentFixture({
    pages: pageMap([1, 2]),
    body: body(
      "#/texts/0",
      "#/texts/1",
      "#/pictures/0",
      "#/pictures/1",
      "#/tables/0",
      "#/texts/2",
    ),
    texts: [
      text("#/texts/0", 1, "短"),
      text("#/texts/1", 2, longText),
      text("#/texts/2", 2, "", "formula", [20, 20, 80, 40]),
    ],
    pictures: [
      picture("#/pictures/0", 1, [10, 10, 60, 60]),
      picture("#/pictures/1", 2, [20, 20, 70, 70]),
    ],
    tables: [table("#/tables/0", 2, [10, 50, 90, 70], [])],
  });
  const candidates = planVisionFallback(document, pageInfosFor(document), options);
  expect(candidates.map((candidate) => candidate.kind)).toEqual([
    "page",
    "table",
    "formula",
    "picture",
  ]);
});
