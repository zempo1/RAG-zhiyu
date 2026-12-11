import { ApiError } from "../../common/api-error";
import {
  isDashscopeDeepseekFlash,
  isDashscopeModelHost,
  supportsThinkingSwitch,
} from "./runtime/model-runtime";
import type { ModelBinding, ModelRole } from "./runtime/model-runtime";

const PROVIDER_HOSTS = new Set([
  "api.deepseek.com",
  "api.openai.com",
  "api.siliconflow.cn",
  "api.siliconflow.com",
  "open.bigmodel.cn",
]);

export function assertSystemModelUrl(baseUrl: string): void {
  try {
    const url = new URL(baseUrl);
    if (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (PROVIDER_HOSTS.has(url.hostname) || isDashscopeModelHost(url.hostname))
    )
      return;
  } catch {
    // Use the same validation error for malformed and unsupported URLs.
  }
  throw new ApiError(400, "全站模型须使用百炼、硅基流动、DeepSeek、OpenAI 或智谱的 HTTPS 接口地址");
}

const TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const PROBE_TOOL = "confirm_connection";
const BLUE_IMAGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAb0lEQVR4nO3PAQkAAAyEwO9feoshgnABdNvJ8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ2oPcf88OIhvJ6vAAAAAElFTkSuQmCC";

async function* responseChunks(response: Response): AsyncGenerator<string> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new ApiError(502, "模型测试响应超过大小限制");
      yield decoder.decode(value, { stream: true });
    }
    yield decoder.decode();
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

interface CompletionResponse {
  choices?: {
    delta?: { content?: unknown };
    message?: {
      content?: unknown;
      tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
    };
  }[];
}

function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError(502, "模型服务返回无效 JSON");
  }
}

function hasStreamedContent(event: string) {
  const data = event
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n")
    .trim();
  if (!data || data === "[DONE]") return false;
  const content = parseJson<CompletionResponse | null>(data)?.choices?.[0]?.delta?.content;
  return typeof content === "string" && !!content.trim();
}

async function verifyStream(response: Response): Promise<void> {
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    let pending = "";
    for await (const chunk of responseChunks(response)) {
      const events = (pending + chunk).split(/\r?\n\r?\n/);
      pending = events.pop()!;
      if (events.some(hasStreamedContent)) return;
    }
    if (hasStreamedContent(pending)) return;
  } else {
    void response.body?.cancel().catch(() => undefined);
  }
  throw new ApiError(502, "聊天模型没有返回流式回答");
}

function completionRequest(
  role: ModelRole,
  model: string,
  baseUrl: string,
): Record<string, unknown> {
  const common = {
    model,
    max_tokens: 256,
    ...(supportsThinkingSwitch(model) || isDashscopeDeepseekFlash(baseUrl, model)
      ? { enable_thinking: false }
      : {}),
  };
  if (role === "agent")
    return {
      ...common,
      messages: [{ role: "user", content: `Call the ${PROBE_TOOL} tool with no arguments now.` }],
      tools: [
        {
          type: "function",
          function: {
            name: PROBE_TOOL,
            description: "Confirm that the connection supports tool calling.",
            parameters: { type: "object", properties: {}, additionalProperties: false },
          },
        },
      ],
    };
  if (role === "vision")
    return {
      ...common,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "What is the dominant color? Answer in one word." },
            { type: "image_url", image_url: { url: BLUE_IMAGE } },
          ],
        },
      ],
    };
  if (role === "queryPlan")
    return {
      ...common,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "user",
          content:
            'Respond with this JSON: {"query":"connection test","keywords":["connection"],"mode":"search","documentIds":[],"ambiguous":false,"route":"document"}',
        },
      ],
    };
  return {
    ...common,
    stream: true,
    messages: [{ role: "user", content: "Reply OK." }],
  };
}

function requestFor(role: ModelRole, binding: ModelBinding) {
  const { baseUrl, model, dimensions, sendDimensions, provider } = binding;
  if (role === "embedding")
    return {
      url: baseUrl.replace(/\/+$/, "") + "/embeddings",
      body: {
        model,
        input: ["Connection test"],
        encoding_format: "float",
        ...(sendDimensions ? { dimensions } : {}),
      },
    };
  if (role === "rerank") {
    const query = "Connection test";
    const documents = ["This is a connection test."];
    return {
      url: baseUrl,
      body:
        provider === "siliconflow"
          ? { model, query, documents, top_n: 1, return_documents: false }
          : {
              model,
              input: { query, documents },
              parameters:
                model === "qwen3.7-text-rerank"
                  ? {
                      top_n: 1,
                      instruct:
                        "Given a web search query, retrieve relevant passages that answer the query.",
                    }
                  : { top_n: 1, return_documents: false },
            },
    };
  }
  return {
    url: baseUrl.replace(/\/+$/, "") + "/chat/completions",
    body: completionRequest(role, model, baseUrl),
  };
}

interface EmbeddingResponse {
  data?: { index?: number; embedding?: unknown }[];
}
interface RerankResponse {
  results?: { index?: number; relevance_score?: number }[];
  output?: { results?: RerankResponse["results"] };
}
interface QueryPlanResponse {
  query?: string;
  keywords?: string[];
  mode?: string;
  documentIds?: number[];
  ambiguous?: boolean;
  route?: string;
}

function verifyResult(role: ModelRole, text: string, binding: ModelBinding) {
  if (role === "embedding") {
    const rows = parseJson<EmbeddingResponse | null>(text)?.data;
    const vector = rows?.[0]?.embedding;
    if (
      rows?.length !== 1 ||
      rows[0]?.index !== 0 ||
      !Array.isArray(vector) ||
      vector.length !== binding.dimensions ||
      !vector.every(Number.isFinite) ||
      !vector.some((value) => value !== 0)
    )
      throw new ApiError(502, "模型返回的向量无效或维度不匹配");
    return;
  }
  if (role === "rerank") {
    const response = parseJson<RerankResponse | null>(text);
    const rows = response?.output?.results ?? response?.results;
    if (rows?.length !== 1 || rows[0]?.index !== 0 || !Number.isFinite(rows[0]?.relevance_score))
      throw new ApiError(502, "模型没有返回有效的重排结果");
    return;
  }
  const message = parseJson<CompletionResponse | null>(text)?.choices?.[0]?.message;
  if (role === "agent") {
    const call = message?.tool_calls?.find((item) => item.function?.name === PROBE_TOOL);
    const args = call?.function?.arguments;
    if (!call?.id || typeof args !== "string")
      throw new ApiError(502, "Agent 模型没有返回有效的工具调用");
    const input = parseJson<unknown>(args);
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new ApiError(502, "Agent 模型没有返回有效的工具参数");
    return;
  }
  const content = message?.content;
  if (typeof content !== "string" || !content.trim())
    throw new ApiError(502, "模型没有返回有效文本");
  if (role === "vision" && !/^(?:blue|蓝色)[.!。]?$/i.test(content.trim()))
    throw new ApiError(502, "图片理解模型没有正确识别测试图片");
  if (role === "queryPlan") {
    const plan = parseJson<QueryPlanResponse | null>(content);
    if (
      typeof plan?.query !== "string" ||
      !plan.query.trim() ||
      !Array.isArray(plan.keywords) ||
      !plan.keywords.every((keyword) => typeof keyword === "string") ||
      !["search", "overview", "compare"].includes(plan.mode ?? "") ||
      !Array.isArray(plan.documentIds) ||
      !plan.documentIds.every(Number.isSafeInteger) ||
      typeof plan.ambiguous !== "boolean" ||
      (plan.route !== undefined && !["general", "document"].includes(plan.route))
    )
      throw new ApiError(502, "模型没有返回有效的查询规划");
  }
}

export async function probeModel(role: ModelRole, binding: ModelBinding): Promise<void> {
  assertSystemModelUrl(binding.baseUrl);
  if (!binding.apiKey) throw new ApiError(400, "测试连接需要配置 API Key");
  const { url, body } = requestFor(role, binding);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + binding.apiKey },
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new ApiError(502, `模型服务返回 HTTP ${response.status}，请检查接口配置及额度`);
    }
    if (role === "chat") return await verifyStream(response);
    let text = "";
    for await (const chunk of responseChunks(response)) text += chunk;
    verifyResult(role, text, binding);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (signal.aborted) throw new ApiError(504, "模型连接测试超时");
    throw new ApiError(502, "模型连接测试失败，请检查服务及接口地址");
  }
}
