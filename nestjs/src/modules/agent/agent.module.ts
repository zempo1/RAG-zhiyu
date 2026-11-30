import { Module } from "@nestjs/common";
import { RagModule } from "../rag/rag.module";
import { LlmModule } from "../llm/llm.module";
import { AgentService } from "./agent.service";
import { EmbeddingsModule } from "../embeddings/embeddings.module";
@Module({
  imports: [RagModule, LlmModule, EmbeddingsModule],
  providers: [AgentService],
  exports: [AgentService],
})
export class AgentModule {}
