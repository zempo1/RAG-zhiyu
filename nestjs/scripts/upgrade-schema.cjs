require("dotenv/config");
const source = require("../dist/persistence/data-source").default;
const {
  DocumentCascade1793376000000,
} = require("../dist/persistence/migrations/1793376000000-document-cascade");
(async () => {
  await source.initialize();
  const runner = source.createQueryRunner();
  try {
    await new DocumentCascade1793376000000().up(runner);
    const {
      KnowledgeBases1793404800000,
    } = require("../dist/persistence/migrations/1793404800000-knowledge-bases");
    await new KnowledgeBases1793404800000().up(runner);
    const {
      RagQuality1793491200000,
    } = require("../dist/persistence/migrations/1793491200000-rag-quality");
    await new RagQuality1793491200000().up(runner);
    const {
      AgentCheckpoints1794268800000,
    } = require("../dist/persistence/migrations/1794268800000-agent-checkpoints");
    await new AgentCheckpoints1794268800000().up(runner);
    const {
      ModelSettings1794355200000,
    } = require("../dist/persistence/migrations/1794355200000-model-settings");
    await new ModelSettings1794355200000().up(runner);
    const {
      Quizzes1794873600000,
    } = require("../dist/persistence/migrations/1794873600000-quizzes");
    await new Quizzes1794873600000().up(runner);
    const {
      RemoveOutlines1795219200001,
    } = require("../dist/persistence/migrations/1795219200001-remove-outlines");
    await new RemoveOutlines1795219200001().up(runner);
    const {
      QuizReviews1795219200002,
    } = require("../dist/persistence/migrations/1795219200002-quiz-reviews");
    await new QuizReviews1795219200002().up(runner);
    const {
      ManualQuizCategories1795219200003,
    } = require("../dist/persistence/migrations/1795219200003-manual-quiz-categories");
    await new ManualQuizCategories1795219200003().up(runner);
    const {
      UserAvatar1795219200004,
    } = require("../dist/persistence/migrations/1795219200004-user-avatar");
    await new UserAvatar1795219200004().up(runner);
    const {
      SystemModelSettings1795219200005,
    } = require("../dist/persistence/migrations/1795219200005-system-model-settings");
    await new SystemModelSettings1795219200005().up(runner);
    const {
      AuthSessions1795305600000,
    } = require("../dist/persistence/migrations/1795305600000-auth-sessions");
    await new AuthSessions1795305600000().up(runner);
    console.log("知识库、版本、任务与引用结构升级完成；旧文档归入用户默认库，旧页码保持未知。");
  } finally {
    await runner.release();
    await source.destroy();
  }
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
