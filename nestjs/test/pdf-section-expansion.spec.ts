import { pdfSectionEvidence, pdfSectionQueryMayMatch } from "../src/modules/rag/citations/pdf-section-evidence";
import type { Citation } from "../src/modules/rag/citations/citations";

/** 一行一个锚点，模拟 pdfjs 的文本行；text 与 start/end 严格对齐。 */
function chunk(
  id: number,
  page: number,
  start: number,
  lines: { text: string; y: number }[],
): Citation {
  const text = lines.map((line) => line.text).join("\n");
  let offset = 0;
  const anchors = lines.map((line) => {
    const from = start + offset;
    const to = from + line.text.length;
    offset += line.text.length + 1;
    return {
      kind: "native" as const,
      page,
      start: from,
      end: to,
      rects: [[0.1, line.y, 0.9, line.y + 0.01]] as [number, number, number, number][],
    };
  });
  return {
    number: 0,
    documentId: 51,
    knowledgeBaseId: 6,
    versionId: 50,
    indexRevisionId: 81,
    chunkId: id,
    chunkIds: [id],
    filename: "1_生命的律动.pdf",
    text,
    location: { page, start, end: start + text.length, contentType: "native", anchors } as any,
    score: 1,
  };
}

const heading = chunk(26342, 10, 11738, [{ text: "(三) 环节动物【椰树管虫、四脊旋鳃虫】", y: 0.2 }]);
const shape = chunk(26343, 10, 11760, [{ text: "1. 外形：最先出现身体分节和真体腔的动物。", y: 0.22 }]);
const features = chunk(26344, 10, 11846, [
  { text: "2. 主要特征：", y: 0.24 },
  { text: "（1）. 出现体节，为同律分节", y: 0.25 },
  { text: "（2）. 具有真体腔", y: 0.26 },
  { text: "（3）. 具有附肢形式的疣足", y: 0.27 },
  { text: "（4）. 出现典型的闭管式循环系统", y: 0.28 },
  { text: "（5）. 出现后肾管的排泄系统", y: 0.29 },
  { text: "（6）. 具有链状的神经系统", y: 0.3 },
]);
const category = chunk(26345, 10, 11967, [{ text: "3. 分类：多毛纲；寡毛纲；蛭纲", y: 0.32 }]);
const next = chunk(26346, 10, 11985, [{ text: "(四) 棘皮动物【木节羽星科】", y: 0.34 }]);
const nextBody = chunk(26347, 10, 12002, [{ text: "1. 外形：是无颈椎动物中最高级的类群。", y: 0.36 }]);

describe("PDF section expansion for Chinese parenthesized headings", () => {
  it("recognizes （三） style headings as section starts", () => {
    const section = pdfSectionEvidence(heading, [heading, shape, features, category, next, nextBody], "环节动物的主要特征");
    expect(section).toBeDefined();
    expect(section!.sectionTitle).toBe("环节动物");
    expect(section!.text).toContain("出现体节，为同律分节");
    expect(section!.text).toContain("具有链状的神经系统");
    expect(section!.text).not.toContain("棘皮动物");
  });

  it("matches a short entity title against a longer question", () => {
    expect(pdfSectionQueryMayMatch("(三) 环节动物【椰树管虫、四脊旋鳃虫】", "环节动物的主要特征")).toBe(true);
  });
});
