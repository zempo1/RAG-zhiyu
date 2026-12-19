import "reflect-metadata";
import "dotenv/config";
import { DataSource, DataSourceOptions } from "typeorm";
import { User } from "../modules/auth/entities/user.entity";
import { DocumentFile } from "../modules/documents/entities/document.entity";
import { Chat } from "../modules/history/entities/chat.entity";
import { Message } from "../modules/history/entities/message.entity";
import { DocumentAnalysis } from "../modules/analysis/entities/document-analysis.entity";
import { MindMap } from "../modules/mindmaps/entities/mindmap.entity";
import {
  KnowledgeBase,
  DocumentCategory,
} from "../modules/knowledge-bases/entities/knowledge-base.entity";
import {
  DocumentVersion,
  DocumentIndexRevision,
  DocumentChunk,
} from "../modules/documents/entities/document-version.entity";
import { ProcessingTask } from "../modules/tasks/entities/processing-task.entity";
import { RetrievalRun, SummaryCache } from "./quality.persistence";
import { RagQuality1793491200000 } from "./migrations/1793491200000-rag-quality";
import { AgentCheckpoint, AgentCheckpointWrite } from "./agent-checkpoint.persistence";
import { AgentCheckpoints1794268800000 } from "./migrations/1794268800000-agent-checkpoints";
import { ModelSetting } from "../modules/model-settings/entities/model-setting.entity";
import { SystemModelSetting } from "../modules/model-settings/entities/system-model-setting.entity";
import { ModelSettings1794355200000 } from "./migrations/1794355200000-model-settings";

import { Quiz, QuizAttempt } from "../modules/quizzes/entities/quiz.entity";
import { Quizzes1794873600000 } from "./migrations/1794873600000-quizzes";
import {
  QuizWrongItem,
  QuizReviewPractice,
  QuizReviewCategory,
} from "../modules/quizzes/entities/quiz-review.entity";
import { RemoveOutlines1795219200001 } from "./migrations/1795219200001-remove-outlines";
import { QuizReviews1795219200002 } from "./migrations/1795219200002-quiz-reviews";
import { ManualQuizCategories1795219200003 } from "./migrations/1795219200003-manual-quiz-categories";
import { UserAvatar1795219200004 } from "./migrations/1795219200004-user-avatar";
import { SystemModelSettings1795219200005 } from "./migrations/1795219200005-system-model-settings";
import { AuthSession } from "../modules/auth/entities/auth-session.entity";
import { AuthSessions1795305600000 } from "./migrations/1795305600000-auth-sessions";

export const entityTargets = {
  quizzes: Quiz,
  quizAttempts: QuizAttempt,
  quizWrongItems: QuizWrongItem,
  quizReviewPractices: QuizReviewPractice,
  quizReviewCategories: QuizReviewCategory,
  modelSettings: ModelSetting,
  systemModelSettings: SystemModelSetting,
  agentCheckpoints: AgentCheckpoint,
  agentCheckpointWrites: AgentCheckpointWrite,
  retrievalRuns: RetrievalRun,
  summaryCaches: SummaryCache,
  knowledgeBases: KnowledgeBase,
  categories: DocumentCategory,
  versions: DocumentVersion,
  indexRevisions: DocumentIndexRevision,
  chunks: DocumentChunk,
  tasks: ProcessingTask,
  users: User,
  authSessions: AuthSession,
  documents: DocumentFile,
  chats: Chat,
  messages: Message,
  analyses: DocumentAnalysis,
  mindmaps: MindMap,
};
import { InitialSchema1793203200000 } from "./migrations/1793203200000-initial-schema";
import { DocumentCascade1793376000000 } from "./migrations/1793376000000-document-cascade";
import { KnowledgeBases1793404800000 } from "./migrations/1793404800000-knowledge-bases";

export function mysqlOptions(env: Record<string, any>): DataSourceOptions {
  return {
    type: "mysql",
    host: env.DB_HOST || "127.0.0.1",
    port: Number(env.DB_PORT || 3306),
    username: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME || "ai_rag",
    timezone: env.DB_TIMEZONE || "+08:00",
    charset: "utf8mb4",
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    entities: Object.values(entityTargets),
    migrations: [
      InitialSchema1793203200000,
      DocumentCascade1793376000000,
      KnowledgeBases1793404800000,
      RagQuality1793491200000,
      AgentCheckpoints1794268800000,
      ModelSettings1794355200000,
      Quizzes1794873600000,
      RemoveOutlines1795219200001,
      QuizReviews1795219200002,
      ManualQuizCategories1795219200003,
      UserAvatar1795219200004,
      SystemModelSettings1795219200005,
      AuthSessions1795305600000,
    ],
    synchronize: false,
    migrationsRun: false,
    connectTimeout: 5000,
    logging: false,
  };
}

export default new DataSource(mysqlOptions(process.env));
