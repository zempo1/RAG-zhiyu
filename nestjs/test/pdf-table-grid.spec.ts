import PDFDocument from "pdfkit";
import { PdfTableGridService } from "../src/modules/documents/parsers/pdf/pdf-table-grid";

async function pdfWithTables() {
  const document = new PDFDocument({ size: [400, 400] });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.on("end", () => resolve(Buffer.concat(chunks)));
    document.on("error", reject);
  });
  const columns = [40, 160, 280, 380];
  const drawTable = (top: number, rows: string[][]) => {
    const height = 30;
    const bottom = top + height * rows.length;
    for (const x of columns) {
      document.moveTo(x, top).lineTo(x, bottom).stroke();
    }
    for (let row = 0; row <= rows.length; row++) {
      const y = top + row * height;
      document.moveTo(columns[0], y).lineTo(columns.at(-1)!, y).stroke();
    }
    rows.forEach((row, rowIndex) =>
      row.forEach((value, colIndex) =>
        document
          .fontSize(10)
          .text(value, columns[colIndex] + 4, top + rowIndex * height + 8, {
            width: columns[colIndex + 1] - columns[colIndex] - 8,
            lineBreak: false,
          }),
      ),
    );
  };
  drawTable(80, [
    ["Item", "Benign", "Malignant"],
    ["History", "Long", "Short"],
    ["Sign", "Unilateral", "Bilateral"],
  ]);
  document.addPage();
  drawTable(50, [
    ["General", "Good", "Cachexia"],
    ["Ultrasound", "Clear", "Unclear"],
  ]);
  document.end();
  return done;
}

it("detects vector table grids and reconstructs their rows", async () => {
  const bytes = await pdfWithTables();
  const grids = await new PdfTableGridService().detect(new Uint8Array(bytes));
  expect(grids.get(1)).toHaveLength(1);
  expect(grids.get(2)).toHaveLength(1);
  expect(grids.get(1)![0].tableRows).toEqual([
    ["Item", "Benign", "Malignant"],
    ["History", "Long", "Short"],
    ["Sign", "Unilateral", "Bilateral"],
  ]);
  expect(grids.get(2)![0].tableRows).toEqual([
    ["General", "Good", "Cachexia"],
    ["Ultrasound", "Clear", "Unclear"],
  ]);
});
