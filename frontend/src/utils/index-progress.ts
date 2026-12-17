export type IndexProgressCount = { completed: number; total: number | null };

export type IndexProgress = Record<
  "pages" | "regions" | "embedding" | "indexing",
  IndexProgressCount
> & {
  previousRecognition?: { pages: number; regions: number };
  wholeDocument?: boolean;
};

export const INDEX_STAGES = [
  ["pages", "解析页"],
  ["regions", "识别区域"],
  ["embedding", "向量块"],
  ["indexing", "已写入"],
] as const;

export type IndexStageKey = (typeof INDEX_STAGES)[number][0];

export function isWholeDocumentParsing(progress?: IndexProgress | null): boolean {
  return progress?.wholeDocument === true && !progress.pages?.total;
}

export function visibleIndexStages(progress?: IndexProgress | null) {
  return INDEX_STAGES.filter(([key]) => !(progress?.wholeDocument === true && key === "regions"));
}

export function isIndexProgressActive(progress?: IndexProgress | null): boolean {
  if (!progress) return false;
  return (["pages", "regions", "embedding", "indexing"] as const).some((key) => {
    const count = progress[key];
    return count.total == null || count.completed < count.total;
  });
}
