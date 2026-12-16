import { RetrievalService } from "../src/modules/rag/retrieval/retrieval.service";

const retrieval = new RetrievalService({} as any, {} as any, {} as any, {} as any);

function citation(chunkId: number, text: string) {
  return {
    number: 0,
    documentId: 1,
    knowledgeBaseId: 1,
    versionId: 1,
    indexRevisionId: 1,
    chunkId,
    chunkIds: [chunkId],
    filename: "doc.pdf",
    text,
    score: 1,
    location: {
      page: 1,
      paragraph: 1,
      heading: null,
      start: chunkId * 10,
      end: chunkId * 10 + text.length,
      contentType: "native",
      sourceUnitId: "unit-1",
      anchorVersion: 1,
      anchors: [
        { page: 1, start: chunkId * 10, end: chunkId * 10 + text.length, kind: "native", rects: [[0.1, 0.1, 0.9, 0.2]] },
      ],
    },
  };
}

it("merges chunks from the same paragraph SourceUnit into one citation", () => {
  const first = citation(1, "第一句。");
  const second = citation(2, "第一句。第二句。");
  const result = retrieval.citationEvidence([first as any, second as any]);
  expect(result).toHaveLength(1);
  expect(result[0].text).toBe("第一句。第二句。");
  expect(result[0].chunkIds).toEqual([1, 2]);
  expect(result[0].location?.sourceUnitId).toBe("unit-1");
});
