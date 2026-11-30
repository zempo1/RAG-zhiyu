import { pdfSectionEvidence } from "../src/modules/rag/citations/pdf-section-evidence";
import type { Citation } from "../src/modules/rag/citations/citations";
import type { PdfSourceAnchor } from "../src/modules/documents/parsers/parsed-document";

function source(page: number, lines: [string, number, number?][]): Citation {
  const start = page * 1000,
    anchors: PdfSourceAnchor[] = [];
  let text = "";
  for (const [value, y, x = 0.08] of lines) {
    const offset = start + text.length;
    anchors.push({
      page,
      start: offset,
      end: offset + value.length,
      kind: "native",
      rects: [[x, y, x + 0.35, y + 0.012]],
    });
    text += value + "\n";
  }
  return {
    number: 0,
    documentId: 1,
    versionId: 1,
    indexRevisionId: 1,
    chunkId: page,
    filename: "手册.pdf",
    text,
    score: 1,
    location: {
      page,
      start,
      end: start + text.length,
      heading: null,
      paragraph: 1,
      contentType: "native",
      anchors,
      anchorVersion: 1,
    },
  };
}

it("returns the list across the break, retaining only the heading and its own source anchors", () => {
  const left = source(2, [
    ["手册页眉", 0.04],
    [" 前一节的结论", 0.74],
    ["5.设备保养需要哪些材料？", 0.77],
    [" 无纺布", 0.8],
    [" 清洁剂", 0.83],
    ["2", 0.93],
  ]);
  const right = source(3, [
    ["手册页眉", 0.04],
    [" 防护手套", 0.1],
    [" 废弃物袋", 0.13],
    ["6.设备保养的流程：", 0.16],
    [" 关机", 0.19],
  ]);
  const grouped = pdfSectionEvidence(left, [left, right], "哪些章节提到设备保养需要哪些材料");
  expect(grouped?.text).toBe("设备保养需要哪些材料？\n- 无纺布\n- 清洁剂\n- 防护手套\n- 废弃物袋");
  expect(grouped?.location?.anchors?.map((a) => [a.page, a.rects[0][1]])).toEqual([
    [2, 0.77],
    [2, 0.8],
    [2, 0.83],
    [3, 0.1],
    [3, 0.13],
  ]);
  for (const part of grouped!.sourceSegments!) {
    const original = part.location.page === 2 ? left : right;
    expect(
      original.text.slice(
        part.location.start - original.location!.start,
        part.location.end - original.location!.start,
      ),
    ).toBe(part.text);
  }
});

it("follows incrementing numbered items and stops at a new numbering sequence", () => {
  const left = source(2, [
    ["5.设备保养需要哪些材料", 0.77],
    ["（1）无纺布", 0.8],
    ["（2）清洁剂", 0.84],
  ]);
  const right = source(3, [
    ["（3）防护手套", 0.11],
    ["（4）收纳袋", 0.15],
  ]);
  expect(pdfSectionEvidence(left, [left, right], "设备保养需要哪些材料")?.text).toContain("收纳袋");
  const newSection = source(3, [
    ["（1）登记", 0.11],
    ["（2）处理", 0.15],
  ]);
  expect(pdfSectionEvidence(left, [left, newSection], "设备保养需要哪些材料")?.text).not.toContain(
    "登记",
  );
});

it("extends interrupted prose only while the next page starts on the same margin", () => {
  const left = source(2, [
    ["5.设备保养需要注意的地方", 0.78],
    ["使用过的布料要放入", 0.83],
  ]);
  const same = source(3, [
    ["规定的收纳箱。", 0.11],
    ["6.清洁工具说明", 0.16],
  ]);
  const different = source(3, [["下一段完全无关的内容", 0.11, 0.32]]);
  expect(pdfSectionEvidence(left, [left, same], "设备保养需要注意的地方")?.text).toContain(
    "规定的收纳箱",
  );
  expect(pdfSectionEvidence(left, [left, different], "设备保养需要注意的地方")).toBeUndefined();
});
