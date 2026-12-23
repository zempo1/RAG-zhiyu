# 移除本地向量与本地 Tokenizer：只保留远程 Embedding API

日期：2026-12-23

## 背景与目标

向量化目前并存两套方案：

- `local`（legacy）：进程内用 `@huggingface/transformers` 运行 `Xenova/all-MiniLM-L6-v2`，固定 384 维；历史索引没有 `modelProfile` 时也回退到它。
- 远程 API：调用 OpenAI 兼容的 `/embeddings`，支持百炼、硅基流动等账号配置。

目标：彻底移除本地向量方案及其兼容回退，只保留远程 Embedding API；同时移除仅为可选“本地 tokenizer 文件精确计数”而保留的 `@huggingface/transformers` 依赖，降低安装体积和维护成本。远程调用的请求格式、批量、并发、重试、鉴权、模型配置和现有远程索引兼容性均不改变。

## 非目标

- 不改变远程 Embedding 的接口协议、批量大小、并发、重试、超时、维度校验和密钥处理。
- 不改变现有远程索引的指纹算法、collection 命名或 `assertEmbeddingCompatible` 对远程模型的判断。
- 不自动重建或删除任何文档索引；不修改用户账号、密钥、聊天记录或原文。
- 不清理与 Embedding 无关的 `legacy` 命名（如历史文档版本、旧 PDF 解析兼容、旧浏览器 Key 导入、旧任务字段等）。
- 不删除历史归档文档 `docs/archive/` 与历史诊断记录。

## 现状证据（只读核对）

- 业务库 `document_index_revisions`：8 条 `published` 和 26 条历史 `cleaned` 全部为远程模型（硅基流动 BGE-M3 或百炼 qwen），无 `local`、无缺失 `modelProfile`；`tokenizer` 均为 `estimate:utf8-v1`，无 `tokenizerDigest`。
- Qdrant：`rag_42c53f13e438f1e0` 为 384 维旧 collection，点数 0；有效远程 collection 为 1024 维。
- `user_model_settings`、`system_model_settings` 均无 embedding 覆盖项；无排队/运行中的任务。

因此当前数据不需要向量迁移；硬切换是安全的。

## 方案选择

- **A. 硬切换为纯远程模式（已选）**：删除本地路径与回退；若其他环境仍有旧本地索引，直接明确报错并要求重建。简单、彻底，符合目标。
- B. 启动时自动用远程模型重建旧本地索引：需要新增扫描、排队、费用与失败处理，当前没有旧数据，放弃。
- C. 停止写入但保留本地读取：旧代码和依赖仍在，不符合“彻底删掉”，放弃。

Tokenizer 方面比较了“保留本地 tokenizer 文件加载”与“一并移除”。当前配置均使用估算 tokenizer，该能力未被使用；用户已确认一并移除，卸载重型依赖。

## 设计

### 1. 类型与运行配置

- `ModelProvider`（后端 `model-runtime.ts`、前端 `api/model-settings.ts`）移除 `"local"`；`SaveModelSetting`、`ModelSettingInput` 不再使用 `Exclude<..., "local">`。
- `environmentBindings`：Embedding 默认始终为远程 `siliconflow`，不再因 `STORAGE_DRIVER=memory` 切到 `local`。删除本地模型名、revision、384 维分支。
- `validateConfig`：`EMBEDDING_PROVIDER` 仅允许 `dashscope`、`siliconflow`；移除本地模型默认值/384 维校验；默认维度 1024、revision `api-v1` 保持；删除 `MODEL_CACHE_DIR`。`memory` 模式默认 `test:unicode-v1`，其余默认 `estimate:utf8-v1` 保持不变。

### 2. 模型 Profile 与历史索引

- `model-profile.ts` 删除 `legacyModelProfile`、`LEGACY_MODEL`、`LEGACY_REVISION`、`tokenizerDigest`、`assertTokenizerProfile`；`ModelProfile` 保留 `tokenizer` 标识字符串（只表示计数方式）。
- `currentModelProfile` 仅生成远程 profile；现有远程 profile 的字段和 `profileFingerprint` 输入数组逐字节保持，避免已建 collection 失效。
- 新增对已存储 profile 的运行时校验：`provider === "local"` 报 409，说明旧版本地向量索引已停用，需要重新索引或重建知识库；`modelProfile` 缺失同样明确报 409。校验在向量检索与索引任务入口执行，不静默回退，也不把检索失败伪装成正常混合检索降级。
- `assertEmbeddingCompatible` 只处理远程 profile，保留现有“模型/地址/维度变化需重建、仅换 Key 兼容”等行为。

### 3. Embedding 服务

- `EmbeddingsService` 删除本地 `extractor`、加载 Promise、串行队列、本地分批推理、`onModuleDestroy` 资源释放、`legacyProfile`；`embedDocuments`/`embedQuery` 只调用远程 `/embeddings`。
- 保留输入长度检查（使用 profile 的 tokenizer 标识）、远程批大小 10、并发 2、瞬时重试、冷却、取消信号、响应下标恢复与维度/有限数值/非零向量校验、错误脱敏。

### 4. 索引、检索、向量存储

- `indexing.service.ts`：不再用 `legacyModelProfile` 兜底；缺少 profile 的旧 revision 明确报错。始终使用远程批大小/并发与带 `baseUrl` 的向量缓存键；新任务继续使用当前远程 profile 和 `semantic-v2` 结构化切分。
- `retrieval.service.ts`：删除 `legacyModelProfile` 兜底，向量检索前校验存储 profile；旧本地/缺失 profile 明确报错，普通聊天、原文阅读等不依赖向量的路径不受影响。
- `qdrant-vector-store.service.ts`：只移除未使用的 legacy 导入，collection 计算逻辑不变。

### 5. Tokenizer

- `TokenizerService` 只支持 `estimate:utf8-v1`（UTF-8 字节保守估算）和 `test:unicode-v1`（仅 memory 测试）；删除 `AutoTokenizer` 动态导入、加载缓存、绝对路径支持与 `MODEL_CACHE_DIR` 使用。
- 其他值（包括本地文件路径）在计数/切分使用时抛出明确错误，提示仅支持的内置标识；`count`/`windows` 对外行为对现有配置保持不变。

### 6. 前端模型设置

- 删除“本地模型（服务端默认）”选项、相关禁用条件和提示文案；协议列表只保留远程协议。已保存的远程配置、来源标签、默认值测试连接和全站设置流程不变。

### 7. 依赖、脚本与一次性清理

- 从 `nestjs/package.json` 与 lockfile 移除 `@huggingface/transformers`。
- 删除仅验证本地 384 维模型的 `test:embedding` 脚本与 `test/embedding-smoke.cjs`。
- `scripts/integration.cjs` 改用远程形态的测试配置与内置估算 tokenizer，继续清空外部付费 Key；集成测试仍注入假 Embedding，不发起真实网络调用。
- 删除被忽略的旧模型缓存 `nestjs/.cache/models/Xenova`（约 91 MB），从 `.env.example` 移除 `MODEL_CACHE_DIR`；不修改 `.env` 中的密钥等业务配置。
- 实现完成并验证后，一次性删除已确认 0 点的旧 384 维 Qdrant collection；其他 collection 不动，不把清理写进应用启动逻辑。

### 8. 测试与文档

- 更新所有依赖 `legacyModelProfile`、384 维本地模型或真实模型缓存的测试夹具，改为远程 profile + mock `fetch`/假 Embedding；保持现有远程路由、鉴权、维度校验、取消、重试和索引/检索测试语义。
- 新增/保留回归：远程 profile 指纹与兼容判断不变；旧本地或缺失 profile 明确报错且不发起网络调用；未知/本地路径 tokenizer 被拒绝；内置估算与测试 tokenizer 正常。
- 更新当前文档（`nestjs/README.md`、`docs/model-settings.md`、`docs/rag-quality-deployment.md`、`docs/evaluation/README.md` 等）中的本地模型、旧索引兼容、`MODEL_CACHE_DIR`、`test:embedding` 说明；历史归档不改。
- 验证：后端构建与相关/全量单元测试、前端构建与模型设置相关测试；不调用真实付费模型。若隔离集成依赖可用，运行相关集成测试并记录结果。

## 风险与边界

- 远程索引兼容性是最高优先级：现有远程 profile 指纹、collection 名和兼容判断必须保持一致，并用测试锁定。
- 其他部署若配置了 `EMBEDDING_PROVIDER=local`，升级后会在启动校验阶段明确失败；若存有旧本地索引，检索/重建入口会明确提示需重新索引，不会混用向量空间。
- 移除本地 tokenizer 文件支持后，自定义模型只能使用保守估算或测试 tokenizer 计数；这是已确认的取舍，不影响远程 API 向量生成。
