import { mapDoclingDocument } from "../src/modules/documents/parsers/docling.parser";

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

function tableNode(
  ref: string,
  pageNumber: number,
  box: [number, number, number, number],
  rows: string[][],
) {
  return {
    self_ref: ref,
    label: "table",
    prov: prov(pageNumber, box),
    content_layer: "body",
    captions: [],
    data: {
      num_rows: rows.length,
      num_cols: rows[0].length,
      table_cells: rows.flatMap((row, rowIndex) =>
        row.map((text, colIndex) => ({
          start_row_offset_idx: rowIndex,
          start_col_offset_idx: colIndex,
          text,
        })),
      ),
    },
  };
}

function documentWithTables(
  firstBox: [number, number, number, number],
  secondBox: [number, number, number, number],
) {
  return {
    pages: { "1": page(1), "2": page(2) },
    body: { children: [{ $ref: "#/tables/0" }, { $ref: "#/tables/1" }] },
    texts: [],
    pictures: [],
    groups: [],
    tables: [
      tableNode("#/tables/0", 1, firstBox, [
        ["期", "标准"],
        ["0期", "原位癌"],
        ["ⅠA期", "T1 N0 M0"],
      ]),
      tableNode("#/tables/1", 2, secondBox, [
        ["", "T3 N0 M0"],
        ["ⅢA期", "T1-3 N2 M0"],
      ]),
    ],
  };
}

it("merges a bottom table and the top table on the next page into one SourceUnit", () => {
  const document = documentWithTables([10, 70, 90, 90], [10, 5, 90, 25]);
  const parsed = mapDoclingDocument(document, [
    { page: 1, width: 100, height: 100 },
    { page: 2, width: 100, height: 100 },
  ]);
  expect(parsed.blocks).toHaveLength(1);
  expect(parsed.blocks[0].location.sourceUnitType).toBe("table");
  expect(parsed.blocks[0].text).toBe(
    [
      "| 期 | 标准 |",
      "| --- | --- |",
      "| 0期 | 原位癌 |",
      "| ⅠA期 | T1 N0 M0 |",
      "|  | T3 N0 M0 |",
      "| ⅢA期 | T1-3 N2 M0 |",
    ].join("\n"),
  );
  expect(parsed.blocks[0].location.locations?.map((location) => location.page)).toEqual([1, 2]);
  expect(parsed.blocks[0].location.anchors?.map((anchor) => anchor.page)).toEqual([1, 2]);
});

it("does not merge tables with different horizontal bounds", () => {
  const document = documentWithTables([10, 70, 90, 90], [30, 5, 80, 25]);
  const parsed = mapDoclingDocument(document, [
    { page: 1, width: 100, height: 100 },
    { page: 2, width: 100, height: 100 },
  ]);
  expect(parsed.blocks.filter((block) => block.location.sourceUnitType === "table")).toHaveLength(
    2,
  );
});

it("merges a table spanning three pages into one SourceUnit", () => {
  const document = {
    pages: { "1": page(1), "2": page(2), "3": page(3) },
    body: {
      children: [{ $ref: "#/tables/0" }, { $ref: "#/tables/1" }, { $ref: "#/tables/2" }],
    },
    texts: [],
    pictures: [],
    groups: [],
    tables: [
      tableNode("#/tables/0", 1, [10, 70, 90, 90], [
        ["期", "标准"],
        ["0期", "原位癌"],
      ]),
      tableNode("#/tables/1", 2, [10, 5, 90, 25], [
        ["ⅠA期", "T1 N0 M0"],
        ["ⅠB期", "T2 N0 M0"],
      ]),
      tableNode("#/tables/2", 3, [10, 5, 90, 25], [
        ["ⅡA期", "T1 N1 M0"],
        ["ⅡB期", "T2 N1 M0"],
      ]),
    ],
  };
  const parsed = mapDoclingDocument(document, [
    { page: 1, width: 100, height: 100 },
    { page: 2, width: 100, height: 100 },
    { page: 3, width: 100, height: 100 },
  ]);
  expect(parsed.blocks).toHaveLength(1);
  expect(parsed.blocks[0].location.locations?.map((location) => location.page)).toEqual([1, 2, 3]);
  expect(parsed.blocks[0].text).toContain("ⅡB期");
});
