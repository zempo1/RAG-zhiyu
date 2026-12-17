import { mapDoclingDocument } from "../src/modules/documents/parsers/docling.parser";
import type { PdfTableGrid } from "../src/modules/documents/parsers/pdf/pdf-table-grid";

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

const grid = (
  pageNumber: number,
  box: [number, number, number, number],
  rows: string[][],
): PdfTableGrid => ({
  page: pageNumber,
  bbox: box,
  columns: [0.1, 0.3, 0.6, 0.9],
  rows: [],
  tableRows: rows,
});

function documentWithIncompleteTable() {
  return {
    pages: { "1": page(1), "2": page(2) },
    body: {
      children: [
        { $ref: "#/texts/0" },
        { $ref: "#/tables/0" },
        { $ref: "#/texts/1" },
        { $ref: "#/texts/2" },
        { $ref: "#/texts/3" },
        { $ref: "#/texts/4" },
        { $ref: "#/texts/5" },
        { $ref: "#/texts/6" },
        { $ref: "#/texts/7" },
        { $ref: "#/texts/8" },
        { $ref: "#/texts/9" },
      ],
    },
    texts: [
      {
        self_ref: "#/texts/0",
        label: "section_header",
        level: 1,
        text: "3、卵巢良恶性肿瘤的鉴别",
        prov: prov(1, [10, 70, 80, 78]),
      },
      { self_ref: "#/texts/1", label: "page_header", text: "页眉", prov: prov(2, [20, 3, 80, 6]) },
      { self_ref: "#/texts/2", label: "text", text: "一般情况", prov: prov(2, [10, 9, 20, 12]) },
      { self_ref: "#/texts/3", label: "text", text: "良好", prov: prov(2, [30, 9, 40, 12]) },
      { self_ref: "#/texts/4", label: "text", text: "逐渐出现恶病质", prov: prov(2, [60, 9, 80, 12]) },
      { self_ref: "#/texts/5", label: "text", text: "B型", prov: prov(2, [10, 12, 20, 15]) },
      { self_ref: "#/texts/6", label: "text", text: "超声", prov: prov(2, [10, 15, 20, 18]) },
      { self_ref: "#/texts/7", label: "text", text: "为液性暗区", prov: prov(2, [30, 12, 55, 15]) },
      { self_ref: "#/texts/8", label: "text", text: "边缘清晰", prov: prov(2, [30, 15, 45, 18]) },
      { self_ref: "#/texts/9", label: "list_item", text: "4卵巢肿瘤的转移途径", prov: prov(2, [10, 20, 60, 24]) },
    ],
    tables: [
      {
        self_ref: "#/tables/0",
        label: "table",
        captions: [],
        prov: prov(1, [10, 80, 90, 95]),
        data: {
          num_rows: 2,
          num_cols: 3,
          table_cells: [
            { start_row_offset_idx: 0, start_col_offset_idx: 0, text: "内容" },
            { start_row_offset_idx: 0, start_col_offset_idx: 1, text: "良性肿瘤" },
            { start_row_offset_idx: 0, start_col_offset_idx: 2, text: "恶性肿瘤" },
            { start_row_offset_idx: 1, start_col_offset_idx: 0, text: "病史 体征" },
            { start_row_offset_idx: 1, start_col_offset_idx: 1, text: "病程长" },
            { start_row_offset_idx: 1, start_col_offset_idx: 2, text: "病程短" },
          ],
        },
      },
    ],
    pictures: [],
    groups: [],
  };
}

it("replaces table continuations emitted as paragraphs with one grid-backed table", () => {
  const grids = new Map<number, PdfTableGrid[]>([
    [
      1,
      [
        grid(1, [0.1, 0.8, 0.9, 0.95], [
          ["内容", "良性肿瘤", "恶性肿瘤"],
          ["病史", "病程长，逐渐增大", "病程短，迅速增大"],
          ["体征", "单侧多，活动，囊性", "双侧多，固定，实性或半实半囊"],
        ]),
      ],
    ],
    [
      2,
      [
        grid(2, [0.1, 0.08, 0.9, 0.19], [
          ["一般情况", "良好", "逐渐出现恶病质"],
          ["B型超声", "为液性暗区，可有间隔光带，边缘清晰", "液性暗区，内有杂乱光团光点，肿块界限不清"],
        ]),
      ],
    ],
  ]);
  const parsed = mapDoclingDocument(
    documentWithIncompleteTable(),
    [
      { page: 1, width: 100, height: 100 },
      { page: 2, width: 100, height: 100 },
    ],
    [],
    "",
    grids,
  );
  const tables = parsed.blocks.filter((block) => block.location.sourceUnitType === "table");
  expect(tables).toHaveLength(1);
  expect(tables[0].text).toBe(
    [
      "| 内容 | 良性肿瘤 | 恶性肿瘤 |",
      "| --- | --- | --- |",
      "| 病史 | 病程长，逐渐增大 | 病程短，迅速增大 |",
      "| 体征 | 单侧多，活动，囊性 | 双侧多，固定，实性或半实半囊 |",
      "| 一般情况 | 良好 | 逐渐出现恶病质 |",
      "| B型超声 | 为液性暗区，可有间隔光带，边缘清晰 | 液性暗区，内有杂乱光团光点，肿块界限不清 |",
    ].join("\n"),
  );
  expect(tables[0].location.locations?.map((location) => location.page)).toEqual([1, 2]);
  expect(tables[0].location.anchors?.map((anchor) => anchor.page)).toEqual([1, 2]);
  expect(tables[0].location.headingPath).toEqual(["3、卵巢良恶性肿瘤的鉴别"]);
  expect(parsed.blocks.some((block) => block.text === "一般情况")).toBe(false);
});
