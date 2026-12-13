import { ConfigService } from "@nestjs/config";
import { MemoryStore } from "../src/persistence/memory.store";
import { TokenizerService } from "../src/modules/embeddings/tokenizer.service";
import { QuizRunner } from "../src/modules/quizzes/generation/quiz-runner";
import { QuizHistory } from "../src/modules/quizzes/generation/quiz-history";
import {
  documentStructureQuestionReason,
  normalizeQuestions,
} from "../src/modules/quizzes/quiz-data";

const config = new ConfigService({
  JWT_SECRET: "test-secret",
  STORAGE_DRIVER: "memory",
  CHAT_CONTEXT_TOKENS: 16000,
  CHAT_OUTPUT_TOKENS: 4096,
});

const question = (stem: string) => ({
  type: "SINGLE",
  stem,
  knowledgePoint: "刺胞动物的类群",
  options: ["A", "B", "C", "D"].map((id) => ({ id, text: `选项${id}` })),
  correctOptionIds: ["A"],
  explanation: "刺胞动物门分为水螅纲、钵水母纲和珊瑚纲。",
  optionExplanations: { A: "正确", B: "错误", C: "错误", D: "错误" },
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
    location: { page: 10, paragraph: 1, heading: "刺胞动物", headingPath: ["第2章 动物"] },
  });
  await store.save("tasks", {
    id: 1,
    kind: "quiz",
    userId: 1,
    knowledgeBaseId: 1,
    documentId: 1,
    indexRevisionId: 1,
    status: "queued",
    payload: { versionId: 1, filename: "test.md", singleCount: 1, multipleCount: 0 },
    executionToken: null,
  });
  return store;
}

describe("测验只考知识点，不考文档结构", () => {
  it("出题提示不向模型泄露页码和章节标题，并明确禁止结构题", async () => {
    const store = await fixture();
    const prompts: string[] = [];
    await new QuizRunner(
      store,
      {
        complete: async (prompt: string) => {
          prompts.push(prompt);
          return JSON.stringify({ questions: [question("刺胞动物门包括哪些纲？")] });
        },
      } as any,
      config,
      new TokenizerService(config),
    ).process(1);
    const [prompt] = prompts;
    expect(prompt).toContain("刺胞动物门包括水螅纲");
    expect(prompt).toContain("页码");
    expect(prompt).toContain("章节标题");
    expect(prompt).toMatch(/文档结构/);
    expect(prompt).not.toMatch(/"page"\s*:/);
    expect(prompt).not.toMatch(/"heading"\s*:/);
    expect(prompt).not.toMatch(/"location"\s*:/);
    expect((await store.get("tasks", 1))?.status).toBe("completed");
  });

  it("页码或章节标题类题目被拒绝，修复后改为知识点题", async () => {
    const store = await fixture();
    const prompts: string[] = [];
    await new QuizRunner(
      store,
      {
        complete: async (prompt: string) => {
          prompts.push(prompt);
          return JSON.stringify({
            questions: [
              question(
                prompts.length === 1
                  ? "根据原文，第10页出现的标题内容是什么？"
                  : "刺胞动物门包括哪些纲？",
              ),
            ],
          });
        },
      } as any,
      config,
      new TokenizerService(config),
    ).process(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("请重点修正");
    expect(prompts[1]).toMatch(/页码|章节|文档结构/);
    const [quiz] = await store.list("quizzes");
    expect(quiz.questions[0].stem).toBe("刺胞动物门包括哪些纲？");
    expect((await store.get("tasks", 1))?.status).toBe("completed");
  });

  it("模型坚持输出结构题时整批失败且不保存", async () => {
    const store = await fixture();
    await new QuizRunner(
      store,
      {
        complete: async () =>
          JSON.stringify({
            questions: [question("“刺胞动物”这一内容归属于下列哪一章？")],
          }),
      } as any,
      config,
      new TokenizerService(config),
    ).process(1);
    const task = await store.get("tasks", 1);
    expect(task?.status).toBe("failed");
    expect(task?.error).toMatch(/页码|章节|文档结构/);
    expect(await store.list("quizzes")).toHaveLength(0);
  });

  it("结构题判定覆盖页码、章节、标题和目录，不误伤知识点题", () => {
    for (const stem of [
      "根据原文，第10页标题涉及哪一类生物及其包含的类群？",
      "根据原文，第14页出现的标题内容是什么？",
      "原文中“花的观赏性状”这一内容归属于下列哪一章？",
      "根据原文第31页内容，下列哪些说法有原文依据？",
      "第2章的目录包括哪些内容？",
      "本文的页眉写的是什么？",
    ])
      expect(documentStructureQuestionReason(stem)).not.toBe("");
    for (const stem of [
      "刺胞动物门包括哪些纲？",
      "拥有马鞍型龟甲的加拉帕戈斯象龟生活在什么环境？",
      "植物感受低温诱导开花的部位是哪里？",
      "下列哪一部分是鱼类进行气体交换的器官？",
    ])
      expect(documentStructureQuestionReason(stem)).toBe("");
  });

  it("旧的结构题不再作为示例传给模型", () => {
    const legacy = {
      ...question("根据原文，第14页出现的标题内容是什么？"),
      evidence: [{ chunkId: 1, quote: "刺胞动物门包括水螅纲" }],
    };
    const history = new QuizHistory([{ id: 9, questions: [legacy] }]);
    expect(
      history.examples([{ id: 1, text: "刺胞动物门包括水螅纲、钵水母纲和珊瑚纲。" }]),
    ).toEqual([]);
  });

  it("校验阶段直接拒绝结构题", () => {
    const chunks = [{ id: 1, text: "刺胞动物门包括水螅纲、钵水母纲和珊瑚纲。" }];
    expect(() =>
      normalizeQuestions(
        [question("第10页标题涉及哪一类生物及其包含的类群？")],
        1,
        0,
        chunks,
      ),
    ).toThrow(/页码|章节|文档结构/);
    expect(() =>
      normalizeQuestions([question("刺胞动物门包括哪些纲？")], 1, 0, chunks),
    ).not.toThrow();
  });
});
