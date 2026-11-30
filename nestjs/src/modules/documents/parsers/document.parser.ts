/** 从 PDF 文本层或 UTF-8 Markdown 提取带位置的文本块。 */
import { Injectable, Optional, Logger } from "@nestjs/common";
import { createHash } from "node:crypto";
import { ApiError } from "../../../common/api-error";
import { ParsedDocument, PdfSourceAnchor, paragraphBlocks } from "./parsed-document";
import { shiftSourceLocation, sliceSourceLocation } from "./pdf/layout/source-anchors";
import { PdfVisualService, ParseContext } from "./pdf/vision/pdf-visual.service";
import { markPdfFailure } from "./pdf/vision/vision-output";
import { localRendering } from "./pdf/vision/vision-scheduler";
import { spoolPages } from "./pdf/cache/parsed-page-cache";
import { textPositions } from "./pdf/layout/pdf-layout";
import {
  detectPdfTableGrids,
  hasPageTailTable,
  linkAdjacentPageTables,
  splitNativeTableBlocks,
} from "./pdf/layout/pdf-table-layout";

type PageProgress = (done: number, total: number) => void | Promise<void>;

@Injectable()
export class DocumentParser {
  private readonly logger = new Logger(DocumentParser.name);
  constructor(@Optional() private readonly visual?: PdfVisualService) {}
  validateFilename(filename: string): void {
    if (
      !filename ||
      filename.length > 255 ||
      /[\\/\x00-\x1f]/.test(filename) ||
      !/\.(pdf|md)$/i.test(filename)
    )
      throw new ApiError(400, "文件必须是 PDF 或 Markdown 格式！");
  }

  async parse(bytes: Buffer, filename: string): Promise<string> {
    return (await this.parseStructured(bytes, filename)).text;
  }

  async parseStructured(
    bytes: Buffer,
    filename: string,
    progress?: PageProgress,
    context?: ParseContext,
  ): Promise<ParsedDocument> {
    this.validateFilename(filename);
    if (!bytes.length) throw new ApiError(400, "文件不能为空");
    if (!/\.pdf$/i.test(filename)) {
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n");
      } catch {
        throw new ApiError(400, "Markdown 必须使用 UTF-8 编码");
      }
      if (!text.trim()) throw new ApiError(400, "文档内容不能为空");
      await progress?.(1, 1);
      return { text, blocks: paragraphBlocks(text, null) };
    }
    const pages: string[] = [];
    const blocks: ParsedDocument["blocks"] = [];
    let offset = 0;
    for await (const page of this.parsePages(bytes, context, progress)) {
      pages.push(page.text);
      for (const block of page.blocks)
        blocks.push({
          ...block,
          location: shiftSourceLocation(block.location, offset),
        });
      offset += page.text.length + 1;
    }
    return { text: pages.join("\n"), blocks };
  }

  /** A bounded stream of page-local text and offsets, in PDF page order. */
  async *parsePages(
    bytes: Uint8Array,
    original?: ParseContext,
    progress?: PageProgress,
  ): AsyncGenerator<ParsedDocument> {
    if (!bytes.length) throw new ApiError(400, "文件不能为空");
    if (!Buffer.from(bytes.subarray(0, 1024)).includes(Buffer.from("%PDF-")))
      throw new ApiError(400, "PDF 文件格式无效");
    await original?.guard?.();
    original?.signal?.throwIfAborted();
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: true,
      verbosity: 0,
    });
    let document: Awaited<typeof task.promise>;
    try {
      document = await task.promise;
    } catch (error) {
      await task.destroy();
      original?.signal?.throwIfAborted();
      throw Object.assign(new ApiError(400, "PDF 解析失败：文件损坏、加密或格式不受支持"), {
        cause: error,
      });
    }

    const controller = new AbortController();
    const signal = original?.signal
      ? AbortSignal.any([controller.signal, original.signal])
      : controller.signal;
    const check = async () => {
      signal.throwIfAborted();
      try {
        await original?.guard?.();
      } catch (error) {
        controller.abort(error);
        throw error;
      }
      signal.throwIfAborted();
    };
    const enhanced = Boolean(original && this.visual?.enabled);
    const counts = { textPages: 0, regions: 0, scanPages: 0, fallbackPages: 0 };
    const window = enhanced ? Math.max(1, Math.min(3, this.visual!.concurrency || 1)) : 1;
    const pending = new Map<number, Promise<ParsedDocument | undefined>>();
    let firstFailure: unknown;
    let closed = false;
    let hasContent = false;
    let finished = 0;
    let prepared = 0;
    let regionTotal = 0;
    let regionDone = 0;
    let lastReport = -Infinity;
    let stage: "ocr" | "vision" | undefined;
    let initialRecognition: { done: number; total: number | null } | undefined;
    let reporting = Promise.resolve();
    let polling: Promise<void> | undefined;
    const report = (force = false) => {
      if (!force && Date.now() - lastReport < 500) return reporting;
      lastReport = Date.now();
      const pageCount = finished;
      const done = regionDone;
      const total = prepared === document.numPages ? regionTotal : null;
      const currentStage = stage;
      if (!currentStage && enhanced) initialRecognition ??= { done, total };
      const initial = currentStage ? initialRecognition : undefined;
      if (initial) initialRecognition = undefined;
      reporting = reporting.then(async () => {
        await original?.progress?.({
          pages: pageCount,
          totalPages: document.numPages,
          regions: done,
          totalRegions: enhanced ? total : 0,
        });
        if (currentStage && original?.stage) {
          if (initial && (initial.done !== done || initial.total !== total))
            await original.stage(currentStage, initial.done, initial.total);
          await original.stage(currentStage, done, total);
        }
      });
      return reporting;
    };
    const beforeRequest = () => {
      signal.throwIfAborted();
      if (firstFailure) throw firstFailure;
      if (closed) throw new Error("PDF 页面流已关闭");
      original?.beforeRequest?.();
    };
    const context: ParseContext | undefined = enhanced
      ? {
          ...original!,
          sourceHash: createHash("sha256").update(bytes).digest("hex"),
          signal,
          guard: check,
          stage: async (nextStage) => {
            if (nextStage === "vision" || (nextStage === "ocr" && !stage)) {
              const changed = stage !== nextStage;
              stage = nextStage;
              if (changed) await report(true);
            }
          },
          beforeRequest,
          failed: (error) => {
            firstFailure ||= error;
            original?.failed?.(error);
          },
          discovered: (count) => {
            regionTotal += count;
            prepared++;
            return report();
          },
          completed: async () => {
            regionDone++;
            await report();
          },
        }
      : undefined;
    const pageCache = context ? await this.visual?.parsedPages?.(context) : undefined;
    const pageRegions = new Map<number, number>();
    const pageCompleted = new Map<number, number>();
    const pageManifests = new Map<number, string>();
    let pageCacheHits = 0;
    const poll = original?.guard
      ? setInterval(() => {
          polling ??= check()
            .catch(() => {})
            .finally(() => {
              polling = undefined;
            });
        }, 1000)
      : undefined;
    const processPage = async (i: number): Promise<ParsedDocument> => {
      let completedRegions = 0;
      const pageContext =
        pageCache && context
          ? {
              ...context,
              // The page scheduler owns the bounded retry and can keep preparing other pages.
              failed: () => {},
              deferTransientRetry: true,
              analysisManifest: (manifest: string) => {
                pageManifests.set(i, manifest);
              },
              discovered: async (count: number) => {
                if (!pageRegions.has(i)) prepared++;
                regionTotal += count - (pageRegions.get(i) || 0);
                pageRegions.set(i, count);
                await report();
              },
              completed: async () => {
                completedRegions++;
                const before = pageCompleted.get(i) || 0;
                if (completedRegions > before) {
                  regionDone += completedRegions - before;
                  pageCompleted.set(i, completedRegions);
                }
                await report();
              },
            }
          : context;
      const blocks: ParsedDocument["blocks"] = [];
      beforeRequest();
      await check();
      const page = await document.getPage(i);
      try {
        // 保留原生文字，再逐页补充图片、扫描文字和图解。
        const content = await localRendering.run(() => page.getTextContent(), signal);
        let previousVisible: any;
        let pageText = "";
        const itemRanges: { start: number; end: number }[] = [];
        const viewport = page.getViewport({ scale: 1 });
        const positions = textPositions(content, viewport);
        const sourcePositions = textPositions(content, viewport, { fontMetrics: true });
        for (const item of content.items as any[]) {
          if (!("str" in item)) continue;
          // PDF.js may report synthetic spaces in unscaled text units. Only the
          // positions of the two visible runs establish a paragraph or column gap.
          const visible = !!item.str.trim();
          if (
            visible &&
            previousVisible &&
            (Math.abs(previousVisible.transform[5] - item.transform[5]) >
              Math.max(previousVisible.height, item.height) * 1.6 ||
              (Math.abs(previousVisible.transform[5] - item.transform[5]) <
                Math.max(previousVisible.height, item.height) &&
                item.transform[4] - previousVisible.transform[4] - previousVisible.width >
                  Math.max(previousVisible.height, item.height) * 2))
          )
            pageText += "\n\n";
          const itemStart = pageText.length;
          pageText += item.str;
          itemRanges.push({ start: itemStart, end: pageText.length });
          if (item.hasEOL) pageText += "\n";
          if (visible) previousVisible = item;
        }
        const nativeAnchors: PdfSourceAnchor[] = itemRanges.flatMap((range, index) => {
          const position = sourcePositions[index];
          if (!position?.text.trim() || range.end <= range.start) return [];
          const box = position.bbox;
          if (box[2] <= box[0] || box[3] <= box[1]) return [];
          return [{ page: i, ...range, rects: [box], kind: "native" as const }];
        });
        // 每页独立保留局部偏移；收集整份文档时统一平移为全局偏移。
        const paragraphs = paragraphBlocks(pageText, i).map((b) => ({
          ...b,
          location: sliceSourceLocation(
            {
              ...b.location,
              contentType: "native" as const,
              anchorVersion: 1,
              anchors: nativeAnchors,
            },
            b.location.start,
            b.location.end,
          ),
        }));
        const grids = detectPdfTableGrids(
          await localRendering.run(() => page.getOperatorList(), signal),
          pdfjs.OPS,
          viewport,
          i,
          positions,
        );
        const nativeBlocks = splitNativeTableBlocks(paragraphs, grids, positions, itemRanges);
        const entries: { order: number; block: ParsedDocument["blocks"][number] }[] =
          nativeBlocks.map((block, n) => ({ order: n, block }));
        if (context && this.visual) {
          try {
            const result = await this.visual.page(document, page, pageText, pageContext!, content);
            if (result.stats)
              for (const key of Object.keys(counts) as (keyof typeof counts)[])
                counts[key] += result.stats[key];
            const paragraphItems = result.blocks.length
              ? nativeBlocks.map((b) =>
                  itemRanges
                    .map((r, index) =>
                      r.end > b.location.start && r.start < b.location.end ? index : -1,
                    )
                    .filter((n) => n >= 0),
                )
              : [];
            for (const supplement of result.blocks) {
              const labels = {
                ocr: "图片文字识别",
                table: "表格识别",
                figure: "模型生成的图解",
                formula: "公式",
              };
              const value = `[${labels[supplement.type]}]\n${supplement.text}`;
              const ref = supplement.regionImage;
              // Labels are generated metadata; only recognized body text has source geometry.
              const sourceBox = supplement.sourceBox ?? ref?.bbox;
              const sourceStart = value.length - supplement.text.length;
              const related = paragraphItems
                .map((items, index) =>
                  items.some((n) => supplement.textIndexes?.includes(n)) ? index + 1 : -1,
                )
                .filter((n) => n > 0);
              let anchor = nativeBlocks.length - 1;
              if (ref?.kind === "region") {
                const [x0, y0, x1] = ref.bbox;
                anchor = -1;
                for (let n = 0; n < nativeBlocks.length; n++) {
                  if (
                    paragraphItems[n].some((index) => {
                      const b = positions[index]?.bbox;
                      return b && b[1] <= y0 && Math.min(b[2], x1) > Math.max(b[0], x0);
                    })
                  )
                    anchor = n;
                }
              }
              entries.push({
                order: anchor + 0.5,
                block: {
                  text: value,
                  contextText: supplement.contextText,
                  location: {
                    page: i,
                    paragraph: null,
                    heading: null,
                    start: 0,
                    end: value.length,
                    contentType: supplement.type,
                    ...(supplement.formula ? { formula: supplement.formula } : {}),
                    pageImage: result.image,
                    regionImage: ref,
                    relatedParagraphs: related,
                    ...(sourceBox
                      ? {
                          anchorVersion: 1 as const,
                          anchors: [
                            {
                              page: i,
                              start: sourceStart,
                              end: value.length,
                              rects: [sourceBox],
                              kind: supplement.anchorKind ?? ("region" as const),
                            },
                          ],
                        }
                      : {}),
                  },
                },
              });
            }
          } catch (error) {
            // 保留取消/取代任务的错误类型，供索引执行器正确终止。
            markPdfFailure(error, i);
            throw error;
          }
        }
        pageText = "";
        for (const { block } of entries.sort((a, b) => a.order - b.order)) {
          if (pageText) pageText += "\n\n";
          const start = pageText.length;
          blocks.push({
            ...block,
            location: {
              ...shiftSourceLocation(block.location, start - block.location.start),
              start,
              end: start + block.text.length,
            },
          });
          pageText += block.text;
        }
        return { text: pageText, blocks };
      } finally {
        page.cleanup();
      }
    };
    let next = 1;
    const prepare = (number: number) => {
      const page = processPage(number)
        .then(async (result) => {
          const completed = ++finished;
          await report(!enhanced);
          if (progress && (!enhanced || !original?.stage)) {
            reporting = reporting.then(async () => {
              await progress(completed, document.numPages);
            });
            await reporting;
          }
          return result;
        })
        .catch((error) => {
          firstFailure ||= error;
          return undefined;
        });
      pending.set(number, page);
    };
    try {
      if (pageCache) {
        let previous: ParsedDocument | undefined;
        for await (const result of spoolPages(
          document.numPages,
          window,
          pageCache,
          async (number) => ({
            document: await processPage(number),
            regions: pageRegions.get(number) || 0,
            analysisManifest: pageManifests.get(number),
          }),
          signal,
          async (page, hit, pageNumber) => {
            finished++;
            if (hit) {
              pageCacheHits++;
              this.logger.log(JSON.stringify({
                event: "pdf-page-cache-hit", taskId: original?.taskId, documentId: original?.documentId,
                versionId: original?.versionId, attempt: original?.attempt,
                page: pageNumber, regions: page.regions,
              }));
              prepared++;
              regionTotal += page.regions;
              regionDone += page.regions;
            }
            await report();
          },
          (page, error, waitedMs) => this.logger.warn(JSON.stringify({
            event: "pdf-page-retry", taskId: original?.taskId, attempt: original?.attempt,
            documentId: original?.documentId, versionId: original?.versionId, page,
            waitedMs, errorType: error instanceof Error ? error.name : typeof error,
          })),
        )) {
          await check();
          const current = result.document;
          if (previous) {
            linkAdjacentPageTables(previous, current);
            hasContent ||= !!previous.text.trim();
            yield previous;
          }
          previous = current;
        }
        if (previous) {
          hasContent ||= !!previous.text.trim();
          yield previous;
        }
      } else {
        for (let i = 1; i <= document.numPages; i++) {
          beforeRequest();
          while (pending.size < window && next <= document.numPages) {
            prepare(next++);
          }
          const result = await pending.get(i);
          pending.delete(i);
          beforeRequest();
          if (!result) throw new Error("PDF 页面未解析完成");
          // A possible tail table waits for exactly one adjacent page. Ordinary pages
          // retain the existing streaming latency and recognition concurrency bound.
          if (i < document.numPages && hasPageTailTable(result)) {
            if (!pending.has(i + 1)) prepare(next++);
            const following = await pending.get(i + 1);
            beforeRequest();
            if (!following) throw new Error("PDF 续页未解析完成");
            linkAdjacentPageTables(result, following);
          }
          hasContent ||= Boolean(result.text.trim());
          yield result;
        }
      }
      if (enhanced) {
        if (regionTotal > 0) stage ??= "vision";
        await report(true);
        this.logger.log(
          JSON.stringify({
            event: "pdf-document-layout",
            taskId: original?.taskId,
            attempt: original?.attempt,
            pages: document.numPages,
            pageCacheHits,
            ...counts,
          }),
        );
      }
      beforeRequest();
      if (!hasContent)
        throw new ApiError(
          400,
          "PDF 中未提取到有效内容；扫描件请配置并启用视觉解析（OCR/图表）后重建索引",
        );
    } finally {
      closed = true;
      await Promise.all(pending.values());
      clearInterval(poll);
      await polling;
      await reporting.catch(() => {});
      await task.destroy();
    }
  }
}
