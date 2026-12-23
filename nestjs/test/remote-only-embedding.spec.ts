import { ConfigService } from "@nestjs/config";
import { readFileSync } from "node:fs";
import { validateConfig } from "../src/config/configuration";
import {
  currentModelProfile,
  profileFingerprint,
  requireStoredModelProfile,
} from "../src/modules/embeddings/model-profile";
import { TokenizerService } from "../src/modules/embeddings/tokenizer.service";

const secret = "remote-only-embedding-test-secret-32-chars";

test("memory mode defaults to a remote embedding profile without a model cache", () => {
  const config = new ConfigService(
    validateConfig({ STORAGE_DRIVER: "memory", JWT_SECRET: secret }),
  );
  expect(config.get("EMBEDDING_PROVIDER")).toBe("siliconflow");
  expect(config.get("EMBEDDING_MODEL")).toBe("BAAI/bge-m3");
  expect(config.get("EMBEDDING_DIMENSIONS")).toBe(1024);
  expect(config.get("MODEL_CACHE_DIR")).toBeUndefined();
  expect(currentModelProfile(config)).toMatchObject({
    provider: "siliconflow",
    model: "BAAI/bge-m3",
    dimensions: 1024,
    tokenizer: "test:unicode-v1",
    chunkingVersion: "semantic-v2",
  });
});

test("local embedding provider is rejected by configuration validation", () => {
  expect(() =>
    validateConfig({
      STORAGE_DRIVER: "memory",
      JWT_SECRET: secret,
      EMBEDDING_PROVIDER: "local",
    }),
  ).toThrow(/EMBEDDING_PROVIDER/);
});

test("existing remote profile fingerprints stay byte-for-byte compatible", () => {
  const dashscope = currentModelProfile(
    new ConfigService({
      EMBEDDING_PROVIDER: "dashscope",
      EMBEDDING_MODEL: "text-embedding-v4",
      EMBEDDING_DIMENSIONS: 1024,
      EMBEDDING_TOKENIZER: "estimate:utf8-v1",
    }),
  );
  expect(dashscope).toEqual({
    provider: "dashscope",
    sendDimensions: true,
    model: "text-embedding-v4",
    revision: "api-v1",
    dimensions: 1024,
    tokenizer: "estimate:utf8-v1",
    chunkingVersion: "semantic-v2",
  });
  expect(profileFingerprint(dashscope)).toBe(
    "168e89dfc0b1806fe973e515d6676e325eb281ba22d3c29aced23906de2bd703",
  );
  const siliconflow = currentModelProfile(
    new ConfigService({
      EMBEDDING_PROVIDER: "siliconflow",
      EMBEDDING_MODEL: "BAAI/bge-m3",
      EMBEDDING_REVISION: "api-v1",
      EMBEDDING_DIMENSIONS: 1024,
      EMBEDDING_TOKENIZER: "estimate:utf8-v1",
    }),
  );
  expect(siliconflow).toEqual({
    provider: "siliconflow",
    baseUrl: "https://api.siliconflow.cn/v1",
    sendDimensions: false,
    model: "BAAI/bge-m3",
    revision: "api-v1",
    dimensions: 1024,
    tokenizer: "estimate:utf8-v1",
    chunkingVersion: "semantic-v2",
  });
  expect(profileFingerprint(siliconflow)).toBe(
    "732305b2647f8f41e200c2cf3a18de19febd4ebddb75d20290978e3b9704a1d3",
  );
});

test("stored profiles reject missing or legacy local model configuration", () => {
  const remote = currentModelProfile(
    new ConfigService({
      EMBEDDING_PROVIDER: "dashscope",
      EMBEDDING_MODEL: "text-embedding-v4",
      EMBEDDING_DIMENSIONS: 1024,
    }),
  );
  expect(requireStoredModelProfile(remote)).toEqual(remote);
  expect(() => requireStoredModelProfile(null)).toThrow(/缺少模型配置/);
  expect(() => requireStoredModelProfile(undefined)).toThrow(/缺少模型配置/);
  expect(() =>
    requireStoredModelProfile({ ...remote, provider: "local", dimensions: 384 }),
  ).toThrow(/本地向量索引已停用/);
  for (const value of [null, undefined, { ...remote, provider: "local" }]) {
    try {
      requireStoredModelProfile(value);
      throw new Error("expected rejection");
    } catch (error: any) {
      expect(error.getStatus()).toBe(409);
    }
  }
});

test("tokenizer only accepts built-in estimate and memory test identifiers", async () => {
  const memory = new TokenizerService(
    new ConfigService({ STORAGE_DRIVER: "memory", CHAT_TOKENIZER: "estimate:utf8-v1" }),
  );
  expect(await memory.count("中文😀", "estimate:utf8-v1")).toBe(
    Buffer.byteLength("中文😀", "utf8"),
  );
  expect(await memory.count("中文😀", "test:unicode-v1")).toBe(3);
  const windows = await memory.windows("abcde", 2, 0, "estimate:utf8-v1");
  expect(windows.map((w) => w.text)).toEqual(["ab", "cd", "e"]);
  await expect(memory.count("abc", "/models/tokenizer")).rejects.toThrow(/不支持的 tokenizer 标识/);
  await expect(memory.count("abc", "unknown-tokenizer")).rejects.toThrow(/不支持的 tokenizer 标识/);
  const production = new TokenizerService(
    new ConfigService({ STORAGE_DRIVER: "mysql", CHAT_TOKENIZER: "test:unicode-v1" }),
  );
  await expect(production.count("abc", "test:unicode-v1")).rejects.toThrow(/仅可用于 memory/);
});

test("env example only documents remote embedding indexes and built-in tokenizers", () => {
  const text = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
  expect(text).toMatch(/Only remote API embedding indexes are supported/i);
  expect(text).not.toMatch(/legacy 384D indexes remain readable/i);
  expect(text).not.toMatch(/local tokenizer directory/i);
  expect(text).toMatch(/estimate:utf8-v1/);
});
