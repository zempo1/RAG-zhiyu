# Docling 页级进度 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 上传 PDF 时显示 Docling 已处理页数、当前阶段以及后续视觉兜底、向量化和索引进度。

**Architecture:** Python 服务新增 NDJSON 流式解析接口并转发 Docling 原生进度回调；NestJS 流式读取并聚合分段页数，写入既有 `indexProgress`；前端基于已有轮询数据展示阶段与页数。

**Tech Stack:** Python 3.12、Docling 2.159.0、FastAPI/Starlette；NestJS 12、LangGraph 无关；Vue 3、Element Plus、node:test。

**Spec:** `docs/superpowers/specs/2026-12-17-docling-page-progress-design.md`

## Global Constraints

- 解析结果、缓存键、分块、检索、引用和数据库表结构不变。
- 旧 `/v1/parse` 保持 JSON 返回；新客户端使用 `/v1/parse/stream`。
- 进度只增不减并限制在总量内；缓存命中计入已完成。
- 不新增依赖，不改前端 2 秒轮询节奏。

## Review Focus

- 客户端在任意字节位置拆包时不能丢进度或最终结果。
- 流提前结束、错误事件、非 2xx 响应必须变成明确失败，不能当成功结果。
- 多区间和缓存命中不能重复计数、倒退或超过总页数。
- 视觉兜底与后续索引阶段的计数不能被 Docling 阶段遮蔽。
- 取消、删除、重试后的旧进度不能覆盖新执行。

---

### Task 1: Docling 服务进度流

**Files:** Modify `services/docling-parser/app.py`; Create `services/docling-parser/test_app.py`; Modify `services/docling-parser/README.md`.

**Interfaces:**
- `_ProgressState.apply(event) -> dict | None` 输出 `{type:"progress",stage,completedPages,totalPages}`。
- `POST /v1/parse/stream` 输出 NDJSON progress/result/error 行；`POST /v1/parse` 行为不变。

- [ ] 用 unittest 先写状态映射测试：等待、初始化、解析页数递增、乱序累计不倒退、阶段切换、未知事件忽略、非法计数忽略。
- [ ] 写流接口测试：模拟 converter 发出回调，断言先收到 progress 后收到 result；异常输出 error；旧接口仍返回原 JSON。
- [ ] 运行 `python -m unittest discover -s services/docling-parser -p "test_*.py" -v`，确认新测试因缺少实现失败。
- [ ] 在 `app.py` 实现状态映射、线程池旧接口和 NDJSON 流接口，运行测试通过。
- [ ] 更新 Docling README 接口说明并提交。

### Task 2: NestJS 流式客户端

**Files:** Modify `nestjs/src/modules/documents/parsers/docling.client.ts`; Create `nestjs/test/docling-client.spec.ts`.

**Interfaces:**
- `DoclingProgress { stage: "waiting"|"initializing"|"parsing"|"assembling"|"enriching"|"finishing"; completedPages: number | null; totalPages: number | null }`
- `DoclingClient.parse(bytes, filename, options?, signal?, onProgress?) -> Promise<DoclingParseResult>`，读取 `/v1/parse/stream`。

- [ ] 用本地 HTTP 服务写测试：NDJSON 被任意拆分仍按序回调并返回结果；error 事件抛错；无 result 结束抛错；非 2xx 抛错。
- [ ] 运行 `npx jest test/docling-client.spec.ts --runInBand`（在 `nestjs` 目录），确认因流接口未实现失败。
- [ ] 实现流读取、消息校验、错误映射和最终结果校验，运行测试通过并提交。

### Task 3: 分段聚合与任务持久化

**Files:** Create `nestjs/src/modules/documents/parsers/docling-progress.ts`; Modify `docling.parser.ts`, `parse-context.ts`, `indexing.service.ts`; Create `nestjs/test/docling-progress.spec.ts`; Modify `nestjs/test/docling-parser.spec.ts`, `nestjs/test/document-pipeline.spec.ts`.

**Interfaces:**
- `DoclingPageProgressTracker(totalPages?: number)` 提供 `update(event)`、`finishRange(pages)`，返回 `{pages,totalPages,doclingPhase}`。
- `ParseContext.progress` 的 counts 增加可选 `doclingPhase`，`totalPages/totalRegions` 允许 `null`。
- `IndexProgress` 增加可选 `doclingPhase`。

- [ ] 先写 tracker 测试：单区间、多区间、缓存区间、乱序/重复/越界事件、无事件仅返回结果。
- [ ] 先写解析器测试：fake client 在返回前调用 `onProgress`，断言 `progress` 与 `context.progress` 已收到页进度；多区间页数连续。
- [ ] 先写任务测试：fake parser 上报中间页数和阶段，阻塞在解析中时任务记录已可见；完成后计数正确。
- [ ] 运行对应 Jest 用例确认失败。
- [ ] 实现 tracker、解析器透传/聚合、IndexingService 持久化与节流规则，运行目标测试通过并提交。

### Task 4: 前端进度展示

**Files:** Modify `frontend/src/utils/index-progress.ts`, `frontend/src/features/upload/IndexProgressDetails.vue`, `DocumentList.vue`, `Upload.vue`; Modify `frontend/test/index-progress.test.mjs`.

**Interfaces:**
- `IndexProgress.doclingPhase?: DoclingProgressStage`。
- `doclingStatusLabel(progress?: IndexProgress | null): string`。
- `IndexProgressDetails` 新增可选 props：`stage?: string; completed?: number; total?: number | null`。

- [ ] 先写 node:test：等待、初始化、解析中有/无总页数、整理阶段、旧数据回退文案。
- [ ] 运行 `npm test`（在 `frontend` 目录），确认新测试失败。
- [ ] 实现类型和文案函数，更新组件展示 Docling 页进度和视觉兜底计数，两个调用方传入任务字段。
- [ ] 运行 `npm test` 与 `npm run build`，通过后提交。

### Task 5: 文档与完整验证

**Files:** Modify `docs/pdf-hybrid.md`; optionally `README.md`.

- [ ] 记录进度事件、新接口与前端展示行为。
- [ ] 运行 Python unittest、目标 Jest、完整 Jest、前端测试与构建、NestJS 构建。
- [ ] 检查 diff、无敏感信息/生成文件，进行最终代码审查并提交。
