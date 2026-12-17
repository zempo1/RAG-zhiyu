import { DocumentParser } from "../src/modules/documents/parsers/document.parser";

describe("real document parsing", () => {
  const parser = new DocumentParser();
  it("reads UTF-8 Markdown without removing markup", async () => {
    expect(await parser.parse(Buffer.from("# 中文\n\n正文"), "a.md")).toBe("# 中文\n\n正文");
  });
  it("requires the Docling service for PDF parsing", async () => {
    await expect(parser.parse(Buffer.from("%PDF-1.4"), "a.pdf")).rejects.toThrow(
      "Docling 解析服务未配置",
    );
  });
  it("rejects corrupt PDF and malformed UTF-8", async () => {
    await expect(parser.parse(Buffer.from("%PDF-broken"), "broken.pdf")).rejects.toThrow();
    await expect(parser.parse(Buffer.from([0xff, 0xfe, 0xff]), "bad.md")).rejects.toThrow();
  });
});
