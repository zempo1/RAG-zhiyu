import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Agent } from "undici";

export interface DoclingParseResult {
  manifest: string;
  parserVersion: string;
  pages: { page: number; width: number; height: number }[];
  document: Record<string, any>;
}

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
      response = await fetch(this.url + "/v1/parse", {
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
    const result = (await response.json()) as DoclingParseResult;
    if (
      typeof result?.manifest !== "string" ||
      typeof result?.parserVersion !== "string" ||
      !Array.isArray(result?.pages) ||
      !result?.document ||
      typeof result.document !== "object"
    )
      throw new Error("Docling 响应格式错误");
    return result;
  }
}
