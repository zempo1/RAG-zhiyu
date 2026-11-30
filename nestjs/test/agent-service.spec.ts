import { jest } from "@jest/globals";
import { AgentService } from "../src/modules/agent/agent.service";
import { AgentBudget } from "../src/modules/agent/graph/agent-budget";

describe("AgentService", () => {
  const scope = {
    userId: 1,
    knowledgeBaseId: 2,
    documents: [{ documentId: 3, filename: "a", indexRevisionId: 4 }],
  };
  const evidence = {
    evidenceId: "ev1",
    number: 0,
    documentId: 3,
    knowledgeBaseId: 2,
    versionId: 1,
    indexRevisionId: 4,
    chunkId: 1,
    filename: "a",
    text: "原文",
    location: null,
    score: 1,
  };
  it("uses keyword retrieval and retains original evidence through assessment", async () => {
    const retrieval: any = {
      createScope: jest.fn().mockResolvedValue(scope),
      verify: jest.fn(),
      open: jest.fn().mockResolvedValue({ scope }),
      search: jest
        .fn()
        .mockResolvedValue({ evidence: [evidence], channels: {}, degraded: [], candidates: [] }),
      pack: jest
        .fn()
        .mockResolvedValue({ sources: [{ ...evidence, number: 1 }], tokens: 10, complete: true }),
      context: (s: any[]) => s.map((x) => `[${x.number}] ${x.text}`).join("\n"),
    };
    const llm: any = {
      complete: jest
        .fn()
        .mockResolvedValueOnce(
          '{"intent":"search","complexity":"simple","subQuestions":["问题"],"ambiguous":false}',
        )
        .mockResolvedValueOnce(
          '{"supported":true,"missing":[],"conflicting":[],"subQuestions":[{"question":"问题","status":"supported","evidenceIds":["ev1"]}]}',
        ),
      invokeTools: jest
        .fn()
        .mockResolvedValueOnce({
          content: "",
          toolCalls: [{ id: "c1", name: "keyword_search", args: { query: "精确" } }],
        })
        .mockResolvedValueOnce({ content: "可以回答", toolCalls: [] }),
    };
    const service = new AgentService(
      retrieval,
      llm,
      {} as any,
      { get: () => undefined } as any,
      {} as any,
    );
    const result = await service.prepare("问题", 1, 2, {});
    expect(retrieval.search.mock.calls[0][2].strategy).toBe("keyword");
    expect(result.sources[0].text).toBe("原文");
    expect(result.diagnostics.agent.status).toBe("ready");
  });
  it("assesses evidence from each explicitly named page before deciding to read sequentially", async () => {
    const question = "第5、6页的实验结论是什么？";
    const session = { scope };
    const hits = [5, 6].map(page => ({
      ...evidence, evidenceId: "ev" + page, chunkId: page, location: { page }
    }));
    const retrieval: any = {
      createScope: async () => scope, verify: async () => {}, open: async () => session,
      searchPages: jest.fn().mockResolvedValue(hits),
      pack: async (items: any[]) => ({ sources: items, tokens: 20, complete: true }),
      context: () => "实验结论",
    };
    const llm: any = {
      complete: jest.fn().mockResolvedValueOnce(JSON.stringify({
        intent: "search", complexity: "simple", ambiguous: false, subQuestions: [question],
      })).mockResolvedValueOnce(JSON.stringify({
        supported: true, missing: [], conflicting: [],
        subQuestions: [{ question, status: "supported", evidenceIds: ["ev5", "ev6"] }],
      })),
      invokeTools: jest.fn(),
    };
    const service = new AgentService(retrieval, llm, {} as any, { get: () => undefined } as any, {} as any);
    const result = await service.prepare(question, 1, 2, {});
    expect(retrieval.searchPages.mock.calls[0].slice(0, 3)).toEqual([session, [5, 6], question]);
    expect(result.sources.map(s => s.location?.page)).toEqual([5, 6]);
    expect(llm.invokeTools).not.toHaveBeenCalled();
  });
  it("rejects extra fields before invoking a tool", async () => {
    const retrieval: any = {
      createScope: async () => scope,
      verify: async () => {},
      open: async () => ({ scope }),
      search: jest.fn(),
      pack: async () => ({ sources: [], tokens: 0 }),
      context: () => "",
    };
    const llm: any = {
      complete: async () =>
        '{"intent":"search","complexity":"simple","subQuestions":[],"ambiguous":false}',
      invokeTools: async () => ({
        content: "",
        toolCalls: [{ id: "x", name: "keyword_search", args: { query: "a", outside: true } }],
      }),
    };
    const service = new AgentService(
      retrieval,
      llm,
      {} as any,
      { get: () => undefined } as any,
      {} as any,
    );
    await expect(service.prepare("问题", 1, 2, {})).rejects.toThrow("非法工具参数");
    expect(retrieval.search).not.toHaveBeenCalled();
  });
  it("keeps incomplete search evidence available for a grounded answer", async () => {
    const retrieval: any = {
      createScope: async () => scope,
      verify: async () => {},
      open: async () => ({ scope }),
      search: async () => ({ evidence: [evidence] }),
      pack: async () => ({ sources: [{ ...evidence, number: 1 }], tokens: 1 }),
      context: () => "",
    };
    const llm: any = {
      complete: jest
        .fn<any>()
        .mockResolvedValueOnce(
          '{"intent":"search","complexity":"simple","subQuestions":[],"ambiguous":false}',
        )
        .mockResolvedValueOnce('{"supported":false,"missing":["缺口"],"conflicting":[]}'),
      invokeTools: jest
        .fn<any>()
        .mockResolvedValueOnce({
          content: "",
          toolCalls: [{ id: "x", name: "keyword_search", args: { query: "a" } }],
        })
        .mockResolvedValueOnce({ content: "回答", toolCalls: [] }),
    };
    const service = new AgentService(
      retrieval,
      llm,
      {} as any,
      { get: () => undefined } as any,
      {} as any,
    );
    const result = await service.prepare("问题", 1, 2, { evaluation: "single-round" });
    expect(result.directAnswer).toBeUndefined();
    expect(result.diagnostics.agent.status).toBe("partial");
  });
  it.each([
    { ids: ["invalid"], conflicting: [] },
    { ids: ["ev1"], conflicting: ["两份制度的现行报销上限冲突"] },
  ])("rejects an inconsistent positive assessment %j", async ({ ids, conflicting }) => {
    const retrieval: any = {
      createScope: async () => scope,
      verify: async () => {},
      open: async () => ({ scope }),
      search: async () => ({ evidence: [evidence] }),
      pack: async () => ({ sources: [{ ...evidence, number: 1 }], tokens: 1 }),
      context: () => "",
    };
    const llm: any = {
      complete: jest
        .fn<any>()
        .mockResolvedValueOnce(
          '{"intent":"search","complexity":"simple","subQuestions":["问题"],"ambiguous":false}',
        )
        .mockResolvedValueOnce(
          JSON.stringify({
            supported: true,
            conflicting,
            subQuestions: [{ question: "问题", status: "supported", evidenceIds: ids }],
          }),
        ),
      invokeTools: jest
        .fn<any>()
        .mockResolvedValueOnce({
          content: "",
          toolCalls: [{ id: "x", name: "keyword_search", args: { query: "a" } }],
        })
        .mockResolvedValueOnce({ content: "答复", toolCalls: [] }),
    };
    const service = new AgentService(
      retrieval,
      llm,
      {} as any,
      { get: () => undefined } as any,
      {} as any,
    );
    const result = await service.prepare("问题", 1, 2, { evaluation: "single-round" });
    expect(result.diagnostics.agent.stopReason).toBe("insufficient_evidence");
    expect(result.sources.map((source: any) => source.evidenceId)).toEqual(["ev1"]);
    expect(result.prompt).not.toContain("invalid");
    if (conflicting.length) expect(result.prompt).toContain(conflicting[0]);
  });
  it("keeps an indirectly referenced previous version in the planner's scope", async () => {
    const documents = [
      { documentId: 3, filename: "制度2025.pdf", indexRevisionId: 4 },
      { documentId: 4, filename: "制度2024.pdf", indexRevisionId: 5 },
    ];
    const complete = jest
      .fn<any>()
      .mockResolvedValue(
        '{"intent":"compare","complexity":"simple","subQuestions":[],"ambiguous":true}',
      );
    const retrieval = {
      createScope: async () => ({ ...scope, documents }),
      verify: async () => {},
      pack: async () => ({ sources: [] }),
      context: () => "",
    };
    const service = new AgentService(
      retrieval as any,
      { complete } as any,
      {} as any,
      { get: () => undefined } as any,
      {} as any,
    );
    await service.prepare("对比制度2025.pdf和上一版", 1, 2);
    expect(complete.mock.calls[0][0]).toContain("制度2024.pdf");
  });
  it("keeps the last question, answer and citation reference after a long Chinese reply", async () => {
    const retrieval = {
      createScope: async () => scope,
      verify: async () => {},
      pack: async () => ({ sources: [] }),
      context: () => "",
    };
    const llm = {
      complete: jest
        .fn<any>()
        .mockRejectedValueOnce(Object.assign(new Error("temporarily unavailable"), { status: 503 }))
        .mockResolvedValueOnce(
          '{"intent":"general","complexity":"simple","subQuestions":[],"ambiguous":false}',
        ),
    };
    const service = new AgentService(
      retrieval as any,
      llm as any,
      {} as any,
      { get: () => undefined } as any,
      {} as any,
    );
    const result = await service.prepare("那上一版呢？", 1, 2, {
      history: [
        { role: "user", content: "报销上限是多少？" },
        {
          role: "assistant",
          content: "上限800元。" + "中".repeat(800),
          citations: [{ ...evidence, number: 1, filename: "制度.pdf", text: "据".repeat(4000) }],
        },
      ],
    });
    expect(result.prompt).toContain("报销上限是多少");
    expect(result.prompt).toContain("上限800元");
    expect(result.prompt).toContain("制度.pdf");
    expect(result.prompt).not.toContain("据".repeat(4000));
  });
  it("accepts a resolved version comparison without requiring evidence from an unrelated file", async () => {
    const documents = ["制度2025.pdf", "制度2024.pdf", "设备.pdf"].map((filename, i) => ({
      filename,
      documentId: 3 + i,
      indexRevisionId: 4 + i,
    }));
    const sources = documents.slice(0, 2).map((doc, i) => ({
      ...evidence,
      ...doc,
      number: i + 1,
      evidenceId: "version" + i,
    }));
    const retrieval = {
      createScope: async () => ({ ...scope, documents }),
      verify: async () => {},
      open: async () => ({ scope: { ...scope, documents } }),
      search: async () => ({ evidence: sources }),
      pack: async () => ({ sources }),
      context: () => "",
    };
    const llm = {
      complete: jest
        .fn<any>()
        .mockResolvedValueOnce(
          JSON.stringify({
            intent: "compare",
            complexity: "simple",
            subQuestions: ["上限变化"],
            ambiguous: false,
            targetDocumentIds: [],
          }),
        )
        .mockResolvedValueOnce(
          JSON.stringify({
            supported: true,
            comparisonDocumentIds: [3, 4],
            subQuestions: [
              { question: "上限变化", status: "supported", evidenceIds: ["version0", "version1"] },
            ],
          }),
        ),
      invokeTools: jest
        .fn<any>()
        .mockResolvedValueOnce({
          content: "",
          toolCalls: [{ id: "lookup", name: "keyword_search", args: { query: "上限" } }],
        })
        .mockResolvedValueOnce({ content: "", toolCalls: [] }),
    };
    const service = new AgentService(
      retrieval as any,
      llm as any,
      {} as any,
      { get: () => undefined } as any,
      {} as any,
    );
    const result = await service.prepare("对比制度2025.pdf和上一版的上限", 1, 2, {
      evaluation: "single-round",
    });
    expect(result.diagnostics.agent.stopReason).toBe("supported");
  });
  it("continues inside an oversized original chunk using the returned offset", async () => {
    const retrieval: any = {
      verify: async () => {},
      read: async () => ({
        evidence: [{ ...evidence, text: "a".repeat(3000), location: { start: 0, end: 3000 } }],
        complete: true,
      }),
      original: (e: any) => ({ ...e, evidenceId: "ev-" + e.location.start }),
    };
    const service: any = new AgentService(
      retrieval,
      {} as any,
      {} as any,
      { get: () => undefined } as any,
      {} as any,
    );
    const state: any = { scope, evidence: [] };
    const first = JSON.parse(
      (await service.tool({ name: "read_document", args: { documentId: 3 } }, state, {}, {}))
        .output,
    );
    expect(first.nextOffset).toBe(1200);
    const next = JSON.parse(
      (
        await service.tool(
          { name: "read_document", args: { documentId: 3, offset: first.nextOffset } },
          state,
          {},
          {},
        )
      ).output,
    );
    expect(next.evidence[0].evidenceId).toBe("ev-1200");
    expect(next.nextOffset).toBe(2400);
  });
  it("resumes a journaled tool result without running it again", async () => {
    const retrieval: any = {
      verify: jest.fn<any>(),
      open: jest.fn<any>(),
      search: jest.fn<any>(),
      pack: async () => ({ sources: [{ ...evidence, number: 1 }], tokens: 1, complete: true }),
      context: () => "",
    };
    const llm: any = {
      invokeTools: async () => ({ content: "已完成", toolCalls: [] }),
      complete: async () =>
        '{"supported":true,"subQuestions":[{"question":"问题","status":"supported","evidenceIds":["ev1"]}]}',
    };
    const call = { id: "x", name: "keyword_search", args: { query: "a" } };
    const snapshot: any = {
      engine: "agentic-v1",
      userId: 1,
      knowledgeBaseId: 2,
      question: "问题",
      runId: 7,
      scope,
      plan: { intent: "search", complexity: "simple", subQuestions: ["问题"] },
      steps: [],
      budget: AgentBudget.initial(),
      phase: "tool",
      evidence: [evidence],
      messages: [],
      pending: [call],
      journal: { [JSON.stringify([call.name, call.args])]: '{"evidence":[]}' },
      noProgress: 0,
      roundEvidenceCount: 0,
      repairUsed: false,
      history: [],
    };
    const result = await new AgentService(
      retrieval,
      llm,
      {} as any,
      { get: () => undefined } as any,
      {} as any,
    ).resume(snapshot, { background: true });
    expect(retrieval.search).not.toHaveBeenCalled();
    expect(result.requiresAsync).toBe(false);
    expect(result.agentSnapshot.budget.calls).toBe(0);
  });
});
