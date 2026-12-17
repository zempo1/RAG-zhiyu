import { Injectable } from "@nestjs/common";
import sharp from "sharp";
import { RegionBox } from "../../parsed-document";
import { renderPdfRegion, withPdfPageRaster } from "../cache/pdf-render-cache";

export interface VisionRenderScope {
  signal?: AbortSignal;
  guard?: () => Promise<unknown>;
}

export interface VisionPageRenderer {
  render(page: number, bbox: RegionBox): Promise<Buffer>;
  destroy(): Promise<void>;
}

@Injectable()
export class PdfVisionRenderer {
  async open(bytes: Uint8Array, scope: VisionRenderScope = {}): Promise<VisionPageRenderer> {
    await scope.guard?.();
    scope.signal?.throwIfAborted();
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: true,
      verbosity: 0,
    });
    let document: any;
    try {
      document = await task.promise;
    } catch (error) {
      await task.destroy();
      throw error;
    }
    const pages = new Map<number, any>();
    return {
      async render(pageNumber, bbox) {
        await scope.guard?.();
        scope.signal?.throwIfAborted();
        let page = pages.get(pageNumber);
        if (!page) {
          page = await document.getPage(pageNumber);
          pages.set(pageNumber, page);
        }
        return withPdfPageRaster(document, page, scope, () =>
          renderPdfRegion(document, page, { bbox }, scope),
        );
      },
      async destroy() {
        pages.clear();
        await task.destroy();
      },
    };
  }
}

export async function imageInkRatio(png: Buffer, darkThreshold = 200): Promise<number> {
  const { data, info } = await sharp(png)
    .resize({ width: 256, height: 256, fit: "inside", withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let ink = 0;
  for (const value of data) if (value < darkThreshold) ink++;
  return info.width && info.height ? ink / (info.width * info.height) : 0;
}

export async function resizePngForVision(png: Buffer, maxSide: number): Promise<Buffer> {
  const metadata = await sharp(png).metadata();
  const width = metadata.width || 0;
  const height = metadata.height || 0;
  if (!width || !height || Math.max(width, height) <= maxSide) return png;
  return sharp(png)
    .resize({
      width: maxSide,
      height: maxSide,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
}
