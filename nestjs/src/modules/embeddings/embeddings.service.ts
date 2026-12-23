/** 将文本通过远程 Embedding API 转换为向量，并管理模型配置。 */
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { currentModelProfile, ModelProfile } from "./model-profile";
import { TokenizerService } from "./tokenizer.service";
import { RequestScheduler } from "../../common/request-scheduler";
import { retryTransientRequest } from "../../common/transient-request";
import { modelBinding, redactModelError } from "../model-settings/runtime/model-runtime";

export const REMOTE_EMBEDDING_BATCH_SIZE = 10;
export const REMOTE_EMBEDDING_CONCURRENCY = 2;
const remoteRequests = new RequestScheduler(REMOTE_EMBEDDING_CONCURRENCY);

@Injectable()
export class EmbeddingsService {
  constructor(private readonly config: ConfigService) {}

  currentProfile() {
    return currentModelProfile(this.config);
  }

  async embedDocuments(
    texts: string[],
    profile: ModelProfile = this.currentProfile(),
    signal?: AbortSignal,
  ): Promise<number[][]> {
    signal?.throwIfAborted();
    if (!texts.length) return [];
    try {
      return await this.remote(texts, profile, signal);
    } catch (error) {
      throw redactModelError(this.config, error);
    }
  }

  async embedQuery(
    text: string,
    profile: ModelProfile = this.currentProfile(),
    signal?: AbortSignal,
  ): Promise<number[]> {
    return (await this.embedDocuments([text], profile, signal))[0];
  }

  private async remote(
    texts: string[],
    profile: ModelProfile,
    signal?: AbortSignal,
  ): Promise<number[][]> {
    if (!texts.length) return [];
    const binding = modelBinding(this.config, "embedding");
    const key = binding.apiKey;
    if (!key) throw new Error("请配置 EMBEDDING_API_KEY 或 CHAT_API_KEY");
    // 调用前检查输入长度，拒绝静默截断，保证向量代表完整片段。
    const tokenizer = new TokenizerService(this.config);
    for (const text of texts)
      if ((await tokenizer.count(text, profile.tokenizer)) > 8192)
        throw new Error("Embedding 输入超过模型 token 上限，拒绝静默截断");
    const all: number[][] = [];
    for (let i = 0; i < texts.length; i += REMOTE_EMBEDDING_BATCH_SIZE) {
      signal?.throwIfAborted();
      const input = texts.slice(i, i + REMOTE_EMBEDDING_BATCH_SIZE);
      const body: any = await remoteRequests.run(async () => {
        const response = await retryTransientRequest(
          () =>
            fetch((profile.baseUrl || binding.baseUrl).replace(/\/$/, "") + "/embeddings", {
              method: "POST",
              headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
              body: JSON.stringify({
                model: profile.model,
                input,
                ...((profile.sendDimensions ?? binding.sendDimensions ?? true)
                  ? { dimensions: profile.dimensions }
                  : {}),
                encoding_format: "float",
              }),
              signal: signal
                ? AbortSignal.any([signal, AbortSignal.timeout(30000)])
                : AbortSignal.timeout(30000),
            }),
          signal,
        ).catch((error) => {
          signal?.throwIfAborted();
          throw new Error(
            "向量化请求失败：" + (error instanceof Error ? error.message : String(error)),
            { cause: error },
          );
        });
        if (!response.ok) {
          remoteRequests.cooldown(response);
          throw new Error("Embedding API HTTP " + response.status);
        }
        return response.json();
      }, signal);
      // 按返回下标恢复输入顺序，再校验维度与数值，防止向量和原文对应错误。
      const rows = [...(body.data || [])].sort((a, b) => a.index - b.index);
      if (
        rows.length !== input.length ||
        rows.some(
          (r, i) =>
            r.index !== i ||
            !Array.isArray(r.embedding) ||
            r.embedding.length !== profile.dimensions ||
            !r.embedding.every(Number.isFinite) ||
            !r.embedding.some((x: number) => x !== 0),
        )
      )
        throw new Error("Invalid API embedding response");
      all.push(...rows.map((r) => r.embedding));
    }
    return all;
  }
}
