import { jest } from "@jest/globals";
import { assertSystemModelUrl, probeModel } from "../src/modules/model-settings/model-probe";
import {
  supportsThinkingSwitch,
  type ModelBinding,
} from "../src/modules/model-settings/runtime/model-runtime";

const siliconFlow: ModelBinding = {
  provider: "siliconflow",
  baseUrl: "https://api.siliconflow.cn/v1",
  model: "BAAI/bge-m3",
  dimensions: 2,
  sendDimensions: false,
  apiKey: "test-secret",
};

afterEach(() => jest.restoreAllMocks());

test("only known public HTTPS model endpoints are accepted for system settings", () => {
  expect(() =>
    assertSystemModelUrl("https://ws-demo.cn-beijing.maas.aliyuncs.com/v1"),
  ).not.toThrow();
  expect(() => assertSystemModelUrl("https://open.bigmodel.cn/api/paas/v4")).not.toThrow();
  for (const address of [
    "http://api.siliconflow.cn/v1",
    "https://api.siliconflow.cn:4433/v1",
    "https://api.siliconflow.cn.evil.test/v1",
    "https://ws-demo.cn-beijing.maas.aliyuncs.com.evil.test/v1",
    "https://api.siliconflow.cn@127.0.0.1/v1",
    "https://api.siliconflow.cn/v1?key=test",
    "https://open.bigmodel.cn.evil.test/api/paas/v4",
    "http://open.bigmodel.cn/api/paas/v4",
    "https://open.bigmodel.cn:8443/api/paas/v4",
    "https://open.bigmodel.cn/api/paas/v4?key=test",
  ]) {
    expect(() => assertSystemModelUrl(address)).toThrow();
  }
});

test("chat probes require streamed answer content and forbid redirects", async () => {
  const fetchMock = jest.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n', {
      headers: { "Content-Type": "text/event-stream" },
    }),
  );
  await expect(probeModel("chat", siliconFlow)).resolves.toBeUndefined();
  const [url, options] = fetchMock.mock.calls[0]!;
  expect(url).toBe("https://api.siliconflow.cn/v1/chat/completions");
  expect(options?.redirect).toBe("error");
  expect(JSON.parse(options?.body as string)).toMatchObject({ stream: true });

  fetchMock.mockResolvedValueOnce(
    new Response('data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n', {
      headers: { "Content-Type": "text/event-stream" },
    }),
  );
  await expect(probeModel("chat", siliconFlow)).rejects.toThrow("流式");
});

test("connection errors do not disclose provider bodies or key material", async () => {
  jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      new Response('{"error":{"message":"Includes test-secret"}}', { status: 403 }),
    );
  await expect(probeModel("embedding", siliconFlow)).rejects.toThrow(/^模型服务返回 HTTP 403/);
});

test("Bailian DeepSeek Flash uses non-thinking mode for tool compatibility", async () => {
  const fetchMock = jest.spyOn(globalThis, "fetch").mockImplementation(
    async () =>
      new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      }),
  );
  await probeModel("chat", {
    ...siliconFlow,
    provider: "dashscope",
    baseUrl: "https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    model: "deepseek-v4.1-flash",
  });
  expect(JSON.parse(fetchMock.mock.calls[0]![1]?.body as string)).toMatchObject({
    enable_thinking: false,
  });
});

test("the embedding probe validates dimensions and follows provider arguments", async () => {
  const fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ data: [{ index: 0, embedding: [0.1, -0.2] }] }));
  await expect(probeModel("embedding", siliconFlow)).resolves.toBeUndefined();
  const [url, options] = fetchMock.mock.calls[0]!;
  expect(url).toBe("https://api.siliconflow.cn/v1/embeddings");
  const input = JSON.parse(options?.body as string);
  expect(input).not.toHaveProperty("dimensions");
  expect(input).toMatchObject({ encoding_format: "float" });
  fetchMock.mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [0.1] }] }));
  await expect(probeModel("embedding", siliconFlow)).rejects.toThrow("向量");
});

test("the agent probe verifies a tool call without executing the tool", async () => {
  const fetchMock = jest.spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      choices: [
        {
          message: {
            tool_calls: [
              { id: "call-1", function: { name: "confirm_connection", arguments: "{}" } },
            ],
          },
        },
      ],
    }),
  );
  await expect(probeModel("agent", siliconFlow)).resolves.toBeUndefined();
  expect(JSON.parse(fetchMock.mock.calls[0]![1]?.body as string).tools).toHaveLength(1);

  fetchMock.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "OK" } }] }));
  await expect(probeModel("agent", siliconFlow)).rejects.toThrow("工具调用");
});

test("the vision probe requires an answer consistent with the synthetic image", async () => {
  const fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "Blue." } }] }));
  await expect(probeModel("vision", siliconFlow)).resolves.toBeUndefined();
  const input = JSON.parse(fetchMock.mock.calls[0]![1]?.body as string);
  expect(input.messages[0].content[1].image_url.url).toMatch(/^data:image\/png;base64,/);

  fetchMock.mockResolvedValueOnce(
    Response.json({ choices: [{ message: { content: "I cannot see an image." } }] }),
  );
  await expect(probeModel("vision", siliconFlow)).rejects.toThrow("图片");
});

test("the query planner probe validates structured JSON content", async () => {
  const plan = {
    query: "test",
    keywords: ["test"],
    mode: "search",
    documentIds: [],
    ambiguous: false,
  };
  const fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ choices: [{ message: { content: JSON.stringify(plan) } }] }),
    );
  await expect(probeModel("queryPlan", siliconFlow)).resolves.toBeUndefined();
  expect(JSON.parse(fetchMock.mock.calls[0]![1]?.body as string).response_format).toEqual({
    type: "json_object",
  });

  fetchMock.mockResolvedValueOnce(
    Response.json({ choices: [{ message: { content: '{"query":"test"}' } }] }),
  );
  await expect(probeModel("queryPlan", siliconFlow)).rejects.toThrow("查询规划");
});

test("rerank probes send the correct request and use each provider's response envelope", async () => {
  const results = [{ index: 0, relevance_score: 0.9 }];
  const fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ results }))
    .mockResolvedValueOnce(Response.json({ output: { results } }));
  const siliconFlowUrl = "https://api.siliconflow.cn/v1/rerank";
  const bailianUrl =
    "https://dashscope.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank";
  await expect(
    probeModel("rerank", { ...siliconFlow, baseUrl: siliconFlowUrl }),
  ).resolves.toBeUndefined();
  await expect(
    probeModel("rerank", {
      ...siliconFlow,
      provider: "dashscope",
      baseUrl: bailianUrl,
      model: "qwen3.7-text-rerank",
    }),
  ).resolves.toBeUndefined();

  const [firstUrl, firstRequest] = fetchMock.mock.calls[0]!;
  expect(firstUrl).toBe(siliconFlowUrl);
  expect(JSON.parse(firstRequest?.body as string)).toMatchObject({
    top_n: 1,
    return_documents: false,
  });
  const [secondUrl, secondRequest] = fetchMock.mock.calls[1]!;
  expect(secondUrl).toBe(bailianUrl);
  expect(JSON.parse(secondRequest?.body as string)).toMatchObject({
    input: { query: "Connection test", documents: ["This is a connection test."] },
    parameters: { top_n: 1, instruct: expect.any(String) },
  });
});

test.each([
  ["Qwen/Qwen3.5-4B", true],
  ["Qwen/Qwen3.6-27B", true],
  ["Qwen/Qwen3.8-27B", true],
  ["qwen3.8-max-0902", true],
  ["Qwen/Qwen3-VL-8B-Instruct", false],
  ["Qwen/Qwen3-Omni-30B-A3B-Instruct", false],
  ["Qwen/Qwen3-8B", true],
  ["qwen-plus", true],
  ["glm-4.6v-flash", false],
])("supportsThinkingSwitch(%s) === %s", (model, expected) => {
  expect(supportsThinkingSwitch(model)).toBe(expected);
});

test("vision probes never send the thinking switch to Qwen3-VL routes", async () => {
  const fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ choices: [{ message: { content: "blue" } }] }));
  await probeModel("vision", { ...siliconFlow, model: "Qwen/Qwen3-VL-8B-Instruct" });
  expect(JSON.parse(fetchMock.mock.calls[0]![1]?.body as string)).not.toHaveProperty(
    "enable_thinking",
  );
  await probeModel("vision", { ...siliconFlow, model: "Qwen/Qwen3.5-4B" });
  expect(JSON.parse(fetchMock.mock.calls[1]![1]?.body as string)).toMatchObject({
    enable_thinking: false,
  });
});
