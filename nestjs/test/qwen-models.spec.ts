import { ConfigService } from "@nestjs/config";
import { jest } from "@jest/globals";
import { QualityModelsService } from "../src/modules/rag/retrieval/quality-models.service";
import { validateConfig } from "../src/config/configuration";
import {
  environmentBindings,
  runWithModels,
} from "../src/modules/model-settings/runtime/model-runtime";

it("defaults to SiliconFlow BGE-M3 and validates Flash dimensions for DashScope", () => {
  const base = {
    STORAGE_DRIVER: "mysql",
    DB_USER: "test",
    DB_PASSWORD: "test",
    JWT_SECRET: "x".repeat(32),
  };
  expect(validateConfig(base)).toMatchObject({
    EMBEDDING_PROVIDER: "siliconflow",
    EMBEDDING_MODEL: "BAAI/bge-m3",
  });
  const dashscope = { ...base, EMBEDDING_PROVIDER: "dashscope" };
  expect(validateConfig(dashscope).EMBEDDING_MODEL).toBe("qwen3.7-text-embedding-flash");
  expect(validateConfig(base).RERANK_MODEL).toBe("qwen3.7-text-rerank");
  expect(() => validateConfig({ ...dashscope, EMBEDDING_DIMENSIONS: 1536 })).toThrow("仅支持");
});

it.each(["qwen3.7-text-rerank", "gte-rerank-v2"])(
  "uses compatible parameters for %s",
  async (model) => {
    const mock = jest.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          output: { results: [{ index: 0, relevance_score: 0.9 }] },
        }),
      ),
    );
    try {
      const service = new QualityModelsService(
        new ConfigService({ RERANK_MODEL: model, RERANK_API_KEY: "test" }),
      );
      expect(await service.rerank("问题", ["答案"])).toEqual([{ index: 0, score: 0.9 }]);
      const body = JSON.parse(String(mock.mock.calls[0][1]?.body));
      expect(body.model).toBe(model);
      expect(body.input).toEqual({ query: "问题", documents: ["答案"] });
      expect(body.parameters.top_n).toBe(1);
      if (model === "qwen3.7-text-rerank") {
        expect(body.parameters.instruct).toContain("answer the query");
        expect(body.parameters).not.toHaveProperty("return_documents");
      } else expect(body.parameters.return_documents).toBe(false);
    } finally {
      mock.mockRestore();
    }
  },
);

it.each([
  ["Qwen/Qwen3-VL-8B-Instruct", undefined],
  ["Qwen/Qwen3.5-4B", false],
])(
  "query planning sends the thinking switch only when the model supports it (%s)",
  async (model, expected) => {
    const config = new ConfigService({ QUERY_PLAN_API_KEY: "test" });
    const bindings = environmentBindings(config);
    bindings.queryPlan = {
      provider: "openai-compatible",
      model,
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      apiKey: "test-key",
      custom: true,
    };
    const mock = jest.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({
        choices: [
          {
            message: {
              content:
                '{"query":"问题","keywords":["关键词"],"mode":"search","documentIds":[],"ambiguous":false,"route":"document"}',
            },
          },
        ],
      }),
    );
    try {
      await runWithModels({ userId: 1, bindings }, async () => {
        await new QualityModelsService(config).plan("问题", [], []);
      });
      const body = JSON.parse(String(mock.mock.calls[0][1]?.body));
      expect(body.enable_thinking).toBe(expected);
    } finally {
      mock.mockRestore();
    }
  },
);
