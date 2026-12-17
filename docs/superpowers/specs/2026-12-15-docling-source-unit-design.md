# 基于 Docling 的统一文档模型与 SourceUnit 分块设计

日期：2026-12-15  
状态：待批准（方案已选 Docling；等待设计确认后进入实施计划）

## 意图与原因

当前项目的检索/引用骨架（BM25 + 向量 + RRF + rerank、父子块扩展、页面锚点、PDF 高亮）方向可用，但 PDF 解析与引用单元存在结构性问题：

1. 扫描/混合页由自研 OCR 行检测、版面启发式和视觉 LLM 拼接完成；表格、公式缺少稳定的结构化模型，准确率上限受自研管线限制。
2. OCR 段落被拆成句子块，文档块之间用 `\n\n` 连接；引用切片又按 `\n\n`、句子结尾和几何间隙切分，导致**同一段落变成多个引用编号/多组高亮**。
3. 没有贯穿解析 → 分块 → 检索 → 引用的稳定 `SourceUnit`（段落/表格/公式/图）标识；引用只能靠 `splitPdfCitation`、`proseCitations`、`structuralPdfCitations`、表格/章节补全等特判反推结构。
4. parent 是跨块的 1536 token 窗口，不是段落/表格本身；命中子块后引用可能被扩大到多个段落，或仍需几何规则再拆。
5. 表格/公式在 ≤8192 token 时整块作为一个 chunk，容易超过 embedding 模型实际输入长度，稀释向量并降低召回。

调研的成熟项目（RAGFlow、Docling、MinerU、Marker、Unstructured、Kotaemon）共同点：

- 解析阶段输出结构化文档（块层级、阅读顺序、bbox、表格结构、公式、图片说明），而不是只输出纯文本；
- 分块基于文档结构/语义元素，只在单个元素超限时按 token 切分；
- 引用/高亮由稳定的来源单元或块 provenance 驱动，而不是在回答阶段按文本规则重新切分；
- 检索多路召回 + 重排，引用可追溯。

## 目标

- 使用 **Docling** 作为本地 PDF 解析服务，统一处理原生文字、扫描、图文混合、表格、公式、多栏和图片定位。
- 建立 `SourceUnit` 与 `RetrievalChunk` 两层模型：
  - `SourceUnit`：段落/列表/标题/表格/公式/图等展示与引用单元；
  - `RetrievalChunk`：sourceUnit 内按 tokenizer 切分的检索单元。
- 同一段落（同一 `SourceUnit`）的多个句子/chunk 在引用中合并为**一个引用编号、一个高亮组**；高亮覆盖该段落的全部行矩形。
- 保留现有混合检索算法（BM25、向量、RRF、rerank）和前端 PDF.js 查看器；替换解析层和 PDF 专用引用切分逻辑。
- 建立可重复的解析/检索/引用评估集，不凭感觉改参数。

## 非目标

- 不在本次重写 BM25/向量/rerank 算法。
- 不引入 RAGFlow 运行时；只借鉴其文档结构、分块与引用思路。
- 不重建完整 RAGFlow 的模板分块体系；先做 PDF 通用流程。
- 不在本次支持旧索引与新索引的长期双轨；旧文档需要重建索引。
- 不用 VLM 管线替代标准 PDF 管线处理正文/表格；VLM 仅用于可选的图片描述/公式 enrichment。
- 不改变前端 PDF.js 查看器的页面渲染与高亮绘制方式（只调整后端引用分组）。

## 反目标

- 把正文或表格再次交给视觉 LLM 当主路径。
- 按 `\n\n`/句子边界在引用阶段切碎同一段落。
- 把超大表格整块塞进一个 embedding chunk。
- 为兼容旧结构继续维护多套 PDF 引用切分特判。
- 在未完成基准验证前删除仍被现有索引使用的解析代码。

## 约束

- Docling 以本地 Python 服务运行，可 Docker 部署，模型本地/离线；不引入外部云解析。
- Docling 使用标准 PDF 管线：`do_ocr=true`、`do_table_structure=true`；OCR 引擎首选 RapidOCR（中文）。默认 `DOCLING_OCR_MODE=auto`：按页检测 PDF 原生文本层，有原生文本的页面使用 `default`（保留原生文字，避免整页 OCR 丢失数字/表格短文本），无原生文本的扫描页使用 `OcrMode.FULL_PAGE` 保证整页召回；可通过配置显式覆盖；公式 enrichment 和图片描述按需启用。
- 引用高亮仍需页面渲染：保留前端 PDF.js 和现有页面/区域图片渲染能力，不依赖 OCR 服务。
- 现有 MySQL/任务队列/缓存/权限/检索接口保持不变；文档解析结果需可按 PDF hash + 模型 manifest + 解析选项缓存。
- 新索引需要提升 parser/chunker/citation 版本；旧 revision 的精确引用以重建为准。
- 当前项目后端为 NestJS，Python 服务只负责文档解析，不承载检索/聊天/权限。

## 已确定的设计决定

- **所有文档类型统一走 SourceUnit**：Markdown 也映射为 SourceUnit（`page`/`bbox` 可为空，位置用文档内偏移）；不保留第二套旧分块器。PDF 的 SourceUnit 带页面和 bbox，Markdown 的 SourceUnit 带 heading/offset。
- **跨页 SourceUnit 保持为一个引用单元**：段落/表格可以跨页，`SourceUnit.locations` 保存每页的 page + bbox/rects；引用仍只有一个编号/高亮组，高亮可跨页。
- **原生矢量表格用 PDF.js 网格恢复**：当 Docling 表格行列合并或把续表输出为普通段落时，按 PDF 矢量边框恢复列/行与单元格文本，再与相邻页同列表格合并为一个 table SourceUnit；扫描件仍以 Docling OCR 表格为准。
- **超大 SourceUnit 的上下文规则**：SourceUnit 能放进本次上下文预算时整段提供给模型；超出时只提供命中的 chunk 及同 SourceUnit 内相邻句子/行（不超过预算），但 citation 仍归属于同一 SourceUnit，只使用一个引用编号，高亮只覆盖实际提供的 spans；不把超大 SourceUnit 静默丢弃。
- **切换策略**：后台按文档重建，旧 active revision 在新 revision 发布前继续服务，不要求停机；每篇文档发布新 revision 后切换。旧聊天中保存的引用快照保留，但旧索引的精确高亮不保证，前端回退到页码/原文快照。发布前全量重建完成后再删除旧解析/OCR/引用特判代码。
- **公式/图片 enrichment 默认策略**：第一版标准管线默认启用 OCR + 表格结构；公式 enrichment 和图片描述作为可配置项，默认关闭，先跑公式样本基准；若公式门禁不达标，再启用本地 VLM/CodeFormula enrichment。图片默认使用 Docling 的图片 bbox + caption，需要图意理解时再接现有视觉 LLM 或 Docling VLM。

## 方案选择

### 方案 A：小修当前自研管线（不采用）

保留自研 OCR/版面/视觉解析，仅增加 SourceUnit ID、引用合并、表格切分。改动小，但解析准确率上限和长期维护成本不变，复杂 PDF 仍需不断打补丁。

### 方案 B：Docling 解析 + 应用层自研 SourceUnit/Chunk/引用（选定）

Docling 负责版面、阅读顺序、OCR、表格结构、公式/图片定位和 provenance；NestJS 负责统一文档模型、分块、检索、引用合并和前端高亮。解析精度由成熟模型保证，应用层保持可控、可测试。

### 方案 C：直接引入 RAGFlow（不采用）

成熟但体系重，与现有 NestJS 用户/知识库/任务/聊天重复；模板分块和引用粒度仍需定制，迁移成本高。

### 方案 D：参考 RAGFlow 自己重写 DeepDoc（不采用）

自研 OCR/版面/表格结构模型周期长、风险高，且无法短期达到成熟模型准确率；只借鉴应用层逻辑。

## 目标架构

```text
PDF
  ↓
services/docling-parser（Python / Docling 标准 PDF 管线）
  ├─ 版面分析 / 阅读顺序
  ├─ OCR（RapidOCR 中文，可配置）
  ├─ 表格结构（TableFormer）
  ├─ 公式 enrichment（可配置）
  └─ 输出 DoclingDocument JSON + page 信息 + manifest
  ↓
NestJS DocumentModel（新增）
  ├─ 归一化 bbox 到页面左上角 [0,1]
  ├─ SourceUnit：段落/列表/标题/表格/公式/图
  ├─ SourceUnit.location：page、bbox/rects、sectionPath、readingOrder
  └─ 引用/检索元数据
  ↓
SourceUnitChunker（替换 RecursiveChunker）
  ├─ 一个 chunk 只属于一个 SourceUnit
  ├─ 段落内按 tokenizer 切分，超限才拆分
  ├─ 表格按行组切分并重复表头，仍指向同一 table SourceUnit
  └─ 公式/图/列表保持语义单元
  ↓
现有 RetrievalService
  ├─ BM25 + 向量 + RRF + rerank（保留）
  ├─ chunk → SourceUnit 解析
  └─ 同一 SourceUnit 的证据合并、去重
  ↓
Citation（简化）
  ├─ 一个 SourceUnit 一个 citation number / 高亮组
  ├─ 段落：全部行矩形；表格：表格 bbox（可选行/单元格锚点）
  └─ 公式/图：对应区域 bbox
  ↓
前端 PDF.js 查看器（保留）
```

## Docling 服务接口

服务：`services/docling-parser`（替换 `services/pdf-analysis`；先并行验证，达标后删除旧服务）。

- `GET /health` → `{ ready: boolean, manifest: string, parserVersion: string }`
- `POST /v1/parse`（multipart PDF + 选项）→
  ```json
  {
    "manifest": "模型/权重/解析器版本指纹",
    "parserVersion": "docling-standard-v1",
    "pages": [{ "page": 1, "width": 595.0, "height": 842.0 }],
    "document": { "...": "DoclingDocument JSON" }
  }
  ```
- 选项：`ocr`、`ocrLang`（默认 `["ch"]`）、`tableStructure`、`formulaEnrichment`、`pictureDescription`。默认标准管线；不启用 VLM 全页解析。
- 缓存：NestJS 以 PDF sha256 + 选项 + manifest + parserVersion 缓存完整解析结果；页面/区域图片继续按需渲染。
- 解析阶段不做流式页进度承诺；任务进度可在映射/分块/向量化阶段报告，超时通过配置调整。
- bbox 在 NestJS 归一化为现有前端约定的左上角 `[x0,y0,x1,y1]`，保留原始 Docling 坐标用于调试。

## 数据模型

### SourceUnit

```ts
interface SourceUnit {
  id: string;                 // 稳定：documentId + page + docling self_ref/块序号
  type: "paragraph" | "list" | "table" | "formula" | "figure" | "heading";
  page?: number;              // PDF 1-based；Markdown 可为空
  bbox?: [number, number, number, number]; // 归一化左上角；Markdown 可为空
  locations?: { page: number; bbox: [number, number, number, number]; rects?: [number, number, number, number][] }[];
  rects?: [number, number, number, number][]; // 可选行/多矩形
  text: string;               // 展示与引用文本（表格为 Markdown/HTML 摘要，公式为 LaTeX）
  markdown?: string;
  html?: string;              // 表格结构
  latex?: string;             // 公式
  caption?: string;           // 图/表标题
  sectionPath: string[];      // 标题层级
  readingOrder: number;
  parentId?: string;          // 文档结构父子关系
  docRef?: string;            // Docling self_ref/provenance
}
```

- 标题主要作为 `sectionPath` 元数据，不单独进入检索 chunk（除非标题本身承载检索内容）。
- 列表项合并为一个 `list` SourceUnit，避免每个列表项成为一个碎片引用。
- 图/表 caption 归属对应 SourceUnit，不拆成独立引用。
- `SourceUnit` 是引用和回答上下文的最小单元；`RetrievalChunk` 是检索单元。
- 跨页的段落/表格合并为一个 SourceUnit，`locations` 记录各页位置；同一 SourceUnit 的引用编号只有一个。
- Markdown 文档同样映射到 SourceUnit：`page`/`bbox` 为空，位置使用原文偏移，引用以文本片段展示。

### RetrievalChunk

```ts
interface RetrievalChunk {
  id: string;
  sourceUnitId: string;       // 一个 chunk 只属于一个 SourceUnit
  text: string;               // 用于 BM25/rerank/embedding 的片段
  location: SourceLocation;   // page、bbox/anchors、sourceUnitId
  tokenCount: number;
  tableRowRange?: [number, number]; // 表格 chunk 的行范围
  embeddingText?: string;     // text + sectionPath + caption 等上下文
}
```

- 默认目标 384 token；单个 SourceUnit 超过目标时按句子边界切分，只有同一 SourceUnit 内才允许 overlap（64 token）。
- 单个 SourceUnit 超过 1536 token 时按句子/表格行边界继续切分；不做跨段落、跨 SourceUnit 的 chunk 合并。
- 表格：按行组切分，每块重复表头；chunk 指向同一个 table SourceUnit，引用仍显示完整表格或相关表格区域。
- 公式、图：原子 SourceUnit，不切分；图的描述仅作为 figure SourceUnit 的文本/caption。

## 检索与引用

- 保留现有 `RetrievalService.search` 的 BM25/向量/RRF/rerank。
- 索引阶段把 `SourceUnit` 的 `sectionPath`、caption、表格表头等作为上下文写入 `embeddingText`，但检索 chunk 文本保持片段本身。
- 命中 chunk 后解析到 `SourceUnit`：
  - 同一 `SourceUnit` 的多个命中合并；
  - 回答引用只返回该 `SourceUnit` 一次；
  - 引用文本为 `SourceUnit.text`（表格保留结构化文本/HTML 摘要），位置为 `SourceUnit` bbox/rects。
- 删除 PDF 专用的引用拆分/合并逻辑；通用 `normalizeCitations` 保留。
- 前端 `PdfReader.vue` 继续按 `location.anchors`/`rects` 画高亮；同一段落多行用多个矩形，但只对应一个 citation 编号。

## 删除清单（新管线验证通过后）

先保留、迁移验证通过后再删，避免旧索引/回滚失效。

- 删除 `services/pdf-analysis` 整个服务及 Docker/模型配置（旧 PaddleOCR + PP-DocLayout-M 服务）。
- 删除 NestJS 旧 PDF 解析与视觉管线：
  - `pdf-analysis.client.ts`
  - `adaptive-layout.ts`
  - `pdf-layout.ts`
  - `pdf-native-table.ts`
  - `pdf-table-layout.ts`
  - `scan-read-first.ts`
  - `reading-order.ts`
  - `pdf-visual.service.ts`
  - `vision-output.ts`、`reaction.ts`、`pdf-ocr-coverage.ts`
  - `parsed-page-cache.ts`（由 Docling 文档缓存替代）
- 删除旧分块器：`recursive.chunker.ts`、`semantic-windows.ts`（由 `SourceUnitChunker` 替代）。
- 删除 PDF 专用引用启发式：
  - `pdf-citation-segments.ts`
  - `pdf-prose-citations.ts`
  - `pdf-structural-citations.ts`
  - `pdf-table-evidence.ts`
  - `pdf-table-backfill.service.ts`
  - `pdf-section-evidence.ts`
  - `pdf-reading-context.ts`
- 保留并适配：`source-anchors.ts`、`page-assets.service.ts`、`pdf-render-cache.ts`、`vision-scheduler.ts`（页面/区域渲染与可选图片描述需要）、`citations.ts`、前端 PDF 查看器。
- 删除/替换对应测试：`hybrid-layout.spec.ts`、`pdf-hybrid-pipeline.spec.ts`、`pdf-regions.spec.ts`、`pdf-analysis.spec.ts`、`scan-read-first.spec.ts`、`native-column-order.spec.ts`、`pdf-citation-granularity.spec.ts` 等中依赖旧解析/旧引用特判的部分；保留并新增 SourceUnit/Docling/检索回归测试。

## 分阶段实施

1. **基准与契约**：在独立分支/服务中接入 Docling，解析两份真实 PDF + 公开样本页，记录文字召回、表格准确率、公式、多栏、耗时；确认 `POST /v1/parse` JSON 契约。
2. **Docling 解析服务**：实现 `services/docling-parser`，标准 PDF 管线、RapidOCR 中文、表格结构、公式配置、manifest/health；保留旧服务并行。
3. **统一文档模型**：新增 `DocumentModel`/`SourceUnit`/`RetrievalChunk` 映射，bbox 归一化，DoclingDocument → SourceUnit；保留 Markdown 文档解析路径。
4. **SourceUnitChunker**：实现 sourceUnit 内切分、表格行组+重复表头、公式/图/列表原子、引用单元映射；替换旧 chunker。
5. **引用与检索适配**：RetrievalService 按 SourceUnit 合并证据；Citation 增加 `sourceUnitId`；前端继续多矩形高亮；删除 PDF 专用引用切分模块。
6. **切换与清理**：提升 parser/chunker/index 版本；全量重建现有文档；验证通过后删除旧 OCR 服务、旧解析器、旧分块器和旧引用特判；删除旧测试并补新测试。
7. **评估门禁**：建立问题 → 标准答案 SourceUnit/表格/公式 → 期望引用 的评估集，持续跑解析/召回/引用指标。

## 验证方案

- **解析基准**：两份真实 PDF（`2027公安考前聚焦3小时-配套讲义.pdf`、`1_生命的律动.pdf`）+ 额外混合页/多栏/表格/公式样本；对比当前管线的文字召回、表格单元格准确率、公式准确率、阅读顺序、单页耗时。
- **引用正确性**：
  - 同一段落多句话 → 1 个 citation 编号、1 个高亮组、覆盖该段全部行矩形；
  - 表格跨 chunk → 仍指向同一 table SourceUnit，高亮表区域；
  - 公式/图 → 对应 bbox 高亮；
  - 回答引用不再按 `\n\n`/句子边界切碎。
- **检索回归**：现有 BM25/向量/RRF/rerank 测试、parent/evidence 相关测试适配后通过；新增 Recall@k、MRR、引用 Precision/Recall 评估。
- **回归测试**：全量 Jest、`npm run build`、Docling Python 测试；旧测试中依赖已删除解析/引用特判的用例替换为新契约测试。
- **部署验证**：Docling 服务本地/Docker 健康检查、manifest 一致性、缓存命中、超时/失败重试。

## 风险与开放问题

- Docling 中文扫描件/表格在真实文档上的准确率与耗时尚未实测；必须先跑基准，不达标则调整 OCR 引擎/表格选项或改用 MinerU 作为解析后端（应用层 SourceUnit 设计不变）。
- 公式 enrichment、图片描述可能需要本地 VLM，资源占用和耗时需评估；默认不启用图片描述，图先保留 caption + bbox。
- 旧索引重建需要停机/批量任务窗口；旧 revision 的精确引用不保证，需明确重建策略。
- Docling bbox 坐标原点/旋转/页面尺寸与现有前端坐标需做归一化测试。
- 删除旧代码前需确认没有其他模块依赖（特别是页面渲染、Markdown 解析、通用引用归一化）。
- 若需要保留旧 OCR 服务作为回退，可在切换期并行；确认稳定后再删除 `services/pdf-analysis`。
