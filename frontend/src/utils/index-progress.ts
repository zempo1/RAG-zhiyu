export type IndexProgressCount = { completed: number; total: number | null };

export type DoclingProgressStage =
  | "waiting"
  | "initializing"
  | "parsing"
  | "assembling"
  | "enriching"
  | "finishing";

export type IndexProgress = Record<
  "pages" | "regions" | "embedding" | "indexing",
  IndexProgressCount
> & {
  previousRecognition?: { pages: number; regions: number };
  wholeDocument?: boolean;
  doclingPhase?: DoclingProgressStage;
};

const DOCLING_PHASE_LABELS: Record<DoclingProgressStage, string> = {
  waiting: "等待 Docling 解析资源",
  initializing: "正在加载 Docling 模型",
  parsing: "Docling 正在解析页面",
  assembling: "正在整理 Docling 解析结果",
  enriching: "Docling 正在补充识别内容",
  finishing: "正在完成 Docling 解析",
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

export function doclingStatusLabel(progress?: IndexProgress | null): string {
  const phase = progress?.doclingPhase;
  const pages = progress?.pages;
  if (pages?.total != null) {
    const prefix = !phase || phase === "parsing" ? "Docling 解析中" : DOCLING_PHASE_LABELS[phase];
    const completed = Math.max(pages.completed, progress?.previousRecognition?.pages ?? 0);
    return `${prefix} · 已处理 ${Math.min(completed, pages.total)} / ${pages.total} 页`;
  }
  if (phase) return DOCLING_PHASE_LABELS[phase];
  return "整份 PDF 解析中（Docling）";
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
