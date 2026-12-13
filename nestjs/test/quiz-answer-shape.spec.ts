import { ConfigService } from "@nestjs/config";
import { MemoryStore } from "../src/persistence/memory.store";
import { TokenizerService } from "../src/modules/embeddings/tokenizer.service";
import { QuizRunner } from "../src/modules/quizzes/generation/quiz-runner";
import { normalizeQuestions } from "../src/modules/quizzes/quiz-data";

const config = new ConfigService({
  JWT_SECRET: "test-secret",
  STORAGE_DRIVER: "memory",
  CHAT_CONTEXT_TOKENS: 16000,
  CHAT_OUTPUT_TOKENS: 4096,
});

const question = (type: string, stem: string, correct: string[]) => ({
  type,
  stem,
  knowledgePoint: "刺胞动物的类群",
  options: ["A", "B", "C", "D"].map((id) => ({ id, text: `选项${id}` })),
  correctOptionIds: correct,
  explanation: "解释",
  optionExplanations: { A: "原因", B: "原因", C: "原因", D: "原因" },
  evidence: [{ sourceId: "s1_0" }],
});

async function fixture() {
  const store = new MemoryStore();
  await store.save("knowledgeBases", { id: 1, userId: 1 });
  await store.save("documents", {
    id: 1,
    userId: 1,
    knowledgeBaseId: 1,
    activeVersionId: 1,
    activeIndexRevisionId: 1,
  });
  await store.save("indexRevisions", { id: 1, documentId: 1, versionId: 1 });
  await store.save("chunks", {
    id: 1,
    documentId: 1,
    versionId: 1,
    indexRevisionId: 1,
    chunkIndex: 0,
    text: "刺胞动物门包括水螅纲、钵水母纲和珊瑚纲，均营固着或浮游生活。",
  });
  await store.save("tasks", {
    id: 1,
    kind: "quiz",
    userId: 1,
    knowledgeBaseId: 1,
    documentId: 1,
    indexRevisionId: 1,
    status: "queued",
    payload: { versionId: 1, filename: "test.md", singleCount: 0, multipleCount: 1 },
    executionToken: null,
  });
  return store;
}

describe("正确答案数量不符时给出可修复的具体原因", () => {
  const chunks = [{ id: 1, text: "刺胞动物门包括水螅纲、钵水母纲和珊瑚纲。" }];
  it("多选题只有 1 个正确答案时指明题号、题型和应有数量", () => {
    expect(() =>
      normalizeQuestions(
        [question("MULTIPLE", "刺胞动物门包括哪些纲？", ["A"])],
        0,
        1,
        chunks,
      ),
    ).toThrow(/第 1 题.*多选.*1 个正确答案.*2～3 个/);
  });
  it("单选题给出多个正确答案时指明题型", () => {
    expect(() =>
      normalizeQuestions(
        [question("SINGLE", "刺胞动物门包括哪些纲？", ["A", "B"])],
        1,
        0,
        chunks,
      ),
    ).toThrow(/第 1 题.*单选.*2 个正确答案.*恰好 1 个/);
  });
  it("多选题给出 4 个正确答案时同样被拒绝", () => {
    expect(() =>
      normalizeQuestions(
        [question("MULTIPLE", "刺胞动物门包括哪些纲？", ["A", "B", "C", "D"])],
        0,
        1,
        chunks,
      ),
    ).toThrow(/4 个正确答案/);
  });
  it("符合题型要求的多选题正常通过", () => {
    expect(() =>
      normalizeQuestions(
        [question("MULTIPLE", "刺胞动物门包括哪些纲？", ["A", "B"])],
        0,
        1,
        chunks,
      ),
    ).not.toThrow();
  });

  it("修复提示带上具体缺陷，改写合格后照常发布", async () => {
    const store = await fixture();
    const prompts: string[] = [];
    await new QuizRunner(
      store,
      {
        complete: async (prompt: string) => {
          prompts.push(prompt);
          return JSON.stringify({
            questions: [
              prompts.length === 1
                ? question("MULTIPLE", "刺胞动物门包括哪些纲？", ["A"])
                : question("MULTIPLE", "刺胞动物门包括哪些纲？", ["A", "B"]),
            ],
          });
        },
      } as any,
      config,
      new TokenizerService(config),
    ).process(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("请重点修正");
    expect(prompts[1]).toMatch(/多选.*1 个正确答案/);
    expect((await store.get("tasks", 1))?.status).toBe("completed");
    expect((await store.list("quizzes"))[0].questions[0].correctOptionIds).toEqual(["A", "B"]);
  });

  it("连续给出错误数量时任务失败并说明具体原因", async () => {
    const store = await fixture();
    await new QuizRunner(
      store,
      {
        complete: async () =>
          JSON.stringify({
            questions: [question("MULTIPLE", "刺胞动物门包括哪些纲？", ["A"])],
          }),
      } as any,
      config,
      new TokenizerService(config),
    ).process(1);
    const task = await store.get("tasks", 1);
    expect(task?.status).toBe("failed");
    expect(task?.error).toMatch(/多选.*1 个正确答案/);
    expect(await store.list("quizzes")).toHaveLength(0);
  });
});
