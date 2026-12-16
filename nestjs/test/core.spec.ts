import { validateConfig } from "../src/config/configuration";
import { InMemoryVectorStore } from "../src/modules/vector-store/in-memory-vector-store.service";
import { RagService } from "../src/modules/rag/rag.service";
import { ChatService } from "../src/modules/chat/chat.service";
import { NO_CONTEXT_ANSWER } from "../src/modules/rag/citations/citations";
import { pipeline } from "./helpers/pipeline";

describe("configuration", () => {
  it("defaults to mysql and rejects missing database secrets", () => {
    expect(() => validateConfig({})).toThrow("DB_PASSWORD");
    expect(validateConfig({ STORAGE_DRIVER: "memory", JWT_SECRET: "x".repeat(32) }).PORT).toBe(
      8080,
    );
    expect(() =>
      validateConfig({ STORAGE_DRIVER: "memory", JWT_SECRET: "x".repeat(32), PORT: "0" }),
    ).toThrow("PORT");
  });
});

describe("vector storage and RAG", () => {
  const segment = (text: string, userId: number, chunkIndex = 0) => ({
    text,
    userId,
    documentId: 1,
    filename: "a.md",
    chunkIndex,
  });
  it("normalizes cosine scores, ranks and rejects dimension mismatches atomically", () => {
    const store = new InMemoryVectorStore();
    store.addAll(
      [
        [1, 0],
        [0, 1],
        [-1, 0],
      ],
      [segment("a", 1), segment("b", 1, 1), segment("c", 2)],
    );
    expect(store.search([1, 0], 10, 0.5).map((x) => [x.segment.text, x.score])).toEqual([
      ["a", 1],
      ["b", 0.5],
    ]);
    expect(() => store.addAll([[1, 0], [1]], [segment("d", 1), segment("e", 1)])).toThrow();
    expect(store.search([1, 0], 10, 0).length).toBe(3);
  });
  it("does not call the model or fall back to an ungrounded answer for an empty library", async () => {
    const p = await pipeline();
    try {
      const rag = new RagService(p.embeddings as any, p.vectors, p.store, p.libraries);
      const chat = new ChatService(rag, {
        complete: async () => {
          throw new Error("must not call");
        },
      } as any);
      expect(await chat.chat("问题", 1)).toMatchObject({
        answer: NO_CONTEXT_ANSWER,
        citations: [],
      });
    } finally {
      await p.cleanup();
    }
  });
});
