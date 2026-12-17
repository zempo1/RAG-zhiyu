import type { DoclingProgress, DoclingProgressStage } from "./docling.client";

export interface DoclingProgressCounts {
  pages: number;
  totalPages: number | null;
  regions: number;
  totalRegions: number | null;
  doclingPhase?: DoclingProgressStage;
}

/**
 * Aggregates Docling page events across the separate native/scanned ranges that
 * make up one document. Cached ranges finish immediately without emitting events.
 */
export class DoclingPageProgressTracker {
  private completedBase = 0;
  private completed = 0;
  private total: number | null;
  private phase?: DoclingProgressStage;

  constructor(totalPages?: number | null) {
    this.total =
      typeof totalPages === "number" && Number.isSafeInteger(totalPages) && totalPages > 0
        ? totalPages
        : null;
  }

  private snapshot(): DoclingProgressCounts {
    return {
      pages: this.completed,
      totalPages: this.total,
      regions: 0,
      totalRegions: 0,
      ...(this.phase ? { doclingPhase: this.phase } : {}),
    };
  }

  update(event: DoclingProgress): DoclingProgressCounts {
    this.phase = event.stage;
    if (
      this.total === null &&
      event.totalPages !== null &&
      Number.isSafeInteger(event.totalPages) &&
      event.totalPages > 0
    ) {
      this.total = event.totalPages;
    }
    if (event.completedPages !== null && Number.isSafeInteger(event.completedPages)) {
      const reported = Math.max(0, event.completedPages);
      const completed = this.completedBase + reported;
      const cap = this.total ?? completed;
      this.completed = Math.max(this.completed, Math.min(completed, cap));
    }
    return this.snapshot();
  }

  finishRange(actualPages: number): DoclingProgressCounts {
    const pages =
      Number.isSafeInteger(actualPages) && actualPages > 0 ? actualPages : 0;
    this.completedBase += pages;
    if (this.total === null || this.completedBase > this.total) {
      this.total = this.completedBase;
    }
    this.completed = Math.max(this.completed, Math.min(this.completedBase, this.total));
    return this.snapshot();
  }
}
