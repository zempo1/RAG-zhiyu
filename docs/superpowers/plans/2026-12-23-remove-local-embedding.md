# 移除本地向量与本地 Tokenizer 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 删除本地 MiniLM Embedding、legacy profile 回退、本地 tokenizer 文件支持及 `@huggingface/transformers` 依赖，只保留远程 Embedding API，同时保证现有远程索引与调用行为不变。

**Architecture:** 以 `model-profile.ts` 和 `tokenizer.service.ts` 为边界先收敛数据模型与配置，再让 `EmbeddingsService`、索引、检索只走远程路径；前端只展示远程协议；最后清理脚本、依赖、缓存与文档。旧本地/缺失 profile 用显式 409 拒绝，不迁移向量、不自动重建。

**Tech Stack:** NestJS + TypeScript + Jest、Vue 3 + TypeScript + Vite、Qdrant、MySQL、Node.js 22+。

**Spec:** `docs/superpowers/specs/2026-12-23-remove-local-embedding-design.md`

## Global Constraints

- 现有远程 profile 指纹与 collection 名逐字节不变：硅基流动 BGE-M3 示例必须保持 `732305b2647f8f41e200c2cf3a18de19febd4ebddb75d20290978e3b9704a1d3`（collection `rag_732305b2647f8f41`）；百炼 `text-embedding-v4` 1024 维示例为 `168e89dfc0b1806fe973e515d6676e325eb281ba22d3c29aced23906de2bd703`。
- 远程 `/embeddings` 的批量 10、并发 2、重试、超时、冷却、鉴权、请求体、下标恢复、维度/有限数/非零校验和错误脱敏不变。
- 不调用真实付费模型，不改业务数据库数据，不重建索引，不提交 Git（用户未要求）。
- 不改与 Embedding 无关的 `legacy` 逻辑：历史文档版本、旧浏览器 Key 导入、PDF `pdfjs-dist/legacy`、旧任务快照字段、历史归档文档。
- 当前远程 profile 的 `tokenizer` 都是 `estimate:utf8-v1`，保留该标识字符串和 `chunkingVersion: "semantic-v2"`，不要改动 `profileFingerprint` 的数组内容。

## Review Focus

- 现有远程索引升级后是否仍能通过 `assertEmbeddingCompatible` 并命中原 collection（用固定指纹测试锁定）。
- 旧 `provider: "local"` 或 `modelProfile: null` 的 revision 在向量检索/索引时是否立即报 409，且不调用远程 Embedding、不被混合检索降级掩盖。
- 测试/演示内存模式的默认 profile 变为远程形态后，假 Embedding 维度与 Qdrant collection 维度是否一致（1024），避免集成测试写入失败。
- 删除 `EmbeddingsService.onModuleDestroy` 后，评估脚本与测试是否仍调用它导致运行时错误。
- 本地 tokenizer 绝对路径、未知标识是否在计数/评估脚本中被明确拒绝，同时 `estimate:utf8-v1` 与 memory 的 `test:unicode-v1` 仍正常。

---

### Task 1: 远程-only 配置、Profile 与 Tokenizer 基础

**Files:**

- Modify: `nestjs/src/config/configuration.ts:116-153`
- Modify: `nestjs/src/modules/model-settings/runtime/model-runtime.ts:8,76-118`
- Modify: `nestjs/src/modules/embeddings/model-profile.ts`
- Modify: `nestjs/src/modules/embeddings/tokenizer.service.ts`
- Modify: `nestjs/src/modules/model-settings/model-settings.service.ts:19-21`
- Modify tests: `nestjs/test/quality-foundation.spec.ts`, `nestjs/test/source-unit-chunker.spec.ts:8-10`, `nestjs/test/source-anchors.spec.ts:142,242`
- Create test: `nestjs/test/remote-only-embedding.spec.ts`

**Interfaces:**

- Consumes: 现有 `ConfigService`、`validateConfig`、`environmentBindings`。
- Produces:
  - `ModelProvider = "dashscope" | "siliconflow" | "openai-compatible" | "zhipu"`（前后端同值，Task 4 使用）。
  - `requireStoredModelProfile(value: unknown): ModelProfile`：缺失或 `provider === "local"` 时抛 `ApiError(409, ...)`，远程合法 profile 原样返回；供 Task 2 索引/检索调用。
  - `currentModelProfile(config)`、`profileFingerprint(profile)`、`assertEmbeddingCompatible(profile, config)` 仅处理远程 profile。
  - `TokenizerService.count(text, tokenizerId?)`、`.windows(text, max, overlap?, tokenizerId?)` 签名不变，仅支持 `estimate:utf8-v1` 与 memory 下的 `test:unicode-v1`。

- [ ] **Step 1: 写失败测试。** 在 `remote-only-embedding.spec.ts` 覆盖：`validateConfig({ STORAGE_DRIVER:"memory", ...必填项 })` 得到 `EMBEDDING_PROVIDER=siliconflow`、`EMBEDDING_MODEL=BAAI/bge-m3`、`EMBEDDING_DIMENSIONS=1024` 且无 `MODEL_CACHE_DIR`；`EMBEDDING_PROVIDER:"local"` 抛错；memory 默认 `currentModelProfile` 为远程 provider/dimensions 1024；`profileFingerprint` 对上述两个固定配置等于 Global Constraints 中字面量；`requireStoredModelProfile(null)` 与 `{...current, provider:"local"}` 抛 409；`TokenizerService` 对 `/models/tokenizer` 与 `unknown-tokenizer` 抛错，`estimate:utf8-v1` 按 UTF-8 字节计数、`test:unicode-v1` 仅在 memory 可用。同步把 `quality-foundation.spec.ts` 第一/第二个用例、`source-unit-chunker.spec.ts`、`source-anchors.spec.ts` 中的 `legacyModelProfile()` 与 `EMBEDDING_PROVIDER:"local"` 改为远程 profile/memory 默认配置，并删除对 `service.onModuleDestroy()` 的调用。
- [ ] **Step 2: 运行测试确认失败。**

  Run: `npm test -- test/remote-only-embedding.spec.ts test/quality-foundation.spec.ts test/source-unit-chunker.spec.ts test/source-anchors.spec.ts`

  Expected: 新测试因缺少 `requireStoredModelProfile`、memory 仍返回 local、未知 tokenizer 行为等失败；旧测试因导入不存在的 `legacyModelProfile` 或配置被拒失败。

- [ ] **Step 3: 实现配置与类型。** `configuration.ts`：`EMBEDDING_PROVIDER ||= "siliconflow"`；仅允许 `dashscope`/`siliconflow`，错误信息明确只支持远程协议；模型默认仅 `siliconflow → BAAI/bge-m3`、否则 `qwen3.7-text-embedding-flash`；revision 默认 `api-v1`；维度默认 1024，保留现有维度集合与 DashScope/qwen 校验；删除 local 384 校验和 `MODEL_CACHE_DIR`。`model-runtime.ts`：`ModelProvider` 去掉 `"local"`；Embedding 默认始终 `siliconflow`，删除本地模型名/384 分支。`SaveModelSetting.provider` 直接使用 `ModelProvider`。
- [ ] **Step 4: 实现远程-only profile 与存储校验。** `model-profile.ts` 删除 `legacyModelProfile`、LEGACY 常量、`tokenizerDigest`、`assertTokenizerProfile` 与 `ModelProfile.tokenizerDigest`；`currentModelProfile` 合并为远程生成逻辑，保持 custom/non-custom 的 `baseUrl` 字段规则与指纹输入不变（`[provider, model, revision, dimensions, "normalize"]`，有 `baseUrl` 才追加）。实现 `requireStoredModelProfile`：非对象、缺少 `modelProfile` 或缺 `provider` 报 409 “旧索引缺少模型配置，请重新索引或重建知识库”；`provider === "local"` 报 409 “旧版本地向量索引已停用，请重新索引或重建知识库”；其他远程值转为 `ModelProfile` 返回。`assertEmbeddingCompatible` 仅保留远程判断与原有错误。
- [ ] **Step 5: 实现内置-only Tokenizer。** `TokenizerService` 删除 `loaded` Map、`existsSync/isAbsolute` 与动态 `import("@huggingface/transformers")`；`estimate:utf8-v1` 返回 UTF-8 字节计数；`test:unicode-v1` 仅 `STORAGE_DRIVER === "memory"`；其余名称抛错 `不支持的 tokenizer 标识：...；仅支持 estimate:utf8-v1 或 memory 模式下的 test:unicode-v1`。保持 `count`/`windows` 算法不变。
- [ ] **Step 6: 运行测试确认通过。**

  Run: `npm test -- test/remote-only-embedding.spec.ts test/quality-foundation.spec.ts test/source-unit-chunker.spec.ts test/source-anchors.spec.ts`

  Expected: PASS。

### Task 2: Embedding 服务、索引、检索只保留远程路径

**Files:**

- Modify: `nestjs/src/modules/embeddings/embeddings.service.ts`
- Modify: `nestjs/src/modules/documents/indexing/indexing.service.ts:1-10,346-356,561-562,695-697,780-789`
- Modify: `nestjs/src/modules/rag/retrieval/retrieval.service.ts:1-10,185-236`
- Modify: `nestjs/src/modules/vector-store/qdrant-vector-store.service.ts:6-11`
- Modify tests/fixtures: `nestjs/test/pipeline.e2e-spec.ts`, `nestjs/test/worker-fixture.cjs`, `nestjs/test/api.e2e-spec.ts`, `nestjs/test/mysql.e2e-spec.ts`, `nestjs/test/quality-foundation.spec.ts`, `nestjs/test/model-routing.spec.ts`

**Interfaces:**

- Consumes: Task 1 的 `requireStoredModelProfile`、远程-only `ModelProfile`、`TokenizerService`。
- Produces: `EmbeddingsService.embedDocuments(texts, profile?, signal?)` / `.embedQuery(text, profile?, signal?)` 始终走远程 `/embeddings`；不再有 `onModuleDestroy`、`legacyProfile`、本地 `extractor`/队列。

- [ ] **Step 1: 写/改失败测试。** `pipeline.e2e-spec.ts`：主流程假向量改为 1024 维，断言已发布 revision `{provider:"siliconflow", model:"BAAI/bge-m3", dimensions:1024, chunkingVersion:"semantic-v2", tokenizer:"estimate:utf8-v1"}`；把“legacy384 与 api1024 独立”用例改为两个远程 profile（如 dashscope `text-embedding-v4` 1024 与 siliconflow `BAAI/bge-m3` 1024，tokenizer 都用 `estimate:utf8-v1`）验证 collection/检索隔离与 `removeRevision` 不影响另一空间。`model-routing.spec.ts` 增加用例：写入/构造 `provider:"local"` 或 `modelProfile:null` 的 revision 后检索明确报 409 且 mock `fetch` 调用数为 0。`quality-foundation.spec.ts` 的远程 EmbeddingsService 用例去掉 `onModuleDestroy` 并保留 1024 维响应/错误响应/429 断言。`worker-fixture.cjs`、`api.e2e-spec.ts`、`mysql.e2e-spec.ts` 的固定向量改为 1024 维 `[1, ...Array(1023).fill(0)]`（或等价一致维度）。
- [ ] **Step 2: 运行相关单元测试确认失败。**

  Run: `npm test -- test/quality-foundation.spec.ts test/model-routing.spec.ts`

  Expected: 旧实现仍存在本地分支/回退，新增 409 或类型断言失败。

- [ ] **Step 3: 精简 `EmbeddingsService`。** 删除 `OnModuleDestroy` 实现、`extractor`、`queue`、`load()`、`legacyProfile()` 和 `profile.provider !== "local"` 分支；`embedDocuments` 空数组直接返回 `[]`，否则调用 `this.remote(texts, profile, signal)` 并保留 `redactModelError`。`remote` 的现有实现保持不变。
- [ ] **Step 4: 索引/检索接入校验。** `indexing.service.ts` 用 `const profile = requireStoredModelProfile(revision.modelProfile)` 替代 legacy 兜底并删除 `assertTokenizerProfile`；`batchSize` 固定 `REMOTE_EMBEDDING_BATCH_SIZE`、`concurrency` 固定 `REMOTE_EMBEDDING_CONCURRENCY`；切分始终走 `splitTokenStructured`；向量缓存 `baseUrl` 始终为 `profile.baseUrl || config.get("EMBEDDING_BASE_URL")`。`retrieval.service.ts` 删除 legacy 导入，在向量分组与兼容性检查中使用 `requireStoredModelProfile(revision.modelProfile)`，让 409 直接抛出。`qdrant-vector-store.service.ts` 仅删掉未使用的 `legacyModelProfile` 导入。
- [ ] **Step 5: 运行相关测试确认通过。**

  Run: `npm test -- test/quality-foundation.spec.ts test/model-routing.spec.ts test/source-anchors.spec.ts test/document-pipeline.spec.ts test/quality-pipeline.spec.ts`

  Expected: PASS；若有 skipped 集成用例，记录 skipped 原因，不伪造通过。

### Task 3: 前端移除本地模型选项

**Files:**

- Modify: `frontend/src/api/model-settings.ts:4-9,21-23`
- Modify: `frontend/src/features/settings/ModelSettingsDialog.vue:46-148,274-276`
- Test: `frontend/test/browser/model-settings.spec.ts`（如测试环境可运行则增加断言；至少不破坏现有远程设置用例）

**Interfaces:**

- Consumes: Task 1 的后端远程-only `ModelProvider` 与 API 返回。
- Produces: 前端 `ModelProvider` 不含 `"local"`；`ModelSettingInput.provider` 直接为 `ModelProvider`；协议下拉仅远程选项，表单不再有 local 禁用/提示分支。

- [ ] **Step 1: 更新前端类型与模板。** 删除 `"local"` 联合成员与 `Exclude`；删除 `el-option` 本地模型项；把 `:disabled="busy || draft.provider === 'local'"` 等恢复为仅 `busy`/原有条件（`dimensions`、`sendDimensions` 保留 `isBge`）；删除本地模型提示 `<p>`；`cannotSave` 删除 `draft.provider === "local"`。不改变远程协议选项、自动填充地址、BGE-M3 维度/发送 dimensions 规则、密钥留空逻辑和来源标签。
- [ ] **Step 2: 验证前端类型与测试。**

  Run: `npm run build`（在 `frontend`）

  Expected: `vue-tsc` 与 Vite 构建通过；若 `npm test` 可运行也执行并确认通过。

### Task 4: 清理依赖、脚本、缓存与一次性旧 collection

**Files:**

- Modify: `nestjs/package.json`、`nestjs/package-lock.json`
- Delete: `nestjs/test/embedding-smoke.cjs`
- Modify: `nestjs/scripts/integration.cjs`、`nestjs/scripts/evaluate-agentic.cjs`、`nestjs/scripts/evaluate-quality.cjs`、`nestjs/scripts/quality-preflight.cjs`
- Modify: `nestjs/.env.example`（移除 `MODEL_CACHE_DIR`）
- Delete: `nestjs/.cache/models/Xenova`（忽略的旧缓存，先确认路径与大小）
- Tests: `nestjs/test/agentic-evaluation-cli.spec.ts`（必要时补充 live tokenizer 校验断言）

**Interfaces:**

- Consumes: Task 1 的远程-only 配置与内置 tokenizer；Task 2 移除的 `EmbeddingsService.onModuleDestroy`。
- Produces: 项目源码、lockfile 不再依赖 `@huggingface/transformers`；评估/集成脚本使用远程形态配置或 mock，不读取旧模型缓存。

- [ ] **Step 1: 更新脚本。** `integration.cjs` 的 Embedding 环境改为远程测试配置（`EMBEDDING_PROVIDER:"siliconflow"`、`EMBEDDING_MODEL:"BAAI/bge-m3"`、`EMBEDDING_REVISION:"api-v1"`、`EMBEDDING_DIMENSIONS:"1024"`、`EMBEDDING_BASE_URL:"https://api.siliconflow.cn/v1"`、`EMBEDDING_TOKENIZER:"estimate:utf8-v1"`、`CHAT_TOKENIZER:"estimate:utf8-v1"`），继续清空所有外部 Key；删除对 `.cache/models/...` 的路径引用。`evaluate-agentic.cjs` mock/live 都使用远程 provider（mock 用 `dashscope` 即可，向量由脚本确定性生成），live 仅接受 `estimate:utf8-v1`（禁止 test 与本地路径），删除 `embeddings?.onModuleDestroy()`。`evaluate-quality.cjs` 删除 `embeddings.onModuleDestroy()`。`quality-preflight.cjs` 不再声称 `local_tokenizer`/本地可加载：只报告内置 `estimate:utf8-v1`（或 memory 测试标识）可计数、其他标识不支持；live 校准仍要求远端 Key 与可用计数方式。
- [ ] **Step 2: 删除本地冒烟测试并卸载依赖。** 删除 `test/embedding-smoke.cjs` 与 `package.json` 的 `test:embedding` 脚本；执行 `npm uninstall @huggingface/transformers --ignore-scripts` 更新 `package.json`/lockfile（如无网络导致失败，手工移除 lock 中包条目后核对 `npm ls` 与构建）。删除 `.env.example` 的 `MODEL_CACHE_DIR` 行；用 `Resolve-Path` 确认目标为 `D:\vscode\.vscode\前端\AI-RAG\nestjs\.cache\models\Xenova` 后删除旧缓存，不删除其他缓存。
- [ ] **Step 3: 验证脚本与依赖。**

  Run: `npm run build`、`npm test -- test/agentic-evaluation-cli.spec.ts`、`npm run quality:preflight`、`npm ls @huggingface/transformers`

  Expected: 构建与测试通过；preflight 输出内置估算模式且不报错；`npm ls` 不再列出该依赖。

- [ ] **Step 4: 一次性删除旧 384 维 collection（仅在实现验证通过后）。** 先通过 Qdrant API 重新读取 `rag_42c53f13e438f1e0` 确认维度 384 且 points_count 为 0，再 DELETE 该 collection；再次列 collections 确认有效 `rag_732305b2647f8f41`（或当前业务有效 collection）仍在且点数未变。若点数为非 0 或名称不符，停止并报告，不删除。

### Task 5: 文档更新与最终验证

**Files:**

- Modify: `nestjs/README.md`（默认 Embedding、环境表、验证命令、测试说明；顺带修正“每批 16”为远程每批 10）
- Modify: `docs/rag-quality-deployment.md`、`docs/model-settings.md`（仅远程协议/模型需重建说明）
- Modify: `docs/evaluation/README.md`、`docs/evaluation/accuracy/README.md`、`docs/agentic-rag.md`（tokenizer 仅内置估算/测试；移除 `test:embedding` 与本地模型描述）

**Interfaces:**

- Consumes: 前四个任务完成的实际行为与脚本。
- Produces: 当前文档与代码一致，不再指导用户配置 `local`、本地 tokenizer 路径或 `MODEL_CACHE_DIR`；历史归档不改。

- [ ] **Step 1: 更新文档。** 按上述文件替换旧描述：Embedding 只走远程 API；`EMBEDDING_PROVIDER` 仅 `dashscope`/`siliconflow`；默认硅基流动 BGE-M3 1024 维；旧本地索引不再兼容，需重新索引；tokenizer 仅 `estimate:utf8-v1`/测试标识；删除 `MODEL_CACHE_DIR`、`test:embedding`、真实本地模型验证说明；评估 live 只接受估算 tokenizer。
- [ ] **Step 2: 全量验证后端。**

  Run: `npm run build`、`npm test`、`npm run test:e2e`（在 `nestjs`；若需外部服务则记录实际 skipped/失败原因）

  Expected: 构建通过，相关单元测试全通过，无新增 skipped 的本地模型用例。若隔离测试容器可用，再运行 `npm run test:integration` 并记录结果。

- [ ] **Step 3: 全量验证前端。**

  Run: `npm test`、`npm run build`（在 `frontend`；若 Playwright 服务可用，运行 `npx playwright test test/browser/model-settings.spec.ts`）

  Expected: 通过。

- [ ] **Step 4: 最终静态检查与只读核对。** `git diff --check`；`rg` 确认源码/当前文档/脚本无 `legacyModelProfile`、`Xenova`、`@huggingface/transformers`、`MODEL_CACHE_DIR`、`test:embedding`、本地模型选项残留（历史归档与设计/计划文档除外）；只读查询数据库确认已发布索引仍全部远程且指纹未变；确认 Qdrant 有效 collection 点数与清理前一致。记录未执行的验证项与原因。
