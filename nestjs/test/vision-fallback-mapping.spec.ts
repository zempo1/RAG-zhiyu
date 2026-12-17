import { mapDoclingDocument } from "../src/modules/documents/parsers/docling.parser";
import type { VisionEnrichment } from "../src/modules/documents/parsers/vision-fallback.types";

const page = (number: number) => ({
  page_no: number,
  size: { width: 100, height: 100 },
});

const prov = (number: number, box: [number, number, number, number]) => [
  {
    page_no: number,
    bbox: { l: box[0], t: box[1], r: box[2], b: box[3], coord_origin: "TOPLEFT" },
  },
];

function text(
  ref: string,
  number: number,
  value: string,
  label = "paragraph",
  box: [number, number, number, number] = [10, 10, 90, 20],
) {
  return { self_ref: ref, label, text: value, prov: prov(number, box), content_layer: "body" };
}

function picture(
  ref: string,
  number: number,
  children: string[] = [],
  captions: string[] = [],
) {
  return {
    self_ref: ref,
    label: "picture",
    prov: prov(number, [10, 30, 60, 70]),
    content_layer: "body",
    children: children.map(($ref) => ({ $ref })),
    captions: captions.map(($ref) => ({ $ref })),
  };
}

function table(
  ref: string,
  number: number,
  cells: string[] = [],
  captions: string[] = [],
) {
  return {
    self_ref: ref,
    label: "table",
    prov: prov(number, [10, 40, 90, 70]),
    content_layer: "body",
    captions: captions.map(($ref) => ({ $ref })),
    data: { table_cells: cells.map((value) => ({ text: value })) },
  };
}

function doc(input: {
  pages: Record<string, any>;
  body: string[];
  texts?: any[];
  tables?: any[];
  pictures?: any[];
}) {
  return {
    pages: input.pages,
    body: { children: input.body.map(($ref) => ({ $ref })) },
    texts: input.texts || [],
    tables: input.tables || [],
    pictures: input.pictures || [],
    groups: [],
  };
}

const pagesFor = (document: any) =>
  Object.values(document.pages).map((value: any) => ({
    page: value.page_no,
    width: value.size.width,
    height: value.size.height,
  }));

const enrichment = (
  pageNumber: number,
  kind: VisionEnrichment["kind"],
  value: string,
  targetRef?: string,
): VisionEnrichment => ({
  page: pageNumber,
  bbox: kind === "page" ? [0, 0, 1, 1] : [0.1, 0.3, 0.6, 0.7],
  kind,
  targetRef,
  text: value,
});

it("appends picture enrichment to a caption", () => {
  const document = doc({
    pages: { "1": page(1) },
    body: ["#/texts/0", "#/pictures/0"],
    texts: [text("#/texts/0", 1, "图1 示例", "caption", [10, 20, 60, 30])],
    pictures: [picture("#/pictures/0", 1, [], ["#/texts/0"])],
  });
  const parsed = mapDoclingDocument(
    document,
    pagesFor(document),
    [enrichment(1, "picture", "光子与水的反应", "#/pictures/0")],
  );
  const figure = parsed.blocks.find((block) => block.location.sourceUnitType === "figure");
  expect(figure?.text).toBe("图1 示例\n光子与水的反应");
  expect(figure?.location.page).toBe(1);
  expect(figure?.location.sourceUnitId).toBe("docling:#/pictures/0");
});

it("replaces short picture text with vision text when there is no caption", () => {
  const document = doc({
    pages: { "1": page(1) },
    body: ["#/pictures/0"],
    texts: [text("#/texts/0", 1, "x", "text", [20, 40, 30, 50])],
    pictures: [picture("#/pictures/0", 1, ["#/texts/0"])],
  });
  const parsed = mapDoclingDocument(
    document,
    pagesFor(document),
    [enrichment(1, "picture", "2H2O -> 4e + O2", "#/pictures/0")],
  );
  expect(parsed.blocks[0].text).toBe("2H2O -> 4e + O2");
});

it("drops non-heading units on a page enrichment and adds one page ocr unit", () => {
  const document = doc({
    pages: { "1": page(1) },
    body: ["#/texts/0", "#/texts/1", "#/pictures/0"],
    texts: [
      text("#/texts/0", 1, "标题", "section_header", [10, 10, 90, 20]),
      text("#/texts/1", 1, "正文内容", "paragraph", [10, 30, 90, 40]),
    ],
    pictures: [picture("#/pictures/0", 1)],
  });
  const parsed = mapDoclingDocument(
    document,
    pagesFor(document),
    [enrichment(1, "page", "整页视觉转写")],
  );
  expect(parsed.blocks.map((block) => block.location.sourceUnitType)).toEqual([
    "heading",
    "paragraph",
  ]);
  expect(parsed.blocks[1]).toMatchObject({
    text: "整页视觉转写",
    location: {
      page: 1,
      sourceUnitId: "vision:page:1",
      sourceUnitType: "paragraph",
      contentType: "ocr",
      headingPath: ["标题"],
      locations: [{ page: 1, bbox: [0, 0, 1, 1] }],
    },
  });
  for (const block of parsed.blocks)
    expect(parsed.text.slice(block.location.start, block.location.end)).toBe(block.text);
});

it("drops a multi-page unit that contains a page-enrichment page", () => {
  const document = doc({
    pages: { "1": page(1), "2": page(2) },
    body: ["#/texts/0"],
    texts: [
      {
        ...text("#/texts/0", 1, "跨页段落", "paragraph"),
        prov: [...prov(1, [10, 10, 90, 20]), ...prov(2, [10, 10, 90, 20])],
      },
    ],
  });
  const parsed = mapDoclingDocument(
    document,
    pagesFor(document),
    [enrichment(2, "page", "第二页视觉转写")],
  );
  expect(parsed.blocks.map((block) => block.text)).toEqual(["第二页视觉转写"]);
});

it("does not leak context from a removed cross-page unit", () => {
  const document = doc({
    pages: { "1": page(1), "2": page(2) },
    body: ["#/texts/0", "#/pictures/0"],
    texts: [
      {
        ...text("#/texts/0", 1, "跨页正文", "paragraph", [10, 20, 90, 28]),
        prov: [
          ...prov(1, [10, 20, 90, 28]),
          ...prov(2, [10, 20, 90, 28]),
        ],
      },
    ],
    pictures: [picture("#/pictures/0", 2)],
  });
  const parsed = mapDoclingDocument(
    document,
    pagesFor(document),
    [enrichment(1, "page", "第一页视觉转写")],
  );
  const figure = parsed.blocks.find((block) => block.location.sourceUnitType === "figure");
  expect(figure?.contextText).toBeUndefined();
});

it("keeps a table caption and merges vision markdown into an empty table", () => {
  const document = doc({
    pages: { "1": page(1) },
    body: ["#/tables/0"],
    texts: [text("#/texts/0", 1, "表1 示例", "caption", [10, 20, 90, 30])],
    tables: [table("#/tables/0", 1, [], ["#/texts/0"])],
  });
  const parsed = mapDoclingDocument(
    document,
    pagesFor(document),
    [enrichment(1, "table", "| A | B |\n| --- | --- |\n| 1 | 2 |", "#/tables/0")],
  );
  expect(parsed.blocks[0].text).toBe("表1 示例\n\n| A | B |\n| --- | --- |\n| 1 | 2 |");
  expect(parsed.blocks[0].location.sourceUnitType).toBe("table");
});

it("marks a vision formula as uncertain", () => {
  const document = doc({
    pages: { "1": page(1) },
    body: ["#/texts/0"],
    texts: [text("#/texts/0", 1, "", "formula", [10, 20, 90, 40])],
  });
  const parsed = mapDoclingDocument(
    document,
    pagesFor(document),
    [enrichment(1, "formula", "2H_2O \\to 4e^- + O_2 + 4H^+", "#/texts/0")],
  );
  expect(parsed.blocks[0].location.sourceUnitType).toBe("formula");
  expect(parsed.blocks[0].text).toBe("2H_2O \\to 4e^- + O_2 + 4H^+");
  expect(parsed.blocks[0].location.formula).toMatchObject({
    latex: "2H_2O \\to 4e^- + O_2 + 4H^+",
    status: "uncertain",
  });
});

it("does not create an empty block for empty vision text", () => {
  const document = doc({
    pages: { "1": page(1) },
    body: ["#/texts/0"],
    texts: [text("#/texts/0", 1, "正文", "paragraph")],
  });
  const parsed = mapDoclingDocument(
    document,
    pagesFor(document),
    [enrichment(1, "page", "   ")],
  );
  expect(parsed.blocks.map((block) => block.text)).toEqual(["正文"]);
});
