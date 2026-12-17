import { ConfigService } from "@nestjs/config";
import { SourceUnitChunker } from "../src/modules/documents/chunkers/source-unit.chunker";
import { ParsedDocument } from "../src/modules/documents/parsers/parsed-document";
import { TokenizerService } from "../src/modules/embeddings/tokenizer.service";
import { currentModelProfile } from "../src/modules/embeddings/model-profile";
import { LexicalIndex, searchLexical } from "../src/modules/rag/retrieval/retrieval-algorithms";

const config = new ConfigService({ STORAGE_DRIVER: "memory", EMBEDDING_PROVIDER: "local" });
const tokenizer = new TokenizerService(config);
const profile = currentModelProfile(config);

function unit(
  text: string,
  start: number,
  type: "paragraph" | "table" | "formula" | "figure",
  id: string,
): ParsedDocument["blocks"][number] {
  const page = 1;
  const bbox: [number, number, number, number] = [0.1, 0.1, 0.9, 0.2];
  return {
    text,
    ...(type === "table" ? { structure: "table" as const } : {}),
    location: {
      page,
      paragraph: 1,
      heading: "标题",
      headingPath: ["标题"],
      start,
      end: start + text.length,
      contentType: type === "paragraph" ? "native" : type,
      sourceUnitId: id,
      sourceUnitType: type,
      locations: [{ page, bbox }],
      anchorVersion: 1,
      anchors: [{ page, start, end: start + text.length, kind: "native", rects: [bbox] }],
    },
  };
}

it("keeps a paragraph as one source unit chunk and maps citations to that unit", async () => {
  const text = "第一句。第二句。";
  const doc: ParsedDocument = { text, blocks: [unit(text, 0, "paragraph", "u-paragraph")] };
  const chunks = await new SourceUnitChunker().splitTokenStructured(doc, tokenizer, profile);
  expect(chunks).toHaveLength(1);
  expect(chunks[0].text).toBe(text);
  expect(chunks[0].location.sourceUnitId).toBe("u-paragraph");
  expect(chunks[0].retrievalMetadata.parentId).toBe("u-paragraph");
  expect(chunks[0].retrievalMetadata.parentText).toBe(text);
});

it("splits an oversized table into row chunks with repeated headers under one source unit", async () => {
  const rows = Array.from({ length: 120 }, (_, i) => `| 项目${i} | 值${i} |`);
  const text = ["| 键 | 值 |", "| --- | --- |", ...rows].join("\n");
  const doc: ParsedDocument = { text, blocks: [unit(text, 0, "table", "u-table")] };
  const chunks = await new SourceUnitChunker().splitTokenStructured(doc, tokenizer, profile);
  expect(chunks.length).toBeGreaterThan(1);
  for (const chunk of chunks) {
    expect(chunk.location.sourceUnitId).toBe("u-table");
    expect(chunk.retrievalMetadata.parentId).toBe("u-table");
    expect(chunk.retrievalMetadata.parentText).toBe(text);
    expect(chunk.text).toContain("| 键 | 值 |");
  }
});

it("keeps formula and figure source units atomic", async () => {
  const formula = "a^2 + b^2 = c^2";
  const figure = "[图片]";
  const doc: ParsedDocument = {
    text: formula + "\n\n" + figure,
    blocks: [
      unit(formula, 0, "formula", "u-formula"),
      unit(figure, formula.length + 2, "figure", "u-figure"),
    ],
  };
  const chunks = await new SourceUnitChunker().splitTokenStructured(doc, tokenizer, profile);
  expect(chunks.map((chunk) => chunk.text)).toEqual([formula, figure]);
  expect(chunks.map((chunk) => chunk.location.sourceUnitId)).toEqual(["u-formula", "u-figure"]);
});

it("adds source-unit context to the embedding text used for retrieval", async () => {
  const text = "2H2O -> 4e + O2";
  const block = {
    ...unit(text, 0, "figure", "u-figure"),
    contextText: "水裂解补充叶绿素失去的电子",
  };
  const doc: ParsedDocument = { text, blocks: [block] };
  const chunks = await new SourceUnitChunker().splitTokenStructured(doc, tokenizer, profile);
  expect(chunks[0].retrievalMetadata.embeddingText).toContain("水裂解补充叶绿素失去的电子");
});

it("indexes section headings in lexical terms so table chunks are found by their title", async () => {
  const text = "| 0期 | 原位癌 |\n| --- | --- |\n| ⅠA期 | T1，N0，M0 |";
  const table = unit(text, 0, "table", "u-table");
  table.location.heading = "2002 肺癌国际分期（UICC ）";
  table.location.headingPath = ["2002 肺癌国际分期（UICC ）"];
  const chunks = await new SourceUnitChunker().splitTokenStructured(
    { text, blocks: [table] },
    tokenizer,
    profile,
  );
  expect(chunks[0].retrievalMetadata.terms).toMatchObject({
    肺癌: 1,
    国际: 1,
    分期: 1,
  });
  const index = new LexicalIndex([
    { id: 1, text: chunks[0].text, terms: chunks[0].retrievalMetadata.terms },
  ]);
  expect(searchLexical("肺癌的国际分期", [index], new Set([1]))).toHaveLength(1);
});
