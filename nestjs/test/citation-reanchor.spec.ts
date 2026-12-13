import { normalizeCitations } from "../src/modules/rag/citations/citations";
import type { Citation } from "../src/modules/rag/citations/citations";

const source = (number: number, text: string, page: number): Citation =>
  ({
    number,
    documentId: 1,
    knowledgeBaseId: 1,
    versionId: 1,
    indexRevisionId: 1,
    chunkId: 1000 + number,
    filename: "a.pdf",
    text,
    location: { page, start: 0, end: text.length, anchors: [] },
    score: 1,
  }) as Citation;

const formula = "2\\mathrm{H_2O}\\xrightarrow{\\text{光子}}4\\mathrm{e^-}+\\mathrm{O_2}+4\\mathrm{H^+}";

describe("citation re-anchoring", () => {
  it("moves a marker to the only source that actually contains the quoted formula", () => {
    const sources = [
      source(6, "四部曲：脱氢、水合、脱氢、硫解", 19),
      source(44, "[公式]\n2H₂O 光子→ 4e⁻ + O₂ + 4H⁺\n" + formula.replace(/\+/g, " + "), 6),
    ];
    const result = normalizeCitations(
      "原文中与“水裂解”直接相关的公式见第6页的已核对公式转写：\n\\[\n" +
        formula +
        "\n\\]\n[6]",
      sources,
    );
    expect(result.answer).toContain("[44]");
    expect(result.answer).not.toContain("[6]");
    expect(result.citations.map((c) => c.number)).toEqual([44]);
    expect(result.citations[0].location?.page).toBe(6);
  });

  it("keeps the marker when it already points at the source containing the quote", () => {
    const sources = [
      source(6, "四部曲：脱氢、水合、脱氢、硫解", 19),
      source(44, "[公式]\n" + formula, 6),
    ];
    const result = normalizeCitations("公式如下：\n\\[\n" + formula + "\n\\]\n[44]", sources);
    expect(result.answer).toContain("[44]");
    expect(result.citations.map((c) => c.number)).toEqual([44]);
  });

  it("keeps the marker when the quote matches more than one source", () => {
    const sources = [
      source(6, "四部曲：脱氢、水合、脱氢、硫解", 19),
      source(44, "[公式]\n" + formula, 6),
      source(45, "[公式]\n" + formula, 6),
    ];
    const result = normalizeCitations("公式如下：\n\\[\n" + formula + "\n\\]\n[6]", sources);
    expect(result.answer).toContain("[6]");
    expect(result.citations.map((c) => c.number)).toEqual([6]);
  });

  it("leaves answers without a quoted literal untouched", () => {
    const sources = [source(6, "四部曲：脱氢、水合、脱氢、硫解", 19), source(1, "别的内容", 6)];
    const result = normalizeCitations("结论[6]。", sources);
    expect(result.answer).toBe("结论[6]。");
    expect(result.citations.map((c) => c.number)).toEqual([6]);
  });
});
