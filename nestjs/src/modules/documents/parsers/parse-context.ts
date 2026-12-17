import type { DoclingProgressStage } from "./docling.client";

export interface ParseContext {
  userId: number;
  knowledgeBaseId?: number;
  documentId: number;
  versionId: number;
  taskId?: number;
  attempt?: number;
  signal?: AbortSignal;
  guard?: () => Promise<unknown>;
  beforeRequest?: () => void;
  failed?: (error: unknown) => void;
  discovered?: (count: number) => void | Promise<void>;
  completed?: () => Promise<void>;
  stage?: (
    stage: "parsing" | "layout" | "ocr" | "vision",
    page: number,
    total: number | null,
  ) => Promise<unknown>;
  progress?: (counts: {
    pages: number;
    totalPages: number | null;
    regions: number;
    totalRegions: number | null;
    doclingPhase?: DoclingProgressStage;
  }) => Promise<unknown>;
  sourceHash?: string;
  modelAttempt?: (event: any, verification?: boolean) => Promise<void>;
}
