import PDFDocument from "pdfkit";
import { PdfTextLayer } from "../src/modules/documents/parsers/pdf/pdf-text-layer";

async function pdfWithPages(pages: string[]) {
  const document = new PDFDocument({ size: [200, 200] });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.on("end", () => resolve(Buffer.concat(chunks)));
    document.on("error", reject);
  });
  pages.forEach((text, index) => {
    if (index) document.addPage();
    if (text) document.fontSize(12).text(text, 20, 20);
  });
  document.end();
  return done;
}

it("counts native text characters per page", async () => {
  const bytes = await pdfWithPages(["第一页有原生文字", ""]);
  const result = await new PdfTextLayer().pageTextLengths(new Uint8Array(bytes));
  expect(result.numPages).toBe(2);
  expect(result.chars.get(1)).toBeGreaterThan(5);
  expect(result.chars.get(2)).toBe(0);
});
