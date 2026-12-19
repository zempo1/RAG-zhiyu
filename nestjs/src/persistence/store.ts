export interface Row {
  id: number;
  [key: string]: any;
}

export interface EntityMap {
  quizzes: import("../modules/quizzes/entities/quiz.entity").Quiz;
  quizAttempts: import("../modules/quizzes/entities/quiz.entity").QuizAttempt;
  quizWrongItems: import("../modules/quizzes/entities/quiz-review.entity").QuizWrongItem;
  quizReviewPractices: import("../modules/quizzes/entities/quiz-review.entity").QuizReviewPractice;
  quizReviewCategories: import("../modules/quizzes/entities/quiz-review.entity").QuizReviewCategory;
  modelSettings: import("../modules/model-settings/entities/model-setting.entity").ModelSetting;
  systemModelSettings: import("../modules/model-settings/entities/system-model-setting.entity").SystemModelSetting;
  agentCheckpoints: import("./agent-checkpoint.persistence").AgentCheckpoint;
  agentCheckpointWrites: import("./agent-checkpoint.persistence").AgentCheckpointWrite;
  retrievalRuns: import("./quality.persistence").RetrievalRun;
  summaryCaches: import("./quality.persistence").SummaryCache;
  knowledgeBases: import("../modules/knowledge-bases/entities/knowledge-base.entity").KnowledgeBase;
  categories: import("../modules/knowledge-bases/entities/knowledge-base.entity").DocumentCategory;
  versions: import("../modules/documents/entities/document-version.entity").DocumentVersion;
  indexRevisions: import("../modules/documents/entities/document-version.entity").DocumentIndexRevision;
  chunks: import("../modules/documents/entities/document-version.entity").DocumentChunk;
  tasks: import("../modules/tasks/entities/processing-task.entity").ProcessingTask;
  users: import("../modules/auth/entities/user.entity").User;
  authSessions: import("../modules/auth/entities/auth-session.entity").AuthSession;
  documents: import("../modules/documents/entities/document.entity").DocumentFile;
  chats: import("../modules/history/entities/chat.entity").Chat;
  messages: import("../modules/history/entities/message.entity").Message;
  analyses: import("../modules/analysis/entities/document-analysis.entity").DocumentAnalysis;
  mindmaps: import("../modules/mindmaps/entities/mindmap.entity").MindMap;
}

export type Table = keyof EntityMap;
export interface LatestRows {
  orderBy: string;
  limit: number;
}

export abstract class Store {
  /** Transaction-only lock. Always lock library before document before task. */
  abstract lock(table: Table, id: number): Promise<Row | undefined>;
  abstract list(table: Table, where?: Record<string, unknown>, latest?: LatestRows): Promise<Row[]>;

  abstract get(table: Table, id: number): Promise<Row | undefined>;

  abstract save(table: Table, row: Partial<Row>): Promise<Row>;

  abstract delete(table: Table, id: number): Promise<void>;

  abstract deleteExpiredRetrievalRuns(cutoff: Date, timezone: string): Promise<void>;

  abstract deleteAgentThread(threadId: string): Promise<void>;

  abstract transaction<T>(work: (store: Store) => Promise<T>): Promise<T>;

  /** Serializes vector mutations for one document across workers, without database row locks. */
  abstract withDocumentVectorLock<T>(
    documentId: number,
    work: (store: Store) => Promise<T>,
  ): Promise<T>;

  /** Serializes all default-model writes, including changes to Agent's chat fallback. */
  abstract withSystemModelSettingsLock<T>(work: (store: Store) => Promise<T>): Promise<T>;
}

export const now = () => formatStoreTime(new Date(), process.env.DB_TIMEZONE || "+08:00");

export function formatStoreTime(date: Date, zone: string): string {
  const match = /^([+-])(\d\d):(\d\d)$/.exec(zone);
  const minutes = match
    ? (Number(match[2]) * 60 + Number(match[3])) * (match[1] === "+" ? 1 : -1)
    : 0;
  return new Date(date.getTime() + minutes * 60000).toISOString().slice(0, 23);
}

export function parseStoreTime(value: unknown, zone: string): number {
  const text = String(value).replace(" ", "T");
  return Date.parse(/[zZ]$|[+-]\d\d:\d\d$/.test(text) ? text : text + zone);
}

export function publicRow(row: Row): Record<string, unknown> {
  const { userId, password, chatId, isAdmin, ...result } = row;
  for (const key of ["createdAt", "uploadTime"])
    if (typeof result[key] === "string") result[key] = result[key].replace(" ", "T");
  return result;
}
