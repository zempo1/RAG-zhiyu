import test from "node:test";
import assert from "node:assert/strict";

const progress = await import("../src/utils/index-progress.ts").catch(() => ({}));

const counts = (completed = 0, total = null) => ({ completed, total });
const baseProgress = (overrides = {}) => ({
  pages: counts(),
  regions: counts(),
  embedding: counts(),
  indexing: counts(),
  ...overrides,
});

test("whole-document parsing shows an indeterminate state until Docling reports pages", () => {
  assert.equal(typeof progress.isWholeDocumentParsing, "function");
  assert.equal(progress.isWholeDocumentParsing(baseProgress({ wholeDocument: true })), true);
  assert.equal(
    progress.isWholeDocumentParsing(baseProgress({ wholeDocument: true, pages: counts(35, 35) })),
    false,
  );
  assert.equal(progress.isWholeDocumentParsing(baseProgress()), false);
});

test("Docling hides the recognition-region counter and keeps meaningful counters", () => {
  assert.equal(typeof progress.visibleIndexStages, "function");
  assert.deepEqual(
    progress.visibleIndexStages(baseProgress({ wholeDocument: true })).map(([key]) => key),
    ["pages", "embedding", "indexing"],
  );
  assert.deepEqual(
    progress.visibleIndexStages(baseProgress()).map(([key]) => key),
    ["pages", "regions", "embedding", "indexing"],
  );
});

test("keeps progress active while vector embedding or writing is still running", () => {
  assert.equal(typeof progress.isIndexProgressActive, "function");
  assert.equal(
    progress.isIndexProgressActive(
      baseProgress({
        pages: counts(42, 42),
        embedding: counts(540, null),
        indexing: counts(540, null),
      }),
    ),
    true,
  );
  assert.equal(
    progress.isIndexProgressActive(
      baseProgress({
        pages: counts(42, 42),
        regions: counts(0, 0),
        embedding: counts(540, 540),
        indexing: counts(540, 540),
      }),
    ),
    false,
  );
  assert.equal(
    progress.isIndexProgressActive(
      baseProgress({
        pages: counts(42, 42),
        regions: counts(0, 0),
        embedding: counts(100, 540),
        indexing: counts(100, 540),
      }),
    ),
    true,
  );
});

test("describes Docling phases without inventing page totals", () => {
  assert.equal(typeof progress.doclingStatusLabel, "function");
  assert.equal(progress.doclingStatusLabel(null), "整份 PDF 解析中（Docling）");
  assert.equal(
    progress.doclingStatusLabel(baseProgress({ wholeDocument: true, doclingPhase: "waiting" })),
    "等待 Docling 解析资源",
  );
  assert.equal(
    progress.doclingStatusLabel(
      baseProgress({ wholeDocument: true, doclingPhase: "initializing" }),
    ),
    "正在加载 Docling 模型",
  );
  assert.equal(
    progress.doclingStatusLabel(
      baseProgress({
        wholeDocument: true,
        doclingPhase: "initializing",
        pages: counts(0, 35),
      }),
    ),
    "正在加载 Docling 模型 · 已处理 0 / 35 页",
  );
  assert.equal(
    progress.doclingStatusLabel(baseProgress({ wholeDocument: true, doclingPhase: "parsing" })),
    "Docling 正在解析页面",
  );
  assert.equal(
    progress.doclingStatusLabel(
      baseProgress({
        wholeDocument: true,
        doclingPhase: "parsing",
        pages: counts(12, 35),
      }),
    ),
    "Docling 解析中 · 已处理 12 / 35 页",
  );
  assert.equal(
    progress.doclingStatusLabel(
      baseProgress({ wholeDocument: true, doclingPhase: "assembling", pages: counts(35, 35) }),
    ),
    "正在整理 Docling 解析结果 · 已处理 35 / 35 页",
  );
  assert.equal(
    progress.doclingStatusLabel(
      baseProgress({ wholeDocument: true, doclingPhase: "finishing", pages: counts(35, 35) }),
    ),
    "正在完成 Docling 解析 · 已处理 35 / 35 页",
  );
});

test("shows page counts for legacy progress and keeps the old fallback without a total", () => {
  assert.equal(
    progress.doclingStatusLabel(baseProgress({ wholeDocument: true, pages: counts(3, 10) })),
    "Docling 解析中 · 已处理 3 / 10 页",
  );
  assert.equal(
    progress.doclingStatusLabel(baseProgress({ wholeDocument: true })),
    "整份 PDF 解析中（Docling）",
  );
});

test("retry labels use the same preserved page count as the progress bar", () => {
  assert.equal(
    progress.doclingStatusLabel(
      baseProgress({
        wholeDocument: true,
        doclingPhase: "parsing",
        pages: counts(0, 35),
        previousRecognition: { pages: 12, regions: 0 },
      }),
    ),
    "Docling 解析中 · 已处理 12 / 35 页",
  );
});
