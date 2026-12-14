import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import sharp from "sharp";
import { modelBinding } from "../../../../model-settings/runtime/model-runtime";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { LlmService } from "../../../../llm/llm.service";
import { ModelOutputError, ModelAttemptEvent } from "../../../../llm/llm.types";
import { PageAssetsService, ParseScope } from "../../../originals/page-assets.service";
import { ContentType, PageImageRef, RegionImageRef, PdfFormula } from "../../parsed-document";
import { PdfRegion } from "../layout/pdf-layout";
import { localRendering, visionPool } from "./vision-scheduler";
import { VisionScheduler } from "./vision-scheduler";
import {
  analysisHealth,
  PdfAnalysisClient,
  OcrResult,
  validateOcr,
  verifyAnalysisManifest,
} from "./pdf-analysis.client";
import {
  renderPdfRegion,
  withPdfPageRaster,
  pdfRegionScale,
  verifyCachedPdfImage,
} from "../cache/pdf-render-cache";
import { locateAdaptiveRegions } from "../layout/adaptive-layout";
import { RegionBox } from "../../parsed-document";
import {
  decodeVisualBlocks,
  deduplicateVisualBlocks,
  FORMULA_FIELDS,
  FORMULA_VERIFICATION_PROMPT,
  verifiedFormula,
  uncertainFormula,
  looksLikeFormula,
  markPdfFailure,
  ocrCoverage,
  parseVisualBlocks,
  PDF_VISION_PROMPT,
  VisionOutputError,
} from "./vision-output";
import { isTransientRequestError } from "../../../../../common/transient-request";
import { setTimeout as pause } from "node:timers/promises";
import { type CachedPage, hasUncertainFormula, ParsedPageCache } from "../cache/parsed-page-cache";
import { agreeReaction, parseReaction, REACTION_PROMPT } from "./reaction";
const imagePools = new Map<number, VisionScheduler>();
const fallbackImageSlot = new VisionScheduler(1);
const sessionFlights = new WeakMap<object, Map<string, Promise<any>>>();
function flightsFor(scope: ParseContext) {
  const session = scope.signal || scope;
  let flights = sessionFlights.get(session);
  if (!flights) {
    flights = new Map();
    sessionFlights.set(session, flights);
  }
  return flights;
}
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const reactionReadVersion = sha256("literal-species-v2:" + REACTION_PROMPT);
const routingVersion = "ocr-single-line-v3";
/** 输出撞上长度上限后的第二次读取：要求更短，避免同样的提示词再次写飞。 */
const TERSE_RETRY_PROMPT =
  "\n上次输出超过长度上限被截断。这次只输出最关键的要点：整段不超过 300 字，表格最多 20 行，图解只写节点、连线方向与可辨认的数据，禁止重复描述同一条路径。";
export interface VisualBlock {
  type: Exclude<ContentType, "native">;
  text: string;
  formula?: PdfFormula;
  /** Formula position within the recognition input, independent of the page. */
  formulaBox?: RegionBox;
  regionImage?: RegionImageRef;
  contextText?: string;
  textIndexes?: number[];
  /** Source geometry in the current rotated/cropped page viewport, independent of the image crop. */
  sourceBox?: RegionBox;
  anchorKind?: "ocr" | "region";
}
function describesEquation(block: VisualBlock) {
  if (block.type === "formula") return true;
  return (block.type === "figure" || block.type === "ocr") &&
    (/公式|方程式|反应式|算式|\b(?:equation|formula)\b/i.test(block.text) ||
     (/[₀-₉⁺⁻_^]/u.test(block.text) && /[+=⇌→]/u.test(block.text)));
}
export interface VisualPage {
  image?: PageImageRef;
  blocks: VisualBlock[];
  stats?: { textPages: number; regions: number; scanPages: number; fallbackPages: number };
}
export interface ParseContext extends ParseScope {
  layoutRoute?: (route: string) => void;
  analysisManifest?: (manifest: string) => void;
  deferTransientRetry?: boolean;
  taskId?: number;
  attempt?: number;
  modelAttempt?: (event: ModelAttemptEvent, verification?: boolean) => Promise<void>;
  sourceHash?: string;
  progress?: (counts: {
    pages: number;
    totalPages: number;
    regions: number;
    totalRegions: number | null;
  }) => Promise<unknown>;
  signal?: AbortSignal;
  beforeRequest?: () => void;
  failed?: (error: unknown) => void;
  discovered?: (count: number) => void | Promise<void>;
  completed?: () => Promise<void>;
  guard?: () => Promise<unknown>;
  stage?: (
    stage: "parsing" | "layout" | "ocr" | "vision",
    page: number,
    total: number | null,
  ) => Promise<unknown>;
}

@Injectable()
export class PdfVisualService {
  get concurrency(): number {
    return Number(this.config.get("VISION_CONCURRENCY") ?? 3);
  }
  private readonly analysis: PdfAnalysisClient;
  private readonly logger = new Logger(PdfVisualService.name);
  constructor(
    private readonly config: ConfigService,
    private readonly llm: LlmService,
    private readonly assets: PageAssetsService,
  ) {
    this.analysis = new PdfAnalysisClient(config);
  }

  private get imagePool() {
    const limit = this.concurrency;
    if (!imagePools.has(limit)) imagePools.set(limit, new VisionScheduler(limit));
    return imagePools.get(limit)!;
  }

  get enabled() {
    return this.config.get("VISION_ENABLED") !== false;
  }

  async parsedPages(scope: ParseContext): Promise<ParsedPageCache | undefined> {
    if (!this.config.get("PAGE_ASSETS_DIR") || !scope.sourceHash) return;
    const source = {
      source: scope.sourceHash,
      profile: this.profile(),
      analysisUrl: this.config.get("PDF_ANALYSIS_URL") || "http://127.0.0.1:8091",
    };
    const directory = (version: object) =>
      this.assets.directory(scope, sha256(JSON.stringify({ ...version, ...source })));
    const assetPath: ConstructorParameters<typeof ParsedPageCache>[1] = async (ref) => {
      if (
        ref.versionId !== scope.versionId ||
        !Number.isSafeInteger(ref.page) ||
        ref.page < 1 ||
        !/^[a-f0-9]{64}$/.test(ref.profile) ||
        ("regionId" in ref && !/^[a-f0-9]{24}$/.test(ref.regionId))
      )
        return;
      const file = "regionId" in ref ? `${ref.page}-${ref.regionId}.png` : `${ref.page}.png`;
      return join(this.assets.directory(scope, ref.profile), file);
    };
    const validateManifest = async (manifest: string) =>
      (await analysisHealth(this.analysis, scope)).manifest === manifest;
    const validatePreviousRouting = async (page: CachedPage) => {
      if (!page.regions) return true;
      const refs = new Map(page.document.blocks.flatMap(({ location }) => {
        const ref = location.regionImage;
        return ref ? [[ref.regionId, ref] as const] : [];
      }));
      // A route with no surviving blocks has no saved reference to identify it.
      if (refs.size < page.regions) return false;
      for (const ref of refs.values()) {
        const path = await assetPath(ref);
        if (!path) return false;
        try {
          const region = JSON.parse(await readFile(path.slice(0, -4) + ".json", "utf8"));
          if (!["ocr", "vision", "classify"].includes(region.recognition) ||
              (region.recognition === "classify" && region.routingVersion !== routingVersion))
            return false;
        } catch (error: any) {
          if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
          return false;
        }
      }
      return true;
    };
    const legacy = new ParsedPageCache(
      directory({ parser: "parsed-pages-v6-formula-object-bounds" }),
      assetPath,
      validateManifest,
    );
    const previous = new ParsedPageCache(
      directory({ parser: "parsed-pages-v7-reaction-evidence", reactionReadVersion }),
      assetPath,
      validateManifest,
    );
    return new ParsedPageCache(
      directory({ parser: "parsed-pages-v10-native-dedupe" }),
      assetPath,
      validateManifest,
      async (page) => {
        const currentReaction = await previous.read(page);
        if (currentReaction && await validatePreviousRouting(currentReaction)) return currentReaction;
        // v6 used the same layout and anchors. Re-run only the affected evidence.
        const hit = await legacy.read(page);
        if (hit && !hasUncertainFormula(hit) && await validatePreviousRouting(hit)) return hit;
      },
      reactionReadVersion,
      { version: routingVersion, validatePrevious: validatePreviousRouting },
    );
  }

  private profile(analysisProfile?: string) {
    return createHash("sha256")
      .update(
        JSON.stringify({
          parser: "pdf-adaptive-v4-formula-escalation",
          prompt: [PDF_VISION_PROMPT, FORMULA_FIELDS, FORMULA_VERIFICATION_PROMPT],
          scale: 2,
          maxPixels: 8000000,
          model: modelBinding(this.config, "vision").model,
          url: modelBinding(this.config, "vision").baseUrl,
          output: this.config.get("VISION_OUTPUT_TOKENS") || 8192,
          analysisProfile,
        }),
      )
      .digest("hex");
  }

  async page(
    document: any,
    page: any,
    native: string,
    scope: ParseContext,
    content?: any,
  ): Promise<VisualPage> {
    return withPdfPageRaster(document, page, scope, () =>
      this.analyzePage(document, page, native, scope, content),
    );
  }

  private async analyzePage(
    document: any,
    page: any,
    native: string,
    scope: ParseContext,
    content?: any,
  ): Promise<VisualPage> {
    // A caller without a session signal gets page-local singleflight only.
    if (!scope.signal) scope = { ...scope };
    const started = Date.now();
    await scope.guard?.();
    scope.beforeRequest?.();
    await scope.stage?.("layout", page.pageNumber, document.numPages);
    let layoutRoute: string | undefined;
    const regions = await locateAdaptiveRegions(
      document,
      page,
      native,
      content || (await localRendering.run(() => page.getTextContent(), scope.signal)),
      { ...scope, layoutRoute: (route) => { layoutRoute = route; } },
      this.analysis,
    );
    const layoutMs = Date.now() - started;
    this.logger.log(JSON.stringify({
      event: "pdf-page-route", taskId: scope.taskId, documentId: scope.documentId,
      versionId: scope.versionId, attempt: scope.attempt, page: page.pageNumber, layoutRoute, layoutMs,
      nativeCharacters: native.trim().length,
      regions: regions.map((r, index) => ({ region: index + 1, bbox: r.bbox, kind: r.kind,
        route: r.recognition, reason: r.routeReason ?? r.reason })),
    }));
    await scope.discovered?.(regions.length);
    const profile = this.profile(
      sha256(
        JSON.stringify({ profiles: [...new Set(regions.map((r) => r.analysisProfile))].sort() }),
      ),
    );
    const blocks = await this.recognizeRegions(document, page, native, scope, profile, regions);
    this.logger.log(
      JSON.stringify({
        event: "pdf-page-layout",
        mode: "adaptive",
        page: page.pageNumber,
        textOnly: regions.length === 0,
        regions: regions.length,
        ocrRegions: regions.filter((r) => r.recognition === "ocr").length,
        fullPages: regions.filter((r) => r.kind !== "region").length,
        fallbackReasons: regions.filter((r) => r.reason).map((r) => r.reason),
        layoutMs,
        elapsedMs: Date.now() - started,
      }),
    );
    return {
      blocks,
      stats: {
        textPages: regions.length ? 0 : 1,
        regions: regions.length,
        scanPages: regions.some((r) => r.kind === "scan") ? 1 : 0,
        fallbackPages: regions.some((r) => r.kind === "fallback") ? 1 : 0,
      },
    };
  }

  private async recognizeRegions(
    document: any,
    page: any,
    native: string,
    scope: ParseContext,
    profile: string,
    regions: PdfRegion[],
  ): Promise<VisualBlock[]> {
    const output: VisualBlock[][] = new Array(regions.length);
    let next = 0,
      failure: unknown;
    const worker = async () => {
      while (next < regions.length) {
        const index = next++;
        try {
          await scope.guard?.();
          scope.beforeRequest?.();
          output[index] = await this.region(
            document,
            page,
            native,
            scope,
            profile,
            regions[index],
            index + 1,
          );
        } catch (error) {
          markPdfFailure(error, page.pageNumber, index + 1);
          failure ||= error;
          scope.failed?.(error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, regions.length) }, worker));
    await scope.guard?.();
    if (failure) throw failure;
    return output.flat();
  }

  private async publish(path: string, value: string | Buffer) {
    const temp = path + "." + randomUUID() + ".tmp";
    await writeFile(temp, value);
    await rename(temp, path);
  }

  private async sharedRecognition(
    path: string,
    scope: ParseContext,
    produce: () => Promise<VisualBlock[]>,
    validate: (raw: unknown) => VisualBlock[],
    previousPath?: string,
  ): Promise<VisualBlock[]> {
    await scope.guard?.();
    scope.signal?.throwIfAborted();
    try {
      const hit = validate(JSON.parse(await readFile(path, "utf8")));
      await scope.guard?.();
      scope.signal?.throwIfAborted();
      this.logger.log(
        JSON.stringify({ event: "pdf-recognition-cache", recognition: "vision", cacheHit: true }),
      );
      return hit;
    } catch (error: any) {
      if (scope.signal?.aborted) throw scope.signal.reason;
      if (
        !(error instanceof VisionOutputError) &&
        error.code !== "ENOENT" &&
        !(error instanceof SyntaxError)
      )
        throw error;
    }
    const recognitionFlights = flightsFor(scope);
    let flight = recognitionFlights.get(path);
    if (!flight) {
      flight = (async () => {
        let previous: VisualBlock[] | undefined;
        if (previousPath) {
          try {
            const cached = validate(JSON.parse(await readFile(previousPath, "utf8")));
            if (!cached.some((block) => block.type === "formula" && block.formula?.status !== "verified"))
              previous = cached;
          } catch (error: any) {
            if (
              error.code !== "ENOENT" &&
              !(error instanceof SyntaxError || error instanceof VisionOutputError)
            )
              throw error;
          }
        }
        const value = previous ?? (await produce());
        await scope.guard?.();
        scope.signal?.throwIfAborted();
        await this.publish(path, JSON.stringify(value));
        if (previous)
          this.logger.log(JSON.stringify({
            event: "pdf-recognition-cache", recognition: "vision", cacheHit: true, previousProfile: true,
          }));
        return value;
      })();
      recognitionFlights.set(path, flight);
      void flight
        .finally(() => {
          if (recognitionFlights.get(path) === flight) recognitionFlights.delete(path);
        })
        .catch(() => {});
    }
    const value = await flight;
    await scope.guard?.();
    scope.signal?.throwIfAborted();
    return value;
  }

  private async ocr(
    bytes: Buffer,
    directory: string,
    manifest: string,
    scope: ParseContext,
    classify: boolean,
  ): Promise<OcrResult> {
    const imageHash = sha256(bytes);
    const resultPath = (ocrManifest: string) =>
      join(
        directory,
        "ocr-" +
          sha256(JSON.stringify({ image: imageHash, manifest: ocrManifest, classify, ...(classify && { routingVersion }) })) +
          ".json",
      );
    await scope.guard?.();
    scope.signal?.throwIfAborted();
    let hit: OcrResult | undefined;
    try {
      const raw = JSON.parse(await readFile(resultPath(manifest), "utf8"));
      try {
        const valid = validateOcr(raw);
        if (
          valid.manifest === manifest &&
          raw.imageSha256 === imageHash &&
          (!classify || valid.textOnly !== undefined)
        )
          hit = valid;
      } catch {
        /* Invalid cache is a miss, never an OCR transport fallback. */
      }
    } catch (error: any) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    if (hit) {
      await scope.guard?.();
      scope.signal?.throwIfAborted();
      this.logger.log(
        JSON.stringify({
          event: "pdf-recognition-cache",
          recognition: "ocr",
          cacheHit: true,
          imageBytes: bytes.length,
        }),
      );
      return hit;
    }
    // The flight identity uses the health bundle only until the service tells
    // us its OCR manifest. Persisted OCR keys use exactly OCR manifest + pixels.
    const flightKey =
      directory + "/ocr-flight-" + sha256(JSON.stringify({ image: imageHash, manifest, classify }));
    const recognitionFlights = flightsFor(scope);
    let flight = recognitionFlights.get(flightKey);
    if (!flight) {
      flight = (async () => {
        await scope.guard?.();
        scope.beforeRequest?.();
        const started = Date.now();
        const result = await this.analysis.ocr(bytes, scope.signal, classify);
        verifyAnalysisManifest(result, manifest);
        this.logger.log(
          JSON.stringify({
            event: "pdf-ocr-request",
            imageBytes: bytes.length,
            elapsedMs: Date.now() - started,
            blocks: result.blocks.length,
            manifest: result.manifest,
          }),
        );
        await scope.guard?.();
        scope.signal?.throwIfAborted();
        await this.publish(
          resultPath(result.manifest),
          JSON.stringify({ ...result, imageSha256: imageHash }),
        );
        return result;
      })();
      recognitionFlights.set(flightKey, flight);
      void flight
        .finally(() => {
          if (recognitionFlights.get(flightKey) === flight) recognitionFlights.delete(flightKey);
        })
        .catch(() => {});
    }
    const result = await flight;
    await scope.guard?.();
    scope.signal?.throwIfAborted();
    return result;
  }

  private vision(bytes: Buffer, region: PdfRegion, page: number, index: number, scope: ParseContext, verification?: boolean): Promise<VisualBlock[]>;
  private vision(bytes: Buffer, region: PdfRegion, page: number, index: number, scope: ParseContext, verification: "reaction"): Promise<ReturnType<typeof parseReaction>>;
  private async vision(
    bytes: Buffer,
    region: PdfRegion,
    page: number,
    index: number,
    scope: ParseContext,
    verification: boolean | "reaction" = false,
  ): Promise<VisualBlock[] | ReturnType<typeof parseReaction>> {
    const pool = visionPool(this.concurrency);
    // Some vision endpoints reject narrow equation strips. Resize without padding
    // so all normalized coordinates still refer to the original PDF crop.
    const pngHeader = bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.toString("ascii", 12, 16) === "IHDR";
    const width = pngHeader ? bytes.readUInt32BE(16) : 0;
    const height = pngHeader ? bytes.readUInt32BE(20) : 0;
    if (width && height && Math.min(width, height) < 32) {
      const scale = Math.min(32 / Math.min(width, height), 4096 / Math.max(width, height));
      bytes = await sharp(bytes).resize(Math.max(32, Math.ceil(width * scale)),
        Math.max(32, Math.ceil(height * scale)), { fit: "fill" }).png().toBuffer();
    }
    const queued = Date.now();
    const deadline = new AbortController();
    const budgetMs = Number(this.config.get("VISION_TIMEOUT_MS") || 180000);
    const timer = setTimeout(
      () =>
        deadline.abort(new Error(`视觉解析超时：总时限已到（${budgetMs}ms，含重试与格式修复）`)),
      budgetMs,
    );
    timer.unref();
    const signal = scope.signal
      ? AbortSignal.any([scope.signal, deadline.signal])
      : deadline.signal;
    try {
      const request = async (repair = false, field?: string, terse = false) => {
        signal.throwIfAborted();
        await scope.guard?.();
        scope.beforeRequest?.();
        const enqueueAt = Date.now();
        const release = await pool.acquire(signal, scope.beforeRequest);
        const acquiredAt = Date.now();
        const queueMs = acquiredAt - enqueueAt;
        const requestMs = Math.min(
          Number(this.config.get("VISION_REQUEST_TIMEOUT_MS") || 60000),
          Math.max(1, budgetMs - (acquiredAt - queued)),
        );
        const requestDeadline = AbortSignal.timeout(requestMs);
        const requestSignal = AbortSignal.any([signal, requestDeadline]);
        const requestId = randomUUID();
        try {
          signal.throwIfAborted();
          scope.beforeRequest?.();
          pool.requests++;
          pool.requestPeak = Math.max(pool.requestPeak, pool.requests);
          const started = Date.now();
          let status = "error";
          let timedOut = false;
          this.logger.log(
            JSON.stringify({
              event: "pdf-vision-request-start",
              taskId: scope.taskId,
              documentId: scope.documentId,
              attempt: scope.attempt,
              requestId,
              page,
              region: index,
              repair,
              queueMs,
              requestTimeoutMs: requestMs,
              remainingMs: Math.max(0, budgetMs - (started - queued)),
            }),
          );
          try {
            const result = await this.llm.complete(
              verification === "reaction" ? REACTION_PROMPT : verification
                ? FORMULA_VERIFICATION_PROMPT
                : PDF_VISION_PROMPT +
                    "\n" +
                    FORMULA_FIELDS +
                    (region.imageObjectBox ? "\n若整张图片是一条算式或反应式，直接转写为一个 formula 块，保留箭头标注和两端的符号。" : "") +
                    (region.formula ? "\n该区域由版面模型识别为公式，请重点核对符号。" : "") +
                    (repair ? "\n上次输出格式校验失败" + (field ? "，失败字段为 " + field : "") +
                      "。请只返回 {\"blocks\":[...]}。每个文字、表格或图解块的 text 都必须是单个 JSON 字符串，表格用 Markdown 表格字符串。" : "") +
                    (terse ? TERSE_RETRY_PROMPT : "") +
                    "\n当前输入：局部图片或图表，勿推测裁剪外的内容。\n附近原生文字（只作为上下文，不要重复输出）：\n" +
                    region.context,
              undefined,
              [
                {
                  label: `第${page}页`,
                  dataUrl: "data:image/png;base64," + bytes.toString("base64"),
                },
              ],
              requestSignal,
              {
                json: true,
                timeoutMs: requestMs,
                onAttempt: async (event) => {
                  await scope.modelAttempt?.(event, !!verification);
                  if (event.phase === "end")
                    this.logger.log(
                      JSON.stringify({
                        event: "pdf-vision-usage",
                        taskId: scope.taskId,
                        documentId: scope.documentId,
                        attempt: scope.attempt,
                        requestId,
                        page,
                        region: index,
                        status: event.status,
                        elapsedMs: event.elapsedMs,
                        usage: event.usage ?? null,
                      }),
                    );
                },
              },
            );
            requestSignal.throwIfAborted();
            status = "success";
            return { raw: result, requestId, repair, queueMs, elapsedMs: Date.now() - started };
          } catch (error) {
            signal.throwIfAborted();
            if (requestDeadline.aborted) {
              timedOut = true;
              const timeout = new Error(`视觉请求单次超时（${requestMs}ms）`);
              timeout.name = "TimeoutError";
              throw timeout;
            }
            pool.cooldown(error);
            throw error;
          } finally {
            pool.requests--;
            this.logger.log(
              JSON.stringify({
                event: "pdf-vision-request",
                taskId: scope.taskId,
                documentId: scope.documentId,
                attempt: scope.attempt,
                requestId,
                mode: "adaptive",
                page,
                region: index,
                repair,
                status,
                queueMs,
                requestTimeoutMs: requestMs,
                timedOut,
                imageBytes: bytes.length,
                elapsedMs: Date.now() - started,
                concurrency: this.concurrency,
                peakConcurrency: pool.requestPeak,
              }),
            );
          }
        } finally {
          release();
        }
      };
      const decode = ({ raw, ...requestInfo }: Awaited<ReturnType<typeof request>>) => {
        signal.throwIfAborted();
        try {
          let json: unknown;
          try {
            json = JSON.parse(
              raw
                .trim()
                .replace(/^```(?:json)?\s*/i, "")
                .replace(/\s*```$/, ""),
            );
          } catch {
            throw new VisionOutputError("视觉解析格式错误：模型返回的 JSON 无法解析", "$", "invalid_json");
          }
          if (verification === "reaction") return parseReaction(json);
          return decodeVisualBlocks(json);
        } catch (error) {
          this.logger.warn(
            JSON.stringify({
              event: "pdf-vision-output-invalid",
              taskId: scope.taskId,
              documentId: scope.documentId,
              versionId: scope.versionId,
              attempt: scope.attempt,
              ...requestInfo,
              page,
              region: index,
              verification,
              reason: error instanceof VisionOutputError ? error.message : "视觉结果校验失败",
              field: error instanceof VisionOutputError ? error.field : undefined,
              received: error instanceof VisionOutputError ? error.received : undefined,
              outputLength: raw.length,
              outputSha256: sha256(raw),
            }),
          );
          throw error;
        }
      };
      if (verification) {
        // Exactly one independent read per formula; malformed output cannot verify it.
        try {
          return decode(await request());
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof VisionOutputError || error instanceof ModelOutputError) return verification === "reaction" ? undefined : [];
          throw error;
        }
      }
      try {
        let raw: Awaited<ReturnType<typeof request>>;
        try {
          raw = await request();
        } catch (error) {
          signal.throwIfAborted();
          if (!isTransientRequestError(error) && Number((error as any)?.status) !== 429)
            throw error;
          if (scope.deferTransientRetry) throw error;
          await pause(350, undefined, { signal });
          raw = await request();
        }
        return decode(raw);
      } catch (error) {
        signal.throwIfAborted();
        // 输出被长度上限截断时，换更短的指令再读一次；仍截断就抛出，避免无限重试。
        if (error instanceof ModelOutputError && error.reason === "length" && !verification)
          return decode(await request(false, undefined, true));
        if (!(error instanceof VisionOutputError || error instanceof ModelOutputError)) throw error;
        return decode(await request(true, error instanceof VisionOutputError ? error.field : undefined));
      }
    } catch (error) {
      if (signal.aborted) error = signal.reason;
      if (!scope.signal?.aborted) {
        markPdfFailure(error, page, index);
        scope.failed?.(error);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async region(
    document: any,
    page: any,
    native: string,
    scope: ParseContext,
    profile: string,
    region: PdfRegion,
    index: number,
  ): Promise<VisualBlock[]> {
    const started = Date.now();
    const regionId = sha256(JSON.stringify({ bbox: region.bbox, kind: region.kind })).slice(0, 24);
    const image: RegionImageRef = {
      versionId: scope.versionId,
      page: page.pageNumber,
      profile,
      regionId,
      bbox: region.bbox,
      kind: region.kind,
    };
    const trace = {
      taskId: scope.taskId, attempt: scope.attempt, documentId: scope.documentId,
      versionId: scope.versionId, page: page.pageNumber, region: index,
      regionId, bbox: region.bbox, initialRoute: region.recognition,
    };
    const path = this.assets.directory(scope, profile),
      stem = `${page.pageNumber}-${regionId}`;
    const local = region.recognition === "ocr" || region.recognition === "classify";
    if (local) {
      await scope.guard?.();
      scope.beforeRequest?.();
    }
    const manifest = local
      ? (await analysisHealth(this.analysis, scope)).manifest
      : region.analysisProfile || profile;
    const enrich = (blocks: VisualBlock[]) =>
      blocks.map((b) => ({
        ...b,
        regionImage: image,
        contextText: region.context,
        textIndexes: region.textIndexes,
      }));
    await scope.guard?.();
    scope.signal?.throwIfAborted();
    if (region.nativeTable) {
      await scope.completed?.();
      this.logger.log(
        JSON.stringify({ event: "pdf-native-table", page: page.pageNumber, regionId }),
      );
      // There is no rendered image asset for this deterministic native table.
      return [
        {
          type: "table",
          text: region.nativeTable,
          sourceBox: [...region.bbox] as RegionBox,
          anchorKind: "region",
          contextText: region.context,
          textIndexes: region.textIndexes,
        },
      ];
    }
    let cachedBlocks: VisualBlock[] | undefined;
    let cachedRoute: string | undefined;
    try {
      const cached = JSON.parse(await readFile(join(path, stem + ".json"), "utf8"));
      if (
        cached &&
        typeof cached === "object" &&
        cached.geometryVersion === 1 &&
        (cached.reactionReadVersion === reactionReadVersion || !cached.blocks?.some((b: VisualBlock) => b.formula?.status === "uncertain")) &&
        (!(region.imageObjectBox || region.formula) ||
          !cached.blocks?.some(describesEquation) ||
          cached.formulaGeometryVersion === 4) &&
        cached.nativeHash === sha256(native) &&
        cached.contextHash === sha256(region.context) &&
        cached.manifest === manifest &&
        cached.recognition === region.recognition &&
        (region.recognition !== "classify" || cached.routingVersion === routingVersion) &&
        (await verifyCachedPdfImage(
          join(path, stem + ".png"),
          cached.imageBytes,
          cached.imageSha256,
          scope,
        ))
      ) {
        cachedBlocks = parseVisualBlocks(cached, true);
        cachedRoute = cached.route;
      }
    } catch (error: any) {
      if (error.code && error.code !== "ENOENT") throw error;
      if (!error.code && !(error instanceof SyntaxError) && !(error instanceof VisionOutputError))
        throw error;
    }
    if (cachedBlocks) {
      await scope.guard?.();
      scope.signal?.throwIfAborted();
      await scope.completed?.();
      this.logger.log(
        JSON.stringify({
          event: "pdf-region",
          ...trace,
          mode: "adaptive",
          page: page.pageNumber,
          regionId,
          recognition: region.recognition,
          ...(region.recognition === "classify" && { routingVersion }),
          cacheHit: true,
          route: cachedRoute,
          outputTypes: cachedBlocks.map((block) => block.type),
          elapsedMs: Date.now() - started,
        }),
      );
      return enrich(cachedBlocks);
    }
    // A separate, bounded image permit covers render + OCR/vision. OCR never
    // consumes a vision request slot, and disk hits consume neither permit.
    const queued = Date.now();
    const release = await this.imagePool.acquire(scope.signal, scope.beforeRequest);
    const queueMs = Date.now() - queued;
    try {
      await scope.guard?.();
      scope.beforeRequest?.();
      await mkdir(path, { recursive: true });
      const bytes = await renderPdfRegion(document, page, region, scope);
      const imageHash = sha256(bytes);
      // Recognition cache is scoped to user/document/version, independently of
      // the citation/render profile, so layout changes cannot prevent OCR reuse.
      const recognitionPath = join(
        this.assets.directory(scope, sha256("pdf-adaptive-recognition-v1")),
        "recognition",
      );
      await mkdir(recognitionPath, { recursive: true });
      const vision = async (input: Buffer, target: PdfRegion) => {
        const [left, top, right, bottom] = target.bbox;
        const toPage = (box: RegionBox): RegionBox => [
          left + box[0] * (right - left),
          top + box[1] * (bottom - top),
          left + box[2] * (right - left),
          top + box[3] * (bottom - top),
        ];
        const ink = target.imageObjectBox ?? target.inkBox;
        const fallbackBox: RegionBox =
          ink && ink[0] >= left && ink[1] >= top && ink[2] <= right && ink[3] <= bottom
            ? [
                (ink[0] - left) / (right - left),
                (ink[1] - top) / (bottom - top),
                (ink[2] - left) / (right - left),
                (ink[3] - top) / (bottom - top),
              ]
            : [0, 0, 1, 1];
        const recognitionInput = {
          image: sha256(input),
          context: target.context,
          formula: target.formula || false,
          fallbackBox,
        };
        const recognitionProfile = {
          ...((target.imageObjectBox || target.formula) && { formulaGeometryVersion: 4 }),
          profile: this.profile(target.analysisProfile || manifest),
        };
        const cachePath = (version: object = {}) => {
          const key = sha256(JSON.stringify({ ...recognitionInput, ...version, ...recognitionProfile }));
          return join(recognitionPath, `vision-${key}.json`);
        };
        const recognized = await this.sharedRecognition(
          cachePath({ reactionReadVersion }),
          scope,
          async () => {
            await scope.stage?.("vision", page.pageNumber, document.numPages);
            let first = await this.vision(input, target, page.pageNumber, index, scope);
            // 普通文字/图解块里出现了公式时，parseVisualBlocks 会把它降级成"无法辨认"的占位块。
            // 这类区域同样值得走一次公式专用读取 + 独立核验，而不是直接丢弃。
            const unverifiedFormulaOnly =
              first.length === 1 && first[0].type === "formula" && !first[0].formula?.latex;
            if ((target.formula || unverifiedFormulaOnly ||
                 (target.imageObjectBox && first.length === 1 && describesEquation(first[0]))) &&
                !first.some(b => b.type === "formula" && b.formula?.latex)) {
              const focus = { ...target, bbox: toPage(fallbackBox), context: "" };
              const pixels = await renderPdfRegion(document, page, focus, scope);
              const read = await this.vision(pixels, focus, page.pageNumber, index, scope, true);
              first = [read.length === 1 && read[0].type === "formula" ? read[0] : uncertainFormula()];
            }
            if (target.formula && !first.some((b) => b.type === "formula"))
              first.splice(0, first.length, uncertainFormula());
            const result: VisualBlock[] = [];
            for (const block of first) {
              if (block.type !== "formula") {
                result.push(block);
                continue;
              }
              // A formula occupying its own PDF image already has an exact source
              // rectangle. A model bbox is useful only inside a composite figure.
              const standalone = first.length === 1 && (target.imageObjectBox || target.formula);
              const box = standalone ? fallbackBox : block.formulaBox ?? fallbackBox;
              // 核验必须看与首读完全相同的像素：模型给的 bbox 偶尔只框住公式的一部分，
              // 用它再裁一次会把上下标/电荷切掉，导致两次读取必然不一致。
              const focus = { ...target, bbox: toPage(fallbackBox), context: "", scaleLimit: undefined };
              const crop = await renderPdfRegion(document, page, focus, scope);
              const second = await this.vision(crop, focus, page.pageNumber, index, scope, true);
              let checked = verifiedFormula(block, second.length === 1 ? second[0] : undefined);
              // 核验这次没给出可用公式（空结果或 clear=false）时再独立读一次：
              // 模型偶发"看不清"不该直接判死，两次都读不出来才判无法可靠辨认。
              const usable = second.length === 1 && !!second[0].formula?.latex;
              if (!usable && !!block.formula?.latex && checked.formula?.status !== "verified") {
                const again = await this.vision(crop, focus, page.pageNumber, index, scope, true);
                if (again.length === 1) checked = verifiedFormula(block, again[0]);
              }
              if (standalone && checked.formula?.status === "uncertain") {
                const a = await this.vision(crop, focus, page.pageNumber, index, scope, "reaction");
                if (a) {
                  const b = await this.vision(crop, focus, page.pageNumber, index, scope, "reaction");
                  checked = agreeReaction(a, b) ?? checked;
                }
              }
              result.push({ ...checked, formulaBox: box });
            }
            return result;
          },
          (raw) => parseVisualBlocks({ blocks: raw }, false, true),
          cachePath(),
        );
        // Recognition caches contain only model output: identical pixels may be used
        // on another page or crop. Attach the current target after cache lookup.
        return recognized.map((block) => ({
          ...block,
          sourceBox: block.formulaBox ? toPage(block.formulaBox) : ([...target.bbox] as RegionBox),
          anchorKind: "region" as const,
        }));
      };
      let parsed: VisualBlock[];
      let route = region.recognition === "vision" ? "vision" : "ocr";
      let reason = region.routeReason ?? region.reason;
      let detectedBoxes: number | undefined;
      let recognizedBoxes: number | undefined;
      let textOnly: boolean | undefined;
      let fallbackCrops = 0;
      let ocrMs: number | undefined;
      if (local) {
        await scope.stage?.("ocr", page.pageNumber, document.numPages);
        const ocrStarted = Date.now();
        const result = await this.ocr(
          bytes,
          recognitionPath,
          manifest,
          scope,
          region.recognition === "classify",
        );
        ocrMs = Date.now() - ocrStarted;
        detectedBoxes = result.detectedBoxes?.length;
        recognizedBoxes = result.blocks.length;
        textOnly = result.textOnly;
        if (result.textOnly === false || result.blocks.some((b) => looksLikeFormula(b.text))) {
          route = "vision";
          reason = result.textOnly === false
            ? result.classificationReason ?? "classifier_rejected_prose"
            : "formula_in_ocr";
          this.logger.log(JSON.stringify({ event: "pdf-region-escalated", ...trace, route, reason, textOnly, detectedBoxes, recognizedBoxes }));
          parsed = await vision(bytes, region);
          // 只有被判定为非正文的裁剪才回退：公式升级走视觉核验，OCR 文本可能把公式读错。
          if (result.textOnly === false && !parsed.length) {
            // 视觉提示词要求“只补充原生文字未覆盖的内容”，纯文字裁剪可能返回空。
            // 保留本地 OCR 文本，避免整个区域从索引中消失。
            const fallback = ocrCoverage(
              await this.ocr(bytes, recognitionPath, manifest, scope, false),
              region,
            );
            if (fallback.blocks.length) {
              parsed = fallback.blocks;
              route = "ocr_after_empty_vision";
              recognizedBoxes = fallback.blocks.length;
            }
            this.logger.log(
              JSON.stringify({
                event: "pdf-region-vision-empty",
                ...trace,
                blocks: fallback.blocks.length,
                recovered: fallback.blocks.length > 0,
              }),
            );
          }
        } else {
          reason = result.classificationReason ?? reason;
          const coverage = ocrCoverage(result, region);
          parsed = coverage.blocks;
          fallbackCrops = coverage.missing.length;
          if (fallbackCrops) route = "ocr_with_visual_fallback";
          for (const box of coverage.missing) {
            const target = {
              ...region,
              bbox: box,
              recognition: "vision" as const,
              reason: "ocr-quality-fallback",
            };
            this.logger.log(
              JSON.stringify({ event: "ocr-quality-fallback", ...trace, fallbackBbox: box, detectedBoxes, recognizedBoxes }),
            );
            if (box === region.bbox) parsed.push(...(await vision(bytes, target)));
            else {
              const releaseFallback = await fallbackImageSlot.acquire(
                scope.signal,
                scope.beforeRequest,
              );
              try {
                const cropped = await renderPdfRegion(document, page, target, scope);
                parsed.push(...(await vision(cropped, target)));
              } finally {
                releaseFallback();
              }
            }
          }
        }
      } else parsed = await vision(bytes, region);
      const blocks = deduplicateVisualBlocks(parsed, native);
      await scope.guard?.();
      await this.publish(join(path, stem + ".png"), bytes);
      await this.publish(
        join(path, stem + ".json"),
        JSON.stringify({
          geometryVersion: 1,
          // 解析管线版本：改公式核验逻辑时递增，既让旧缓存失效，也便于确认线上跑的是哪一版。
          visionPipeline: 2,
          reactionReadVersion,
          formulaGeometryVersion: 4,
          blocks,
          image,
          nativeHash: sha256(native),
          contextHash: sha256(region.context),
          imageBytes: bytes.length,
          imageSha256: imageHash,
          manifest,
          recognition: region.recognition,
          ...(region.recognition === "classify" && { routingVersion }),
          route,
          reason,
        }),
      );
      await scope.completed?.();
      const base = page.getViewport({ scale: 1 });
      const width = base.width * (region.bbox[2] - region.bbox[0]),
        height = base.height * (region.bbox[3] - region.bbox[1]);
      const scale = pdfRegionScale(width, height, region.scaleLimit);
      this.logger.log(
        JSON.stringify({
          event: "pdf-region",
          ...trace,
          mode: "adaptive",
          page: page.pageNumber,
          regionId,
          recognition: region.recognition,
          kind: region.kind,
          cacheHit: false,
          route,
          reason,
          textOnly,
          detectedBoxes,
          recognizedBoxes,
          ocrMs,
          fallbackCrops,
          outputTypes: blocks.map(block => block.type),
          imagePixels: Math.ceil(width * scale) * Math.ceil(height * scale),
          imageBytes: bytes.length,
          queueMs,
          elapsedMs: Date.now() - started,
          concurrency: this.concurrency,
        }),
      );
      return enrich(blocks);
    } catch (error) {
      scope.failed?.(error);
      throw error;
    } finally {
      release();
    }
  }
}
