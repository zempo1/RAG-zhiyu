# Docling + SourceUnit 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用 Docling 替换旧 OCR/版面/视觉解析管线，建立 SourceUnit → RetrievalChunk → 引用合并流程，并用两份真实 PDF 验证。

**Architecture:** Python `services/docling-parser` 用 Docling 标准 PDF 管线输出 DoclingDocument JSON；NestJS 映射为带 `sourceUnitId` 的 `ParsedDocument` 块；新 `SourceUnitChunker` 生成每个 SourceUnit 内的检索 chunk；检索命中后按 `sourceUnitId` 合并引用；删除旧 OCR/解析/引用特判代码。

**Tech Stack:** Python 3.12 + Docling 2.159、FastAPI、NestJS 12、Jest、PDF.js。

**Spec:** `docs/superpowers/specs/2026-12-15-docling-source-unit-design.md`

## Global Constraints

- 不执行 git commit / git add（用户要求）。
- Docling 标准 PDF 管线：OCR RapidOCR 中文、表格结构；公式/图片描述默认关闭。
- 同一段落/表格/公式/图的多个句子或 chunk 合并为一个 citation。
- 保留现有 BM25 + 向量 + RRF + rerank、前端 PDF.js 查看器、页面渲染。
- 真实文档：`2027公安考前聚焦3小时-配套讲义.pdf`、`1_生命的律动.pdf`。

## Review Focus

- Docling bbox 原点/页面旋转归一化后与 PDF.js 高亮一致。
- 同一段落多句只产生一个 citation，高亮覆盖全部行矩形。
- 跨页段落/表格保持同一 SourceUnit。
- 表格/公式不被切碎；表格大表按行重复表头。
- 旧索引/旧测试中依赖旧解析器的部分被清理或迁移，不留下失效 import。

---

### Task 1: Docling Python 解析服务

- [x] 创建 `services/docling-parser/app.py`、`requirements.txt`、`README.md`、`Dockerfile`。
- [x] `GET /health` 返回 ready/manifest/parserVersion；`POST /v1/parse` 接收 PDF，返回 `{manifest, parserVersion, pages, document}`；支持页码范围与 OCR 模式。
- [x] 使用 Docling `DocumentConverter` + `PdfPipelineOptions`；`do_ocr=True`、`do_table_structure=True`；RapidOCR 中文，扫描页默认 `OcrMode.FULL_PAGE`；模型缓存走 `HF_HOME`。

### Task 2: NestJS Docling 客户端与映射

- [x] 新增 `docling.client.ts`、`docling.parser.ts`、`parse-context.ts`。
- [x] `DoclingParser` 将 DoclingDocument 的正文树/表格/图片/公式映射为 `ParsedDocument` blocks，每个 block 带 `sourceUnitId`、`sourceUnitType`、`locations`/`anchors`、headingPath、contentType。
- [x] 更新 `parsed-document.ts`：`SourceLocation` 增加 `sourceUnitId`、`sourceUnitType`、`locations`。
- [x] 更新 `DocumentParser` PDF 路径使用 `DoclingParser`；Markdown 路径保留。
- [x] 新增 `docling-parser.spec.ts` 映射测试。

### Task 3: SourceUnitChunker 与引用合并

- [x] 新增 `source-unit.chunker.ts`：一个 chunk 只属于一个 sourceUnit；超预算才在句子边界切分；表格按行重复表头；公式/图原子；沿用 384/64 token 配置。
- [x] 修改 `RetrievalService.citationEvidence`/`expandTables`：按 `sourceUnitId` 合并证据；同 SourceUnit 只返回一个引用；移除旧 PDF citation 特判。
- [x] `SourceLocation` 支持 `sourceUnitId`。
- [x] 新增 `source-unit-chunker.spec.ts`、`source-unit-citation.spec.ts`。

### Task 4: 切换与删除旧代码

- [x] 更新 `DocumentsModule`/`IndexingService` 使用新 parser/chunker。
- [x] 删除 `services/pdf-analysis` 旧服务及 compose 引用。
- [x] 删除旧解析模块：`pdf-analysis.client.ts`、`adaptive-layout.ts`、`pdf-layout.ts`、`pdf-native-table.ts`、`pdf-table-layout.ts`、`scan-read-first.ts`、`reading-order.ts`、`pdf-visual.service.ts`、`vision-output.ts`、`reaction.ts`、`pdf-ocr-coverage.ts`、`parsed-page-cache.ts`、`recursive.chunker.ts`。
- [x] 删除 PDF 专用引用特判模块：`pdf-citation-segments.ts`、`pdf-prose-citations.ts`、`pdf-structural-citations.ts`、`pdf-table-evidence.ts`、`pdf-table-backfill.service.ts`、`pdf-section-evidence.ts`、`pdf-reading-context.ts`。
- [x] 删除/替换依赖旧模块的测试；保留并适配检索/引用/页面渲染测试。
- [x] 保留 `source-anchors.ts`、`page-assets.service.ts`、`pdf-render-cache.ts`、`vision-scheduler.ts`、`citations.ts`、前端 PDF.js；保留通用 `semantic-windows.ts` 供 SourceUnitChunker 使用。

### Task 5: 验证

- [x] 启动 Docling 服务，解析两份真实 PDF：
  - `1_生命的律动.pdf` 全量：35 页、43,646 字符、304 blocks、314 chunks；`花青素`/`叶枕` 命中；多句段落为一个 chunk。
  - `2027公安考前聚焦3小时-配套讲义.pdf` 全量 38 页：`OcrMode.FULL_PAGE` 下 38 页、944 texts、4 tables、1 picture、30,411 字符、651 blocks、477 chunks；第 11 页含“传唤犯罪嫌疑人”，第 8 页三条伤情鉴定情形位于同一 SourceUnit chunk；解析约 177 秒。
- [x] `npm run build` 通过。
- [x] 全量 Jest：426 passed，1 个既有沙箱失败 `agentic-evaluation-cli.spec.ts`。
