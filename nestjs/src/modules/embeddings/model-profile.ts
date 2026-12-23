import { createHash } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import {
  currentModels,
  environmentBindings,
  modelBinding,
  ModelProvider,
  normalizedModelUrl,
} from "../model-settings/runtime/model-runtime";
import { ApiError } from "../../common/api-error";

export const SEMANTIC_CHUNKING_VERSION = "semantic-v2";

export interface ModelProfile {
  provider: ModelProvider;
  baseUrl?: string;
  sendDimensions?: boolean;
  model: string;
  revision: string;
  dimensions: number;
  tokenizer: string;
  chunkingVersion: string;
}
const REMOTE_PROVIDERS: readonly ModelProvider[] = [
  "dashscope",
  "siliconflow",
  "openai-compatible",
  "zhipu",
];
export function requireStoredModelProfile(value: unknown): ModelProfile {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ApiError(409, "旧索引缺少模型配置，请重新索引或重建知识库");
  const profile = value as Record<string, unknown>;
  if (profile.provider === "local")
    throw new ApiError(409, "旧版本地向量索引已停用，请重新索引或重建知识库");
  if (
    !REMOTE_PROVIDERS.includes(profile.provider as ModelProvider) ||
    typeof profile.model !== "string" ||
    typeof profile.revision !== "string" ||
    typeof profile.dimensions !== "number" ||
    !Number.isSafeInteger(profile.dimensions) ||
    typeof profile.tokenizer !== "string" ||
    typeof profile.chunkingVersion !== "string"
  )
    throw new ApiError(409, "旧索引缺少模型配置，请重新索引或重建知识库");
  return profile as unknown as ModelProfile;
}
export function currentModelProfile(config: ConfigService): ModelProfile {
  const binding = modelBinding(config, "embedding");
  if (binding.custom)
    return {
      provider: binding.provider,
      baseUrl: binding.baseUrl,
      sendDimensions: binding.sendDimensions,
      model: binding.model,
      dimensions: binding.dimensions!,
      revision: config.get("EMBEDDING_REVISION") || "api-v1",
      tokenizer: config.get("EMBEDDING_TOKENIZER") || "estimate:utf8-v1",
      chunkingVersion: SEMANTIC_CHUNKING_VERSION,
    };
  return {
    provider: binding.provider,
    ...(binding.provider === "siliconflow" ? { baseUrl: binding.baseUrl } : {}),
    sendDimensions: binding.sendDimensions,
    model: binding.model,
    revision: config.get("EMBEDDING_REVISION") || "api-v1",
    dimensions: binding.dimensions!,
    tokenizer: config.get("EMBEDDING_TOKENIZER") || "estimate:utf8-v1",
    chunkingVersion: SEMANTIC_CHUNKING_VERSION,
  };
}
export function profileFingerprint(profile: ModelProfile): string {
  // Collection suffix must remain byte-for-byte compatible with existing remote indexes.
  const values = [
    profile.provider,
    profile.model,
    profile.revision,
    profile.dimensions,
    "normalize",
  ];
  // Profiles predating account settings keep their exact collection suffix.
  if (profile.baseUrl) values.push(profile.baseUrl);
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export function assertEmbeddingCompatible(profile: ModelProfile, config: ConfigService) {
  const active = currentModels()?.bindings.embedding;
  const binding = active || environmentBindings(config).embedding;
  if (binding.provider === "siliconflow" && profile.provider === "dashscope" && !profile.baseUrl)
    throw new ApiError(409, "向量模型已变更，请重建索引");
  if (!active || (!active.custom && !profile.baseUrl)) return;
  const current = currentModelProfile(config);
  const identity = (p: ModelProfile) =>
    JSON.stringify([
      "remote",
      normalizedModelUrl(p.baseUrl || environmentBindings(config).embedding.baseUrl),
      p.model,
      p.revision,
      p.dimensions,
      p.tokenizer,
      // Chunking describes stored evidence. It does not change the embedding space.
    ]);
  if (identity(profile) !== identity(current))
    throw new ApiError(409, "向量模型已变更，请重建索引");
}
