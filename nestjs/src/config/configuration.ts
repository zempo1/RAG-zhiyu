import { resolve } from "node:path";
import { Logger } from "@nestjs/common";

let pdfMigrationWarningShown = false;

export function validateConfig(input: Record<string, unknown>): Record<string, any> {
  const c: Record<string, any> = { ...input };
  c.STORAGE_DRIVER = c.STORAGE_DRIVER || "mysql";
  if (!["mysql", "memory"].includes(c.STORAGE_DRIVER))
    throw new Error("STORAGE_DRIVER must be mysql or memory");
  for (const [key, fallback] of [
    ["PORT", 8080],
    ["DB_PORT", 3306],
  ] as const) {
    c[key] = Number(c[key] ?? fallback);
    if (!Number.isInteger(c[key]) || c[key] < 1 || c[key] > 65535)
      throw new Error(`${key} must be a valid port`);
  }
  if (c.STORAGE_DRIVER === "mysql") {
    for (const key of ["DB_PASSWORD", "DB_USER"])
      if (!c[key]) throw new Error(`${key} is required in mysql mode`);
  }
  if (typeof c.JWT_SECRET !== "string" || c.JWT_SECRET.length < 32)
    throw new Error("JWT_SECRET must contain at least 32 characters");
  if (c.AUTH_COOKIE_SECURE === undefined) c.AUTH_COOKIE_SECURE = false;
  else if (![true, false, "true", "false"].includes(c.AUTH_COOKIE_SECURE))
    throw new Error("AUTH_COOKIE_SECURE must be true or false");
  else c.AUTH_COOKIE_SECURE = c.AUTH_COOKIE_SECURE === true || c.AUTH_COOKIE_SECURE === "true";
  c.DB_HOST ||= "127.0.0.1";
  c.DB_NAME ||= "ai_rag";
  c.DB_TIMEZONE ||= "+08:00";
  if (!/^(Z|[+-](0\d|1[0-4]):[0-5]\d)$/.test(c.DB_TIMEZONE))
    throw new Error("DB_TIMEZONE must be Z or ±HH:MM");
  c.CHAT_BASE_URL ||= "https://dashscope.aliyuncs.com/compatible-mode/v1";
  const url = new URL(c.CHAT_BASE_URL);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("CHAT_BASE_URL must be HTTP(S)");
  c.CHAT_MODEL ||= "qwen3.8-flash";
  c.VISION_MODEL ||= "Qwen/Qwen3.5-4B";
  if (
    !pdfMigrationWarningShown &&
    (c.PDF_ANALYSIS_MODE !== undefined || c.PDF_ANALYSIS_NATIVE_FAST_PATH !== undefined)
  ) {
    pdfMigrationWarningShown = true;
    Logger.warn(
      "PDF_ANALYSIS_MODE 和 PDF_ANALYSIS_NATIVE_FAST_PATH 已停用。请从环境配置移除，PDF 现在自动分流。",
      "Configuration",
    );
  }
  delete c.PDF_ANALYSIS_MODE;
  delete c.PDF_ANALYSIS_NATIVE_FAST_PATH;
  c.DOCLING_URL ||= "http://127.0.0.1:8092";
  if (!["http:", "https:"].includes(new URL(c.DOCLING_URL).protocol))
    throw new Error("DOCLING_URL must be HTTP(S)");
  c.DOCLING_TIMEOUT_MS = Number(c.DOCLING_TIMEOUT_MS ?? 600000);
  if (
    !Number.isSafeInteger(c.DOCLING_TIMEOUT_MS) ||
    c.DOCLING_TIMEOUT_MS < 1 ||
    c.DOCLING_TIMEOUT_MS > 1800000
  )
    throw new Error("DOCLING_TIMEOUT_MS must be within [1,1800000]");
  c.VISION_BASE_URL ||= "https://api.siliconflow.cn/v1";
  if (!["http:", "https:"].includes(new URL(c.VISION_BASE_URL).protocol))
    throw new Error("VISION_BASE_URL must be HTTP(S)");
  if (c.VISION_ENABLED !== undefined && ![true, false, "true", "false"].includes(c.VISION_ENABLED))
    throw new Error("VISION_ENABLED must be true or false");
  c.VISION_ENABLED = c.VISION_ENABLED !== false && c.VISION_ENABLED !== "false";
  if (
    c.VISION_FALLBACK_ENABLED !== undefined &&
    ![true, false, "true", "false"].includes(c.VISION_FALLBACK_ENABLED)
  )
    throw new Error("VISION_FALLBACK_ENABLED must be true or false");
  c.VISION_FALLBACK_ENABLED =
    c.VISION_FALLBACK_ENABLED !== false && c.VISION_FALLBACK_ENABLED !== "false";
  for (const [key, [fallback, min, max]] of Object.entries({
    VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT: [50, 0, 1000],
    VISION_FALLBACK_MIN_PAGE_TEXT_CHARS: [30, 0, 100000],
    VISION_FALLBACK_MIN_PICTURE_TEXT_CHARS: [4, 0, 100000],
    VISION_FALLBACK_REPEATED_PICTURE_MIN_PAGES: [2, 1, 10000],
    VISION_FALLBACK_REPEATED_TEXT_MIN_PAGES: [3, 1, 10000],
    VISION_FALLBACK_REPEATED_TEXT_MAX_CHARS: [100, 0, 100000],
    VISION_FALLBACK_MAX_IMAGE_SIDE: [1600, 64, 8192],
    VISION_FALLBACK_MAX_OUTPUT_CHARS: [4000, 1, 100000],
  } as Record<string, [number, number, number]>)) {
    const value = c[key] === undefined ? fallback : c[key];
    if (
      (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) < min ||
      Number(value) > max
    )
      throw new Error(`${key} must be an integer within [${min},${max}]`);
    c[key] = Number(value);
  }
  for (const [key, fallback] of Object.entries({
    VISION_FALLBACK_MIN_PAGE_INK_RATIO: 0.005,
    VISION_FALLBACK_MIN_PICTURE_AREA_RATIO: 0.02,
  })) {
    const raw = c[key] === undefined ? fallback : c[key];
    if (
      (typeof raw !== "number" &&
        (typeof raw !== "string" || !/^\d+(\.\d+)?$/.test(raw.trim()))) ||
      !Number.isFinite(Number(raw)) ||
      Number(raw) < 0 ||
      Number(raw) > 1
    )
      throw new Error(`${key} must be within [0,1]`);
    c[key] = Number(raw);
  }
  c.VISION_FALLBACK_PROMPT_VERSION = String(
    c.VISION_FALLBACK_PROMPT_VERSION || "vision-fallback-v1",
  );
  if (!c.VISION_FALLBACK_PROMPT_VERSION.trim())
    throw new Error("VISION_FALLBACK_PROMPT_VERSION must be nonempty");
  c.VISION_FALLBACK_CACHE_DIR = resolve(c.VISION_FALLBACK_CACHE_DIR || ".data/vision-fallback");
  c.PAGE_ASSETS_DIR = resolve(c.PAGE_ASSETS_DIR || ".data/pages");
  c.EMBEDDING_PROVIDER ||= c.STORAGE_DRIVER === "memory" ? "local" : "siliconflow";
  if (!["local", "dashscope", "siliconflow"].includes(c.EMBEDDING_PROVIDER))
    throw new Error("Invalid EMBEDDING_PROVIDER");
  c.EMBEDDING_MODEL ||=
    c.EMBEDDING_PROVIDER === "local"
      ? "Xenova/all-MiniLM-L6-v2"
      : c.EMBEDDING_PROVIDER === "siliconflow"
        ? "BAAI/bge-m3"
        : "qwen3.7-text-embedding-flash";
  c.EMBEDDING_REVISION ||=
    c.EMBEDDING_PROVIDER === "local" ? "6fa4bf687ce79106377b66d10009c0e513715e24" : "api-v1";
  c.EMBEDDING_DIMENSIONS = Number(
    c.EMBEDDING_DIMENSIONS || (c.EMBEDDING_PROVIDER === "local" ? 384 : 1024),
  );
  if (![64, 128, 256, 384, 512, 768, 1024, 1536, 2048].includes(c.EMBEDDING_DIMENSIONS))
    throw new Error("Invalid EMBEDDING_DIMENSIONS");
  if (c.EMBEDDING_PROVIDER === "local" && c.EMBEDDING_DIMENSIONS !== 384)
    throw new Error("旧 MiniLM 模型仅支持 384 维");
  if (c.EMBEDDING_PROVIDER === "dashscope" && c.EMBEDDING_DIMENSIONS === 384)
    throw new Error("远程 Embedding 模型不支持 384 维，请选择 1024 等受支持维度");
  if (
    c.EMBEDDING_PROVIDER === "dashscope" &&
    c.EMBEDDING_MODEL === "qwen3.7-text-embedding-flash" &&
    ![256, 512, 768, 1024].includes(c.EMBEDDING_DIMENSIONS)
  )
    throw new Error("qwen3.7-text-embedding-flash 仅支持 256、512、768、1024 维");
  c.RERANK_MODEL ||= "qwen3.7-text-rerank";
  c.EMBEDDING_BASE_URL ||=
    c.EMBEDDING_PROVIDER === "siliconflow"
      ? "https://api.siliconflow.cn/v1"
      : "https://dashscope.aliyuncs.com/compatible-mode/v1";
  c.EMBEDDING_TOKENIZER ||= c.STORAGE_DRIVER === "memory" ? "test:unicode-v1" : "estimate:utf8-v1";
  c.CHAT_TOKENIZER ||= c.STORAGE_DRIVER === "memory" ? "test:unicode-v1" : "estimate:utf8-v1";
  for (const key of ["EMBEDDING_BASE_URL"]) {
    if (!["https:", "http:"].includes(new URL(c[key]).protocol))
      throw new Error(key + " must be HTTP(S)");
  }
  c.MODEL_CACHE_DIR = resolve(c.MODEL_CACHE_DIR || ".cache/models");
  c.UPLOAD_TEMP_DIR = resolve(c.UPLOAD_TEMP_DIR || ".tmp/uploads");
  c.ORIGINALS_DIR = resolve(c.ORIGINALS_DIR || ".data/originals");
  c.VECTOR_DRIVER ||= c.STORAGE_DRIVER === "memory" ? "memory" : "qdrant";
  c.QUEUE_DRIVER ||= c.STORAGE_DRIVER === "memory" ? "memory" : "bullmq";
  if (!["memory", "qdrant"].includes(c.VECTOR_DRIVER))
    throw new Error("VECTOR_DRIVER must be memory or qdrant");
  if (!["memory", "bullmq"].includes(c.QUEUE_DRIVER))
    throw new Error("QUEUE_DRIVER must be memory or bullmq");
  if (c.STORAGE_DRIVER === "memory" && c.QUEUE_DRIVER !== "memory")
    throw new Error("内存数据不能跨 API/Worker 共享，请使用 QUEUE_DRIVER=memory");
  c.QDRANT_URL ||= "http://127.0.0.1:6333";
  c.QDRANT_COLLECTION ||= "rag";
  c.REDIS_URL ||= "redis://127.0.0.1:6379";
  c.QUEUE_PREFIX ||= "ai-rag";
  c.INDEX_RETENTION_MS = Number(c.INDEX_RETENTION_MS ?? 600000);
  if (!Number.isSafeInteger(c.INDEX_RETENTION_MS) || c.INDEX_RETENTION_MS < 0)
    throw new Error("INDEX_RETENTION_MS must be a nonnegative integer");
  for (const key of ["QDRANT_URL", "REDIS_URL"]) {
    const protocol = new URL(c[key]).protocol;
    if (!(key === "REDIS_URL" ? ["redis:", "rediss:"] : ["http:", "https:"]).includes(protocol))
      throw new Error(key + " 协议无效");
  }
  c.MAX_DOCUMENT_BYTES = Number(c.MAX_DOCUMENT_BYTES || 128 * 1024 * 1024);
  c.VISION_CONCURRENCY = Number(c.VISION_CONCURRENCY ?? 3);
  c.INDEX_DOCUMENT_CONCURRENCY = Number(c.INDEX_DOCUMENT_CONCURRENCY ?? 2);
  if (![1, 2].includes(c.INDEX_DOCUMENT_CONCURRENCY))
    throw new Error("INDEX_DOCUMENT_CONCURRENCY must be 1 or 2");
  c.MINDMAP_CONCURRENCY = Number(c.MINDMAP_CONCURRENCY ?? 3);
  if (
    !Number.isInteger(c.MINDMAP_CONCURRENCY) ||
    c.MINDMAP_CONCURRENCY < 1 ||
    c.MINDMAP_CONCURRENCY > 4
  )
    throw new Error("MINDMAP_CONCURRENCY must be an integer within [1,4]");
  if (
    !Number.isInteger(c.VISION_CONCURRENCY) ||
    c.VISION_CONCURRENCY < 1 ||
    c.VISION_CONCURRENCY > 8
  )
    throw new Error("VISION_CONCURRENCY must be an integer within [1,8]");
  if (!Number.isSafeInteger(c.MAX_DOCUMENT_BYTES) || c.MAX_DOCUMENT_BYTES < 1)
    throw new Error("MAX_DOCUMENT_BYTES must be a positive integer");
  for (const [key, fallback] of Object.entries({
    CHAT_CONTEXT_TOKENS: 32768,
    CHAT_OUTPUT_TOKENS: 4096,
    RAG_EVIDENCE_TOKENS: 8000,
    RAG_HISTORY_TOKENS: 2048,
    QUERY_PLAN_TOKEN_BUDGET: 4096,
    QUALITY_MODEL_TIMEOUT_MS: 20000,
    VISION_TIMEOUT_MS: 180000,
    VISION_REQUEST_TIMEOUT_MS: 60000,
    VISION_OUTPUT_TOKENS: 8192,
  })) {
    c[key] = Number(c[key] ?? fallback);
    if (!Number.isSafeInteger(c[key]) || c[key] < 1)
      throw new Error(key + " must be a positive integer");
  }
  if (c.CHAT_CONTEXT_TOKENS <= c.CHAT_OUTPUT_TOKENS + 512)
    throw new Error("CHAT_CONTEXT_TOKENS must leave room for input and safety reserve");
  c.AGENT_MODEL ||= c.CHAT_MODEL;
  if (typeof c.AGENT_MODEL !== "string" || !c.AGENT_MODEL.trim())
    throw new Error("AGENT_MODEL must be a nonempty model name");
  const agentLimits: Record<string, [number, number, number]> = {
    AGENT_DECISIONS: [6, 1, 32],
    AGENT_TOOLS: [8, 1, 64],
    AGENT_TOOL_CONCURRENCY: [2, 1, 8],
    AGENT_ASSESSMENTS: [2, 1, 8],
    AGENT_MODEL_CALLS: [32, 2, 128],
    AGENT_TOKEN_BUDGET: [100000, 2048, 2000000],
    AGENT_ACTIVE_MS: [600000, 1000, 3600000],
    AGENT_SYNC_MS: [30000, 1, 600000],
    AGENT_TOOL_TOKENS: [2000, 128, 16000],
  };
  for (const [key, [fallback, min, max]] of Object.entries(agentLimits)) {
    const value = c[key] === undefined ? fallback : c[key];
    if (
      (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) < min ||
      Number(value) > max
    )
      throw new Error(`${key} must be an integer within [${min},${max}]`);
    c[key] = Number(value);
  }
  if (c.AGENT_TOOL_CONCURRENCY > c.AGENT_TOOLS)
    throw new Error("AGENT_TOOL_CONCURRENCY must not exceed AGENT_TOOLS");
  if (c.AGENT_SYNC_MS > c.AGENT_ACTIVE_MS)
    throw new Error("AGENT_SYNC_MS must not exceed AGENT_ACTIVE_MS");
  if (c.AGENT_TOKEN_BUDGET < c.CHAT_CONTEXT_TOKENS + 1024)
    throw new Error(
      "AGENT_TOKEN_BUDGET must reserve CHAT_CONTEXT_TOKENS for final generation and 1024 for preparation",
    );
  c.RERANK_MIN_SCORE = Number(c.RERANK_MIN_SCORE ?? 0);
  if (!Number.isFinite(c.RERANK_MIN_SCORE) || c.RERANK_MIN_SCORE < 0 || c.RERANK_MIN_SCORE > 1)
    throw new Error("RERANK_MIN_SCORE must be within [0,1]");
  return c;
}
