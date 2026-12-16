import PDFDocument from "pdfkit";
import sharp from "sharp";
import {
  PdfVisionRenderer,
  imageInkRatio,
  resizePngForVision,
} from "../src/modules/documents/parsers/pdf/vision/pdf-vision-renderer";

async function solidPng(color: string, width = 100, height = 50) {
  return sharp({
    create: { width, height, channels: 3, background: color },
  })
    .png()
    .toBuffer();
}

async function samplePdf() {
  const document = new PDFDocument({ size: [100, 100] });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    document.on("data", (chunk: Buffer) => chunks.push(chunk));
    document.on("end", () => resolve(Buffer.concat(chunks)));
    document.on("error", reject);
  });
  document.rect(10, 10, 50, 50).fill("black");
  document.end();
  return done;
}

it("computes ink ratio for blank and dark images", async () => {
  expect(await imageInkRatio(await solidPng("#ffffff"))).toBeLessThan(0.01);
  expect(await imageInkRatio(await solidPng("#000000"))).toBeGreaterThan(0.9);
});

it("resizes PNG images without upscaling beyond the requested side", async () => {
  const resized = await resizePngForVision(await solidPng("#ffffff", 100, 50), 50);
  const metadata = await sharp(resized).metadata();
  expect(Math.max(metadata.width!, metadata.height!)).toBeLessThanOrEqual(50);
  expect(metadata.width).toBe(50);
  expect(metadata.height).toBe(25);

  const unchanged = await resizePngForVision(await solidPng("#ffffff", 20, 10), 50);
  const metadata2 = await sharp(unchanged).metadata();
  expect(metadata2.width).toBe(20);
  expect(metadata2.height).toBe(10);
});

it("renders a PDF page region to a PNG and destroys the loaded document", async () => {
  const renderer = new PdfVisionRenderer();
  const pdf = await renderer.open(new Uint8Array(await samplePdf()), {});
  try {
    const image = await pdf.render(1, [0, 0, 1, 1]);
    expect(image.subarray(1, 4).toString("ascii")).toBe("PNG");
    expect(await imageInkRatio(image)).toBeGreaterThan(0.01);
  } finally {
    await expect(pdf.destroy()).resolves.toBeUndefined();
  }
});
