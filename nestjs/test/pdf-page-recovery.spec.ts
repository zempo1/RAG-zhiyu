import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ParsedPageCache,
  spoolPages,
} from "../src/modules/documents/parsers/pdf/cache/parsed-page-cache";
import { paragraphBlocks } from "../src/modules/documents/parsers/parsed-document";
import { DocumentParser } from "../src/modules/documents/parsers/document.parser";
import PDFDocument from "pdfkit";
import { VisionOutputError } from "../src/modules/documents/parsers/pdf/vision/vision-output";
import { createHash } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { PdfVisualService } from "../src/modules/documents/parsers/pdf/vision/pdf-visual.service";
import { PageAssetsService } from "../src/modules/documents/originals/page-assets.service";
import { MemoryStore } from "../src/persistence/memory.store";

it("reuses compatible pages across a formula-only cache version change", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pdf-cache-previous-"));
  const config = new ConfigService({ PAGE_ASSETS_DIR: directory });
  const assets = new PageAssetsService(config, new MemoryStore());
  const visual = new PdfVisualService(config, {} as any, assets);
  const scope = { userId: 1, documentId: 1, versionId: 1, sourceHash: "same-pdf" };
  const identity = createHash("sha256")
    .update(
      JSON.stringify({
        parser: "parsed-pages-v6-formula-object-bounds",
        source: scope.sourceHash,
        profile: (visual as any).profile(),
        analysisUrl: "http://127.0.0.1:8091",
      }),
    )
    .digest("hex");
  const imageProfile = "a".repeat(64),
    regionId = "b".repeat(24);
  const imageDir = assets.directory(scope, imageProfile);
  const previous = new ParsedPageCache(assets.directory(scope, identity), async (ref) =>
    join(imageDir, `${ref.page}-${regionId}.png`),
  );
  const text = "content";
  const native = { document: { text, blocks: paragraphBlocks(text, 1) }, regions: 0 };
  const equation = paragraphBlocks(text, 2);
  equation[0].location.contentType = "formula";
  try {
    await previous.write(1, native);
    await previous.write(2, { document: { text, blocks: equation }, regions: 1 });
    const verified = paragraphBlocks(text, 3);
    verified[0].location.contentType = "formula";
    verified[0].location.formula = { status: "verified", latex: "x=1", transcription: "x=1" };
    verified[0].location.regionImage = {
      versionId: 1,
      page: 3,
      profile: imageProfile,
      regionId,
      bbox: [0.1, 0.1, 0.9, 0.9],
      kind: "region",
    };
    await mkdir(imageDir, { recursive: true });
    await writeFile(join(imageDir, `3-${regionId}.png`), "image");
    await writeFile(
      join(imageDir, `3-${regionId}.json`),
      JSON.stringify({ recognition: "vision" }),
    );
    const verifiedPage = { document: { text, blocks: verified }, regions: 1 };
    await previous.write(3, verifiedPage);
    const latest = (await visual.parsedPages(scope))!;
    expect(await latest.read(1)).toEqual(native);
    expect(await latest.read(2)).toBeUndefined();
    expect(await latest.read(3)).toEqual(verifiedPage);
    const otherSource = (await visual.parsedPages({ ...scope, sourceHash: "changed" }))!;
    expect(await otherSource.read(1)).toBeUndefined();
    const stableDirectory = (latest as any).directory as string;
    const nextFormulaRules = new ParsedPageCache(
      stableDirectory,
      async (ref) => join(imageDir, `${ref.page}-${regionId}.png`),
      undefined,
      undefined,
      "next",
    );
    await latest.write(2, { document: { text, blocks: equation }, regions: 1 });
    expect((await nextFormulaRules.read(1))?.document).toEqual(native.document);
    expect(await nextFormulaRules.read(2)).toBeUndefined();
    expect((await nextFormulaRules.read(3))?.document).toEqual(verifiedPage.document);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([new Error("fetch failed"), new VisionOutputError("blocks 必须为数组")])(
  "retries only the failed page and caches successes (%s)",
  async (error) => {
    const directory = await mkdtemp(join(tmpdir(), "pdf-page-recovery-"));
    const cache = new ParsedPageCache(directory, async () => undefined);
    const calls: number[] = [];
    try {
      const work = async (n: number) => {
        calls.push(n);
        if (n === 1 && calls.filter((x) => x === 1).length === 1) throw error;
        if (n === 1) expect(calls).not.toContain(8);
        const text = `page ${n}`;
        return { document: { text, blocks: paragraphBlocks(text, n) }, regions: 0 };
      };
      const pages = [];
      for await (const page of spoolPages(8, 3, cache, work)) pages.push(page.document.text);
      expect(pages).toEqual(Array.from({ length: 8 }, (_, i) => `page ${i + 1}`));
      expect(calls).toHaveLength(9);
      for await (const _ of spoolPages(8, 3, cache, work)) {
        /* reuse */
      }
      expect(calls).toHaveLength(9);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it("runs independent retries concurrently inside the existing page limit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pdf-parallel-recovery-"));
  const cache = new ParsedPageCache(directory, async () => undefined);
  const attempts = new Map<number, number>();
  let active = 0,
    peak = 0,
    peakRetries = 0,
    retries = 0;
  try {
    for await (const _ of spoolPages(3, 3, cache, async (n) => {
      const attempt = (attempts.get(n) || 0) + 1;
      attempts.set(n, attempt);
      if (attempt === 1) throw new Error("fetch failed");
      peak = Math.max(peak, ++active);
      peakRetries = Math.max(peakRetries, ++retries);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      active--;
      retries--;
      const text = `page ${n}`;
      return { document: { text, blocks: paragraphBlocks(text, n) }, regions: 0 };
    })) {
      /* drain */
    }
    expect(peakRetries).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
    expect([...attempts.values()]).toEqual([2, 2, 2]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("does not publish a partial stream as successful when a page keeps failing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pdf-page-failure-"));
  const cache = new ParsedPageCache(directory, async () => undefined);
  const visited: number[] = [];
  try {
    await expect(
      (async () => {
        for await (const _ of spoolPages(6, 2, cache, async (n) => {
          visited.push(n);
          if (n === 2) throw new Error("fetch failed");
          return { document: { text: `p${n}`, blocks: paragraphBlocks(`p${n}`, n) }, regions: 0 };
        })) {
        }
      })(),
    ).rejects.toThrow("fetch failed");
    expect(visited).toContain(6);
    expect(await cache.read(6)).toBeDefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("integrates durable page replay with ordered text, offsets and progress", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pdf-parser-cache-"));
  const cache = new ParsedPageCache(directory, async () => undefined);
  const pdf = new PDFDocument();
  const buffers: Buffer[] = [];
  const bytes = new Promise<Buffer>((resolve) => {
    pdf.on("data", (b) => buffers.push(b));
    pdf.on("end", () => resolve(Buffer.concat(buffers)));
  });
  for (let i = 1; i <= 6; i++) {
    if (i > 1) pdf.addPage();
    pdf.text(`page ${i}`);
  }
  pdf.end();
  const input = await bytes;
  const calls: number[] = [];
  const visual = {
    enabled: true,
    concurrency: 3,
    parsedPages: async () => cache,
    page: async (_d: unknown, p: any, _t: string, context: any) => {
      calls.push(p.pageNumber);
      if (p.pageNumber === 1 && calls.filter((n) => n === 1).length === 1)
        throw new Error("fetch failed");
      await context.discovered(0);
      return { blocks: [] };
    },
  };
  const parser = new DocumentParser(visual as any);
  const scope = { userId: 1, documentId: 1, versionId: 1 };
  try {
    const first = await parser.parseStructured(input, "source.pdf", undefined, scope);
    expect(calls).toHaveLength(7);
    const second = await parser.parseStructured(input, "source.pdf", undefined, scope);
    expect(second).toEqual(first);
    expect(calls).toHaveLength(7);
    for (const block of second.blocks)
      expect(second.text.slice(block.location.start, block.location.end)).toBe(block.text);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("invalidates a page when its cited image changes or disappears", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pdf-cache-asset-"));
  const file = join(directory, "source.png");
  const cache = new ParsedPageCache(directory, async () => file);
  try {
    await writeFile(file, "original image");
    const blocks = paragraphBlocks("image", 1);
    blocks[0].location.pageImage = { page: 1, versionId: 1, profile: "a".repeat(64) };
    await cache.write(1, { document: { text: "image", blocks }, regions: 1 });
    expect(await cache.read(1)).toBeDefined();
    await writeFile(file, "corrupted image");
    expect(await cache.read(1)).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
