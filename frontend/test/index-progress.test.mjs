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
