import { Injectable } from "@nestjs/common";

export interface PdfPageTextStats {
  numPages: number;
  chars: Map<number, number>;
}

@Injectable()
export class PdfTextLayer {
  async pageTextLengths(bytes: Uint8Array, signal?: AbortSignal): Promise<PdfPageTextStats> {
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
    try {
      const chars = new Map<number, number>();
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
        signal?.throwIfAborted();
        const page = await document.getPage(pageNumber);
        const content = await page.getTextContent();
        let count = 0;
        for (const item of content.items || []) count += String(item.str || "").trim().length;
        chars.set(pageNumber, count);
      }
      return { numPages: document.numPages, chars };
    } finally {
      await task.destroy();
    }
  }
}
