import { RetrievalService } from "../src/modules/rag/retrieval/retrieval.service";

it("retrieves existing table chunks by the heading stored in embeddingText", async () => {
  const chunk = {
    id: 1,
    documentId: 52,
    versionId: 51,
    indexRevisionId: 101,
    chunkIndex: 0,
    text: "| 0期 | 原位癌 |\n| --- | --- |\n| ⅠA期 | T1，N0，M0 |",
    location: {
      page: 24,
      paragraph: 1,
      heading: "2002 肺癌国际分期（UICC ）",
      headingPath: ["2002 肺癌国际分期（UICC ）"],
      start: 0,
      end: 50,
      contentType: "table",
      sourceUnitId: "docling:#/tables/2",
      sourceUnitType: "table",
      locations: [{ page: 24, bbox: [0.1, 0.7, 0.9, 0.9] }],
      anchors: [{ page: 24, start: 0, end: 50, kind: "region", rects: [[0.1, 0.7, 0.9, 0.9]] }],
    },
    retrievalMetadata: {
      embeddingText:
        "| 0期 | 原位癌 |\n| --- | --- |\n| ⅠA期 | T1，N0，M0 |\n\n相关正文：\n2002 肺癌国际分期（UICC ）",
      // Old indexes only stored the table body terms and omitted the heading.
      terms: { "0": 1, 期: 2, 原位: 1, 癌: 1, ia: 1, t1: 1, n0: 1, m0: 1 },
      parentId: "docling:#/tables/2",
      parentText: "| 0期 | 原位癌 |\n| --- | --- |\n| ⅠA期 | T1，N0，M0 |",
      parentLocation: {
        page: 24,
        paragraph: 1,
        heading: "2002 肺癌国际分期（UICC ）",
        headingPath: ["2002 肺癌国际分期（UICC ）"],
        start: 0,
        end: 50,
        contentType: "table",
        sourceUnitId: "docling:#/tables/2",
        sourceUnitType: "table",
        locations: [{ page: 24, bbox: [0.1, 0.7, 0.9, 0.9] }],
        anchors: [{ page: 24, start: 0, end: 50, kind: "region", rects: [[0.1, 0.7, 0.9, 0.9]] }],
      },
    },
  };
  const session: any = {
    scope: {
      userId: 1,
      knowledgeBaseId: 6,
      documents: [{ documentId: 52, filename: "notes.pdf", indexRevisionId: 101 }],
    },
    chunks: [chunk],
    documents: [],
    byChunk: new Map([[chunk.id, chunk]]),
    byDoc: new Map([[52, { id: 52, filename: "notes.pdf" }]]),
    revisions: new Map([[101, {}]]),
  };
  const service = new RetrievalService(
    null as any,
    null as any,
    null as any,
    null as any,
  );
  service.verify = async () => {};
  const result = await service.search(session, "肺癌的国际分期", { strategy: "keyword" });
  expect(result.evidence.map((item) => item.location?.sourceUnitId)).toContain(
    "docling:#/tables/2",
  );
});
