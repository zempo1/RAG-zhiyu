import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LlmService } from "../../llm/llm.service";
import { modelBinding } from "../../model-settings/runtime/model-runtime";
import { DoclingParseResult } from "./docling.client";
import { ParseContext } from "./parse-context";
import {
  PdfVisionRenderer,
  VisionPageRenderer,
  imageInkRatio,
  resizePngForVision,
} from "./pdf/vision/pdf-vision-renderer";
import { visionPool } from "./pdf/vision/vision-scheduler";
import { planVisionFallback } from "./vision-fallback.plan";
import { visionPrompt } from "./vision-fallback.prompt";
import {
  VisionCandidate,
  VisionEnrichment,
  VisionFallbackOptions,
} from "./vision-fallback.types";
import { RegionBox } from "./parsed-document";

class VisionFallbackDisabledError extends Error {}

@Injectable()
export class VisionFallbackService {
  private readonly logger = new Logger(VisionFallbackService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly llm: LlmService,
    private readonly renderer: PdfVisionRenderer,
  ) {}

  private enabled(name: string, fallback = true): boolean {
    const value = this.config.get(name);
    if (value === undefined) return fallback;
    return value !== false && value !== "false";
  }

  private options(): VisionFallbackOptions {
    return {
      minPageTextChars: Number(this.config.get("VISION_FALLBACK_MIN_PAGE_TEXT_CHARS") ?? 30),
      minPageInkRatio: Number(this.config.get("VISION_FALLBACK_MIN_PAGE_INK_RATIO") ?? 0.005),
      minPictureTextChars: Number(this.config.get("VISION_FALLBACK_MIN_PICTURE_TEXT_CHARS") ?? 4),
      minPictureAreaRatio: Number(this.config.get("VISION_FALLBACK_MIN_PICTURE_AREA_RATIO") ?? 0.02),
      repeatedPictureMinPages: Number(
        this.config.get("VISION_FALLBACK_REPEATED_PICTURE_MIN_PAGES") ?? 2,
      ),
      repeatedTextMinPages: Number(this.config.get("VISION_FALLBACK_REPEATED_TEXT_MIN_PAGES") ?? 3),
      repeatedTextMaxChars: Number(
        this.config.get("VISION_FALLBACK_REPEATED_TEXT_MAX_CHARS") ?? 100,
      ),
    };
  }

  async enrich(
    result: DoclingParseResult,
    input: {
      bytes: Uint8Array;
      context?: ParseContext;
      filename?: string;
      budget?: { calls: number };
    },
  ): Promise<VisionEnrichment[]> {
    const started = Date.now();
    const context = input.context;
    if (!this.enabled("VISION_ENABLED") || !this.enabled("VISION_FALLBACK_ENABLED")) {
      this.logger.log(JSON.stringify({ event: "vision-fallback-skip", reason: "disabled" }));
      return [];
    }
    const binding = modelBinding(this.config, "vision");
    if (!binding.apiKey) {
      this.logger.log(JSON.stringify({ event: "vision-fallback-skip", reason: "no-credentials" }));
      return [];
    }
    const candidates = planVisionFallback(result.document, result.pages, this.options());
    if (!candidates.length) return [];

    const maxCalls = Number(
      this.config.get("VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT") ?? 50,
    );
    const maxImageSide = Number(this.config.get("VISION_FALLBACK_MAX_IMAGE_SIDE") ?? 1600);
    const maxOutputChars = Number(this.config.get("VISION_FALLBACK_MAX_OUTPUT_CHARS") ?? 4000);
    const minPageInkRatio = Number(
      this.config.get("VISION_FALLBACK_MIN_PAGE_INK_RATIO") ?? 0.005,
    );
    const cacheDir = String(
      this.config.get("VISION_FALLBACK_CACHE_DIR") || ".data/vision-fallback",
    );
    const promptVersion = String(
      this.config.get("VISION_FALLBACK_PROMPT_VERSION") || "vision-fallback-v1",
    );
    const modelIdentity = JSON.stringify({
      provider: binding.provider,
      baseUrl: binding.baseUrl,
      model: binding.model,
    });
    const concurrency = Math.max(1, Number(this.config.get("VISION_CONCURRENCY") ?? 3));
    const scheduler = visionPool(concurrency);
    const check = async () => {
      await context?.guard?.();
      context?.signal?.throwIfAborted();
    };

    await check();
    const reportProgress = async (completed: number) => {
      try {
        await context?.stage?.("vision", completed, candidates.length);
      } catch (error) {
        try {
          await check();
        } catch (guardError) {
          throw guardError;
        }
        this.logger.warn(
          JSON.stringify({
            event: "vision-fallback-stage-failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    };
    await reportProgress(0);
    let pdf: VisionPageRenderer;
    try {
      pdf = await this.renderer.open(input.bytes, {
        signal: context?.signal,
        guard: context?.guard,
      });
    } catch (error) {
      try {
        await check();
      } catch (guardError) {
        throw guardError;
      }
      this.logger.warn(
        JSON.stringify({
          event: "vision-fallback-failure",
          reason: "open",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return [];
    }
    const usedBefore = input.budget?.calls ?? 0;
    let calls = usedBefore;
    let done = 0;
    let cacheHits = 0;
    let failures = 0;
    let skipped = 0;
    let disabled = false;
    const results: VisionEnrichment[] = [];
    const pending = new Set<Promise<void>>();
    let stopError: unknown;
    const reportStage = async () => {
      done++;
      await reportProgress(done);
    };
    const cachePathFor = (image: Buffer, kind: string) => {
      const imageHash = createHash("sha256").update(image).digest("hex");
      const composite = JSON.stringify({
        imageHash,
        model: modelIdentity,
        promptVersion,
        kind,
      });
      return join(cacheDir, `${createHash("sha256").update(composite).digest("hex")}.json`);
    };
    const handleModelJob = async (candidate: VisionCandidate, image: Buffer) => {
      const cachePath = cachePathFor(image, candidate.kind);
      const label =
        candidate.kind === "page"
          ? `第${candidate.page}页`
          : `第${candidate.page}页 ${candidate.kind}`;
      let text: string;
      try {
        text = await scheduler.run(async () => {
          await check();
          if (disabled) throw new VisionFallbackDisabledError();
          context?.beforeRequest?.();
          return this.llm.complete(
            visionPrompt(candidate.kind),
            undefined,
            [
              {
                label,
                dataUrl: `data:image/png;base64,${image.toString("base64")}`,
              },
            ],
            context?.signal,
            {
              onAttempt: async (event) => {
                await context?.modelAttempt?.(event, false);
              },
            },
          );
        }, context?.signal);
        await check();
      } catch (error) {
        try {
          await check();
        } catch (guardError) {
          throw guardError;
        }
        if (error instanceof VisionFallbackDisabledError) {
          skipped++;
          return;
        }
        scheduler.cooldown(error);
        failures++;
        if (this.isAuthError(error)) {
          disabled = true;
          this.logger.warn(
            JSON.stringify({
              event: "vision-fallback-skip",
              reason: "auth",
              page: candidate.page,
            }),
          );
        } else {
          this.logger.warn(
            JSON.stringify({
              event: "vision-fallback-failure",
              reason: "model",
              page: candidate.page,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        }
        return;
      }
      const trimmed = String(text || "").trim().slice(0, maxOutputChars);
      if (!trimmed) {
        failures++;
        this.logger.warn(
          JSON.stringify({
            event: "vision-fallback-failure",
            reason: "empty",
            page: candidate.page,
          }),
        );
        return;
      }
      try {
        await mkdir(cacheDir, { recursive: true });
        const temporary = cachePath + "." + randomUUID() + ".tmp";
        try {
          await writeFile(
            temporary,
            JSON.stringify({
              text: trimmed,
              model: modelIdentity,
              promptVersion,
              createdAt: new Date().toISOString(),
            }),
          );
          await rename(temporary, cachePath);
        } finally {
          await unlink(temporary).catch(() => {});
        }
      } catch (error) {
        this.logger.warn(
          JSON.stringify({
            event: "vision-fallback-cache-write-failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
      results.push({
        page: candidate.page,
        bbox: candidate.bbox,
        kind: candidate.kind,
        targetRef: candidate.selfRef,
        text: trimmed,
      });
    };
    const launch = (candidate: VisionCandidate, image: Buffer) => {
      const job = (async () => {
        try {
          await handleModelJob(candidate, image);
        } finally {
          await reportStage();
        }
      })();
      pending.add(job);
      void job.then(
        () => pending.delete(job),
        () => pending.delete(job),
      );
    };

    try {
      for (const candidate of candidates) {
        if (stopError) break;
        if (disabled) {
          skipped++;
          await reportStage();
          continue;
        }
        await check();
        if (calls >= maxCalls) {
          skipped++;
          this.logger.log(
            JSON.stringify({ event: "vision-fallback-skip", reason: "limit", page: candidate.page }),
          );
          await reportStage();
          continue;
        }
        while (pending.size >= concurrency) {
          try {
            await Promise.race(pending);
          } catch (error) {
            stopError = error;
            break;
          }
        }
        if (stopError) break;
        if (disabled) {
          skipped++;
          await reportStage();
          continue;
        }
        if (calls >= maxCalls) {
          skipped++;
          this.logger.log(
            JSON.stringify({ event: "vision-fallback-skip", reason: "limit", page: candidate.page }),
          );
          await reportStage();
          continue;
        }
        let image: Buffer;
        try {
          const bbox: RegionBox = candidate.kind === "page" ? [0, 0, 1, 1] : candidate.bbox;
          const raw = await pdf.render(candidate.page, bbox);
          image = await resizePngForVision(raw, maxImageSide);
          if (candidate.kind === "page" && (await imageInkRatio(image)) < minPageInkRatio) {
            skipped++;
            this.logger.log(
              JSON.stringify({
                event: "vision-fallback-skip",
                reason: "blank-page",
                page: candidate.page,
              }),
            );
            await reportStage();
            continue;
          }
        } catch (error) {
          try {
            await check();
          } catch (guardError) {
            throw guardError;
          }
          failures++;
          this.logger.warn(
            JSON.stringify({
              event: "vision-fallback-failure",
              reason: "render",
              page: candidate.page,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
          await reportStage();
          continue;
        }
        if (disabled) {
          skipped++;
          await reportStage();
          continue;
        }
        const cachePath = cachePathFor(image, candidate.kind);
        let cached: string | undefined;
        try {
          const parsed = JSON.parse(await readFile(cachePath, "utf8"));
          if (typeof parsed?.text === "string" && parsed.text.trim())
            cached = parsed.text.trim().slice(0, maxOutputChars);
        } catch {
          /* cache miss */
        }
        if (cached) {
          cacheHits++;
          results.push({
            page: candidate.page,
            bbox: candidate.bbox,
            kind: candidate.kind,
            targetRef: candidate.selfRef,
            text: cached,
          });
          await reportStage();
          continue;
        }
        if (calls >= maxCalls) {
          skipped++;
          this.logger.log(
            JSON.stringify({ event: "vision-fallback-skip", reason: "limit", page: candidate.page }),
          );
          await reportStage();
          continue;
        }
        calls++;
        if (input.budget) input.budget.calls = calls;
        launch(candidate, image);
      }
      if (!stopError) {
        const settled = await Promise.allSettled(pending);
        const rejected = settled.find(
          (item): item is PromiseRejectedResult => item.status === "rejected",
        );
        if (rejected) stopError = rejected.reason;
      } else {
        await Promise.allSettled(pending);
      }
      if (stopError) throw stopError;
      this.logger.log(
        JSON.stringify({
          event: "vision-fallback-summary",
          filename: input.filename,
          candidates: candidates.length,
          pages: candidates.filter((candidate) => candidate.kind === "page").length,
          regions: candidates.filter((candidate) => candidate.kind !== "page").length,
          calls: calls - usedBefore,
          cacheHits,
          failures,
          skipped,
          elapsedMs: Date.now() - started,
        }),
      );
      return results;
    } finally {
      await Promise.allSettled(pending);
      await pdf.destroy().catch((error) => {
        this.logger.warn(
          JSON.stringify({
            event: "vision-fallback-destroy-failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      });
    }
  }

  private isAuthError(error: unknown): boolean {
    const value = error as any;
    const status = Number(value?.status ?? value?.statusCode);
    if (status === 401 || status === 403) return true;
    return /VISION_API_KEY|未配置视觉模型|unauthorized|invalid api key|authentication failed/i.test(
      String(value?.message || error || ""),
    );
  }
}
