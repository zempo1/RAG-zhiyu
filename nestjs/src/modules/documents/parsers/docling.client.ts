import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Agent } from "undici";

export interface DoclingParseResult {
  manifest: string;
  parserVersion: string;
  pages: { page: number; width: number; height: number }[];
  document: Record<string, any>;
}

export const DOCLING_PROGRESS_STAGES = [
  "waiting",
  "initializing",
  "parsing",
  "assembling",
  "enriching",
  "finishing",
] as const;
export type DoclingProgressStage = (typeof DOCLING_PROGRESS_STAGES)[number];
export interface DoclingProgress {
  stage: DoclingProgressStage;
  completedPages: number | null;
  totalPages: number | null;
}
export type DoclingProgressHandler = (progress: DoclingProgress) => void | Promise<void>;

export interface DoclingParseOptions {
  ocr?: boolean;
  ocrLang?: string;
  tableStructure?: boolean;
  formulaEnrichment?: boolean;
  pictureDescription?: boolean;
  pageStart?: number;
  pageEnd?: number;
  ocrMode?: "full_page" | "default";
}

@Injectable()
export class DoclingClient {
  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly dispatcher: Agent;
  constructor(config: ConfigService) {
    this.url = String(config.get("DOCLING_URL") || "http://127.0.0.1:8092").replace(/\/+$/, "");
    this.timeoutMs = Number(config.get("DOCLING_TIMEOUT_MS") || 600000);
    // Docling scans a whole PDF before responding; undici's default 5-minute
    // headers timeout is shorter than that for large scanned documents.
    this.dispatcher = new Agent({
      headersTimeout: this.timeoutMs,
      bodyTimeout: this.timeoutMs,
    });
  }

  async health(signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(Math.min(this.timeoutMs, 30000));
    const response = await fetch(this.url + "/health", {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) throw new Error(`Docling 健康检查失败 HTTP ${response.status}`);
    const body = (await response.json()) as any;
    if (!body?.ready || typeof body.manifest !== "string")
      throw new Error("Docling 服务未就绪或 manifest 缺失");
    return body as {
      ready: boolean;
      manifest: string;
      parserVersion: string;
      doclingVersion?: string;
    };
  }

  async parse(
    bytes: Buffer,
    filename: string,
    options: DoclingParseOptions = {},
    signal?: AbortSignal,
    onProgress?: DoclingProgressHandler,
  ): Promise<DoclingParseResult> {
    const body = new FormData();
    body.append("file", new Blob([new Uint8Array(bytes)], { type: "application/pdf" }), filename);
    body.append("ocr", String(options.ocr ?? true));
    body.append("ocr_lang", options.ocrLang || "ch");
    body.append("table_structure", String(options.tableStructure ?? true));
    body.append("formula_enrichment", String(options.formulaEnrichment ?? false));
    body.append("picture_description", String(options.pictureDescription ?? false));
    body.append("ocr_mode", options.ocrMode || "full_page");
    if (options.pageStart && options.pageEnd) {
      body.append("page_start", String(options.pageStart));
      body.append("page_end", String(options.pageEnd));
    }
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await fetch(this.url + "/v1/parse/stream", {
        method: "POST",
        body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        dispatcher: this.dispatcher,
      } as RequestInit);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (timeout.aborted)
        throw new Error(`Docling 解析超时（${this.timeoutMs}ms）`, { cause: error });
      throw new Error(
        `Docling 解析请求失败：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 800);
      throw new Error(`Docling 解析失败 HTTP ${response.status}：${detail}`);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Docling 响应流为空");
    const decoder = new TextDecoder();
    let buffered = "";
    let result: DoclingParseResult | undefined;
    const handleLine = async (raw: string) => {
      if (!raw.trim()) return;
      let message: any;
      try {
        message = JSON.parse(raw);
      } catch {
        throw new DoclingStreamError("Docling 响应格式错误");
      }
      if (message?.type === "progress") {
        const progress = progressFromMessage(message);
        if (!progress) throw new DoclingStreamError("Docling 响应格式错误");
        try {
          await onProgress?.(progress);
        } catch (error) {
          throw new DoclingCallbackError(error);
        }
      } else if (message?.type === "error") {
        const detail =
          typeof message.detail === "string" && message.detail.trim()
            ? message.detail
            : "Docling 解析失败";
        throw new DoclingStreamError(detail);
      } else if (message?.type === "result") {
        result = validResult(message.result);
      } else {
        throw new DoclingStreamError("Docling 响应格式错误");
      }
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        buffered += decoder.decode(value, { stream: !done });
        let newline = buffered.indexOf("\n");
        while (newline >= 0) {
          const raw = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          await handleLine(raw);
          newline = buffered.indexOf("\n");
        }
        if (done) break;
      }
      if (buffered.trim()) await handleLine(buffered);
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      if (error instanceof DoclingCallbackError) throw error.cause;
      if (error instanceof DoclingStreamError) throw error;
      if (signal?.aborted) throw signal.reason;
      if (timeout.aborted)
        throw new Error(`Docling 解析超时（${this.timeoutMs}ms）`, { cause: error });
      throw new Error(
        `Docling 解析请求失败：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    } finally {
      reader.releaseLock();
    }
    if (!result) throw new Error("Docling 响应流意外结束");
    return result;
  }
}

class DoclingStreamError extends Error {}
class DoclingCallbackError extends Error {
  constructor(readonly cause: unknown) {
    super("Docling progress callback failed");
  }
}

function validResult(input: any): DoclingParseResult {
  const result = input as DoclingParseResult;
  if (
    typeof result?.manifest !== "string" ||
    typeof result?.parserVersion !== "string" ||
    !Array.isArray(result?.pages) ||
    !result?.document ||
    typeof result.document !== "object"
  )
    throw new DoclingStreamError("Docling 响应格式错误");
  return result;
}

function progressFromMessage(message: any): DoclingProgress | null {
  if (!DOCLING_PROGRESS_STAGES.includes(message.stage)) return null;
  const count = (value: unknown) =>
    value === null || (Number.isSafeInteger(value) && Number(value) >= 0)
      ? (value as number | null)
      : undefined;
  const completedPages = count(message.completedPages);
  const totalPages = count(message.totalPages);
  if (completedPages === undefined || totalPages === undefined) return null;
  if (
    completedPages !== null &&
    totalPages !== null &&
    totalPages > 0 &&
    completedPages > totalPages
  )
    return null;
  return { stage: message.stage, completedPages, totalPages };
}
