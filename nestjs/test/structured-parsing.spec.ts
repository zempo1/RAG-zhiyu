import { DocumentParser } from "../src/modules/documents/parsers/document.parser";
import { SourceUnitChunker } from "../src/modules/documents/chunkers/source-unit.chunker";
import PDFDocument from "pdfkit";

it("keeps Markdown headings, paragraph numbers and exact source offsets through splitting", async () => {
  const source = "# 数据库\n\n事务保证一致性。\n\n## 索引\n\n向量索引用于检索。";
  const parsed = await new DocumentParser().parseStructured(Buffer.from(source), "a.md");
  const chunks = new SourceUnitChunker().splitStructured(parsed);
  expect(chunks.map((c) => c.text)).toContain("事务保证一致性。");
  const chunk = chunks.find((c) => c.text === "向量索引用于检索。")!;
  expect(chunk.location).toMatchObject({ page: null, paragraph: 4, heading: "索引" });
  for (const c of chunks) expect(parsed.text.slice(c.location.start, c.location.end)).toBe(c.text);
});
