# Docling + 硅基流动视觉兜底 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 Docling 标准解析之后，用内容质量门控识别需要视觉兜底的页面/图片/空表格/空公式，调用现有 NestJS `LlmService` 的硅基流动 vision 角色，把结果写回可检索、可引用的 SourceUnit。

**Architecture:** `DoclingParser` 取得原始 Docling JSON 后，`VisionFallbackService` 用纯函数质量门控生成候选，`PdfVisionRenderer` 从原 PDF 渲染页面/区域，`LlmService` 调用 vision 角色，`mapDoclingDocument()` 在最终偏移计算前合并 enrichment。Docling Python 服务、前端和现有 `SourceUnitChunker` 不变。

**Tech Stack:** NestJS, TypeScript, Jest (ESM), pdfjs-dist, @napi-rs/canvas, sharp, pdfkit (测试生成 PDF), 现有 `LlmService`/`modelBinding`/`RequestScheduler`。

**Spec:** [2026-12-16-docling-vision-fallback-design.md](../specs/2026-12-16-docling-vision-fallback-design.md)

## Global Constraints

- **不要执行 `git add` 或 `git commit`**。用户明确禁止；每个任务结束只运行测试并保留工作区改动。
- 不修改 `services/docling-parser`；不在 Docling 容器里放 API Key；不开启 `DOCLING_PICTURE_DESCRIPTION` / `DOCLING_FORMULA_ENRICHMENT`。
- 视觉调用只走现有 `LlmService` 的 vision 角色；API Key 只从 NestJS 配置/任务模型快照读取。
- 不按 PDF 类型、文件名或元数据分支；所有判断基于 Docling 输出和页面渲染结果。
- 质量门控默认值必须与设计文档一致：`MIN_PAGE_TEXT_CHARS=30`、`MIN_PAGE_INK_RATIO=0.005`、`MIN_PICTURE_TEXT_CHARS=4`、`MIN_PICTURE_AREA_RATIO=0.02`、`REPEATED_PICTURE_MIN_PAGES=2`、`REPEATED_TEXT_MIN_PAGES=3`、`REPEATED_TEXT_MAX_CHARS=100`、`MAX_CALLS_PER_DOCUMENT=50`、`MAX_IMAGE_SIDE=1600`、`MAX_OUTPUT_CHARS=4000`、`CACHE_DIR=.data/vision-fallback`、`PROMPT_VERSION=vision-fallback-v1`。
- `VISION_ENABLED=false` 或 `VISION_FALLBACK_ENABLED=false` 时不能调用视觉模型；没有任务快照 vision binding 的 API Key 时跳过并记录日志。
- 视觉调用失败、超时、空输出、认证失败或达到调用上限时 fail-open；取消/删除/索引被取代必须继续抛出，不能吞掉。
- 视觉结果不写回 Docling 原始 JSON 缓存；独立缓存按图片 hash + 模型身份 + 提示词版本复用。
- 不记录图片 base64、完整提示词、API Key 或敏感正文。
- 现有前端 `vision` 阶段文案已存在，本计划不改前端。

## Review Focus

1. **扫描背景不是 PictureItem 的低文字页**：Docling 没有图片节点但 OCR 几乎为空时，必须仍能通过“低文字 + 非空白页”触发整页兜底，而不是依赖图片面积。
2. **OCR 正常扫描页里的重复水印/小图**：大量跨页重复 bbox 或小面积图片不能产生几十次视觉调用；重复几何过滤和最小面积过滤必须生效。
3. **跨页单元遇到整页兜底**：包含兜底页的跨页段落/表格必须整体删除，避免其他页引用里混入兜底页文字。
4. **视觉失败/限流/取消**：超时、认证失败、空输出、达到调用上限要 fail-open；任务取消、文档删除、索引版本被取代要 rethrow。
5. **空表格有 caption、空公式在默认 Docling 配置下**：有 caption 但没有 cells 的表格仍要触发；视觉公式必须标记 `uncertain`，不能标成 `verified`。

---

## Task 1: 抽取共享 Docling 文档辅助函数

**Files:**
- Create: `nestjs/src/modules/documents/parsers/docling-document.ts`
- Modify: `nestjs/src/modules/documents/parsers/docling.parser.ts`
- Test: `nestjs/test/docling-parser.spec.ts`（现有测试作为回归基线）

**Interfaces:**
- Consumes: 现有 `mapDoclingDocument()` 的 Docling JSON 形状。
- Produces:
  - `type DoclingNode = Record<string, any>`
  - `interface DoclingPageInfo { page: number; width: number; height: number }`
  - `interface DoclingNodeEntry { kind: "text" | "table" | "picture" | "group"; node: DoclingNode }`
  - `function doclingNodes(document: DoclingNode): Map<string, DoclingNodeEntry>`
  - `function doclingBodyOrder(document: DoclingNode, nodes: Map<string, DoclingNodeEntry>): { kind: "text" | "table" | "picture"; node: DoclingNode }[]`
  - `function doclingCaptionText(node: DoclingNode, nodes: Map<string, DoclingNodeEntry>): string`
  - `function doclingPictureChildTexts(node: DoclingNode, nodes: Map<string, DoclingNodeEntry>, bodyTextValues: Set<string>): string[]`
  - `function doclingTableCells(node: DoclingNode): { text: string }[]`
  - `function doclingNormalizeBox(bbox: DoclingNode, page: DoclingPageInfo | undefined): RegionBox`
  - `function doclingNodeLocations(node: DoclingNode, pages: Map<number, DoclingPageInfo>): SourceUnitLocation[]`

- [ ] **Step 1: 运行现有基线测试**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/docling-parser.spec.ts --runInBand
```
Expected: 现有 Docling 映射和图片子文本测试全部 PASS。

- [ ] **Step 2: 创建共享辅助模块**

把 `docling.parser.ts` 中现有的节点表、body 遍历、caption、图片 children 去重、表格单元格、bbox 归一化和 locations 计算提取到 `docling-document.ts`，保持函数行为不变。`doclingBodyOrder()` 只遍历 body 和 group，不递归 picture children（与当前映射一致）。

- [ ] **Step 3: 让 `docling.parser.ts` 使用共享函数**

删除 parser 中的重复实现，改为 import 上述函数；`mapDoclingDocument()` 对外行为不变。

- [ ] **Step 4: 运行回归测试和构建**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/docling-parser.spec.ts --runInBand
npm run build
```
Expected: 测试 PASS，构建通过。

---

## Task 2: 实现纯函数视觉质量门控规划器

**Files:**
- Create: `nestjs/src/modules/documents/parsers/vision-fallback.types.ts`
- Create: `nestjs/src/modules/documents/parsers/vision-fallback.plan.ts`
- Test: `nestjs/test/vision-fallback-plan.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `DoclingNode`、`DoclingPageInfo` 和共享辅助函数。
- Produces:
  - `interface VisionFallbackOptions { minPageTextChars: number; minPageInkRatio: number; minPictureTextChars: number; minPictureAreaRatio: number; repeatedPictureMinPages: number; repeatedTextMinPages: number; repeatedTextMaxChars: number }`
  - `type VisionCandidateKind = "page" | "picture" | "table" | "formula"`
  - `interface VisionCandidate { kind: VisionCandidateKind; page: number; bbox: RegionBox; selfRef?: string; reason: string }`
  - `interface VisionEnrichment { page: number; bbox: RegionBox; kind: VisionCandidateKind; targetRef?: string; text: string }`
  - `function planVisionFallback(document: DoclingNode, pages: DoclingPageInfo[], options: VisionFallbackOptions): VisionCandidate[]`

规则：
- 有效正文文字量统计非 `furniture` 的正文文字、表格单元格文字、图片 caption/去重 children 文本；排除页眉页脚和跨页重复短文本。
- 有效正文低于 `minPageTextChars` 的页面产生 `page` 候选，并抑制该页的 picture/table/formula 候选。
- 非整页兜底页中，图片可用文本低于 `minPictureTextChars`、面积占比不低于 `minPictureAreaRatio`、且同一归一化 bbox 不在至少 `repeatedPictureMinPages` 页重复出现时产生 `picture` 候选。
- 空表格（没有 cells，caption 不算内容）产生 `table` 候选；空 formula 节点产生 `formula` 候选。
- 候选排序：`page` 优先，其次 `table`/`formula`，最后 `picture`；同优先级按页码升序、bbox 面积降序。
- 规划器不负责空白页渲染检测；`page` 候选在服务层渲染后判断是否空白。

- [ ] **Step 1: 写失败测试**

在 `vision-fallback-plan.spec.ts` 中构造小型 Docling fixture，至少覆盖：
```ts
it("returns no candidates for a text-rich page", ...)
it("creates a page candidate for a low-text page even without a picture", ...)
it("suppresses picture candidates on a page already covered by page fallback", ...)
it("skips repeated picture geometry and pictures below the minimum area", ...)
it("counts table cells, captions and picture text in effective page text", ...)
it("creates a picture candidate when usable picture text is below the threshold", ...)
it("creates a table candidate even when the table has a caption", ...)
it("creates a formula candidate for an empty formula node", ...)
it("filters repeated boilerplate text from effective page text", ...)
it("orders page candidates before table/formula/picture candidates", ...)
```
断言候选的 `kind`、`page`、`selfRef` 和顺序。

- [ ] **Step 2: 运行测试确认 RED**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/vision-fallback-plan.spec.ts --runInBand
```
Expected: FAIL，提示 `planVisionFallback`/模块不存在。

- [ ] **Step 3: 实现类型和规划器**

实现 `planVisionFallback()` 和上述辅助逻辑；复用 Task 1 的 `doclingNodes`、`doclingBodyOrder`、`doclingCaptionText`、`doclingPictureChildTexts`、`doclingTableCells`、`doclingNormalizeBox`。不要引入渲染或 LLM 调用。

- [ ] **Step 4: 运行测试确认 GREEN**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/vision-fallback-plan.spec.ts --runInBand
```
Expected: 全部 PASS。

---

## Task 3: 增加视觉兜底配置校验

**Files:**
- Modify: `nestjs/src/config/configuration.ts`
- Test: `nestjs/test/vision-fallback-config.spec.ts`

**Interfaces:**
- Consumes: 现有 `validateConfig()`。
- Produces: `ConfigService` 可读取的上述配置键；布尔值支持布尔和字符串 `"true"`/`"false"`；数值范围校验；`VISION_FALLBACK_CACHE_DIR` 解析为绝对路径。

- [ ] **Step 1: 写失败测试**

测试默认值、字符串布尔值、缓存目录解析和非法值：
```ts
const base = { STORAGE_DRIVER: "memory", JWT_SECRET: "x".repeat(32) };
it("provides vision fallback defaults", ...)
it("parses string false for VISION_FALLBACK_ENABLED and VISION_ENABLED", ...)
it("rejects invalid vision fallback ratios and limits", ...)
it("resolves VISION_FALLBACK_CACHE_DIR", ...)
```

- [ ] **Step 2: 运行测试确认 RED**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/vision-fallback-config.spec.ts --runInBand
```
Expected: FAIL，缺少配置项/默认值。

- [ ] **Step 3: 在 `configuration.ts` 中实现配置**

按设计文档加入默认值和校验；`VISION_FALLBACK_ENABLED` 默认 `true`；`VISION_FALLBACK_CACHE_DIR` 使用 `resolve(...)`。不要改动 Docling 相关默认行为。

- [ ] **Step 4: 运行测试确认 GREEN**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/vision-fallback-config.spec.ts test/pdf-analysis-config.spec.ts --runInBand
```
Expected: 全部 PASS。

---

## Task 4: 实现 PDF 页面/区域渲染与空白检测

**Files:**
- Create: `nestjs/src/modules/documents/parsers/pdf/vision/pdf-vision-renderer.ts`
- Test: `nestjs/test/pdf-vision-renderer.spec.ts`

**Interfaces:**
- Consumes: `renderPdfRegion()` / `withPdfPageRaster()`、`pdfjs-dist`、`sharp`。
- Produces:
  - `interface VisionRenderScope { signal?: AbortSignal; guard?: () => Promise<unknown> }`
  - `interface VisionPageRenderer { render(page: number, bbox: RegionBox): Promise<Buffer>; destroy(): Promise<void> }`
  - `class PdfVisionRenderer { open(bytes: Uint8Array, scope?: VisionRenderScope): Promise<VisionPageRenderer> }`
  - `function imageInkRatio(png: Buffer, darkThreshold?: number): Promise<number>`
  - `function resizePngForVision(png: Buffer, maxSide: number): Promise<Buffer>`

- [ ] **Step 1: 写失败测试**

使用 `sharp` 生成白/黑 PNG，用 `pdfkit` 生成一页测试 PDF：
```ts
it("computes ink ratio for blank and dark images", ...)
it("resizes PNG images without upscaling beyond the requested side", ...)
it("renders a PDF page region to a PNG", ...)
it("destroys the loaded PDF document", ...)
```
断言 PNG 头、尺寸、白图 `inkRatio` 接近 0、黑图接近 1。

- [ ] **Step 2: 运行测试确认 RED**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/pdf-vision-renderer.spec.ts --runInBand
```
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现渲染器**

`open()` 用 `pdfjs-dist/legacy/build/pdf.mjs` 加载一次 PDF；`render()` 获取页面并调用现有 `withPdfPageRaster()` + `renderPdfRegion()`；`destroy()` 释放 PDF 文档。`imageInkRatio()` 用 `sharp` 转灰度、缩到约 256px、统计亮度低于阈值的像素占比；`resizePngForVision()` 保持比例缩放到最长边不超过 `maxSide`。渲染失败让调用方处理，不在渲染器吞错。

- [ ] **Step 4: 运行测试确认 GREEN**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/pdf-vision-renderer.spec.ts test/pdf-render-cache.spec.ts --runInBand
```
Expected: 全部 PASS。

---

## Task 5: 让 `mapDoclingDocument()` 支持视觉 enrichment 写回

**Files:**
- Modify: `nestjs/src/modules/documents/parsers/docling.parser.ts`
- Test: `nestjs/test/vision-fallback-mapping.spec.ts`

**Interfaces:**
- Consumes: Task 2 的 `VisionEnrichment` 类型；Task 1 的辅助函数。
- Produces: `mapDoclingDocument(document, pagesInput, enrichments: VisionEnrichment[] = []): ParsedDocument`

合并规则：
- 图片 enrichment：有 caption 时保留 caption 并追加视觉文本；没有 caption 时用视觉文本替换短/空文本；保留原 figure `sourceUnitId` 和 bbox。
- 整页 enrichment：删除该页所有非标题单元（含跨页单元整体删除），保留标题块用于 `headingPath`；生成 `sourceUnitType: "paragraph"`、`contentType: "ocr"`、`sourceUnitId: "vision:page:<page>"`、整页 bbox 的单元；插入到该页阅读顺序位置。
- 空表格 enrichment：caption 保留并与视觉 Markdown 合并；保留 table SourceUnit。
- 空公式 enrichment：保留 formula SourceUnit，`formula.status = "uncertain"`。
- 所有 enrichment 在最终文本偏移和 anchors 计算前合并；空文本不生成块。

- [ ] **Step 1: 写失败测试**

在 `vision-fallback-mapping.spec.ts` 中覆盖：
```ts
it("appends picture enrichment to a caption", ...)
it("replaces short picture text with vision text when there is no caption", ...)
it("drops non-heading units on a page enrichment and adds one page ocr unit", ...)
it("drops a multi-page unit that contains a page-enrichment page", ...)
it("keeps a table caption and merges vision markdown into an empty table", ...)
it("marks a vision formula as uncertain", ...)
it("keeps offsets and anchors consistent after enrichment", ...)
```

- [ ] **Step 2: 运行测试确认 RED**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/vision-fallback-mapping.spec.ts --runInBand
```
Expected: FAIL，第三参数被忽略/输出不符合预期。

- [ ] **Step 3: 修改 `mapDoclingDocument()`**

在构建 `units` 时按 `targetRef` 查找 picture/table/formula enrichment；在构建 `blocks` 前按页处理 page enrichment（删除/插入 synthetic unit）；保持现有 `SourceUnit`、locations、anchors 和 `ParsedDocument.text` 偏移一致。标题块保留但现有 chunker 会跳过标题。

- [ ] **Step 4: 运行测试确认 GREEN**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/vision-fallback-mapping.spec.ts test/docling-parser.spec.ts --runInBand
```
Expected: 全部 PASS。

---

## Task 6: 实现 `VisionFallbackService`

**Files:**
- Create: `nestjs/src/modules/documents/parsers/vision-fallback.prompt.ts`
- Create: `nestjs/src/modules/documents/parsers/vision-fallback.service.ts`
- Test: `nestjs/test/vision-fallback-service.spec.ts`

**Interfaces:**
- Consumes: Task 2 的 `planVisionFallback()`、Task 3 的配置、Task 4 的 `PdfVisionRenderer`、现有 `LlmService`、`modelBinding()`、`visionPool()`、`ParseContext`。
- Produces:
  - `function visionPrompt(kind: VisionEnrichment["kind"]): string`
  - `class VisionFallbackService { enrich(result: DoclingParseResult, input: { bytes: Uint8Array; context?: ParseContext; filename?: string }): Promise<VisionEnrichment[]> }`

行为：
- 检查 `VISION_ENABLED`、`VISION_FALLBACK_ENABLED`、`modelBinding(config, "vision").apiKey`；不满足则返回 `[]` 并记录跳过日志。
- 调用 `planVisionFallback()`；没有候选时不加载 PDF。
- 用 `PdfVisionRenderer.open(bytes, scope)` 加载一次；渲染每个候选，页面候选先做 `imageInkRatio` 空白检测，低于阈值跳过。
- 图片用 `resizePngForVision()` 限制最长边；页面候选复用同一张渲染图。
- 缓存键 = `sha256(图片字节)` + vision binding 身份（provider/baseUrl/model，不含 API Key）+ `VISION_FALLBACK_PROMPT_VERSION`；缓存命中不计调用次数。
- 单文档实际调用上限 `VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT`；使用 `visionPool(VISION_CONCURRENCY)` 限并发；调用前检查 `context.signal`/`context.guard`/`context.beforeRequest`；通过 `context.stage("vision", done, total)` 报告进度；通过 `onAttempt` 接入 `context.modelAttempt`。
- `LlmService.complete(prompt, undefined, [{ label, dataUrl }], context.signal, { onAttempt })`；模型输出 trim/截断到 `VISION_FALLBACK_MAX_OUTPUT_CHARS`；空输出不缓存、不产生 enrichment。
- 每个候选失败 fail-open；认证/权限错误停止后续候选；取消/guard 错误必须 rethrow。
- 日志只记录候选数、跳过原因、page/kind/model/elapsedMs/tokens、缓存/失败/上限汇总，不记录 base64、完整提示词或 API Key。

- [ ] **Step 1: 写失败测试**

用 fake `PdfVisionRenderer` 返回 sharp 生成的白/黑 PNG，用 fake `LlmService` 捕获调用参数；ConfigService 使用临时缓存目录和 `VISION_API_KEY: "test"`：
```ts
it("returns no candidates when fallback is disabled or vision has no API key", ...)
it("calls the vision model for a picture candidate and returns enrichment", ...)
it("skips a blank page candidate without calling the model", ...)
it("calls the model for a non-blank page candidate", ...)
it("reuses cached vision text and does not count a cache hit", ...)
it("stops actual calls at the per-document limit", ...)
it("fail-opens on model failure and stops after an auth failure", ...)
it("rethrows cancellation and guard failures", ...)
it("passes one data URL image and uses the vision role", ...)
```

- [ ] **Step 2: 运行测试确认 RED**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/vision-fallback-service.spec.ts --runInBand
```
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 prompt 和 service**

实现四种候选提示词和 `VisionFallbackService`；使用现有 `RequestScheduler`/`visionPool`、`sha256`、`readFile/writeFile/rename`、`sharp` 生成的图片。缓存目录创建和原子写入要处理并发；缓存文件解析失败视为 miss。

- [ ] **Step 4: 运行测试确认 GREEN**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/vision-fallback-service.spec.ts --runInBand
```
Expected: 全部 PASS。

---

## Task 7: 接入 `DoclingParser` 和模块

**Files:**
- Modify: `nestjs/src/modules/documents/parsers/docling.parser.ts`
- Modify: `nestjs/src/modules/documents/documents.module.ts`
- Test: `nestjs/test/docling-parser.spec.ts`

**Interfaces:**
- Consumes: Task 6 的 `VisionFallbackService.enrich()`、Task 5 的 `mapDoclingDocument(..., enrichments)`。
- Produces: `DoclingParser` 构造函数可选注入 `VisionFallbackService`；`DocumentsModule` 注册 `PdfVisionRenderer` 和 `VisionFallbackService`。

行为：
- `parseStructured()` 取得/缓存原始 `DoclingParseResult` 后、调用 `mapDoclingDocument()` 前调用 `visionFallback.enrich(result, { bytes, context, filename })`；缓存命中也要走视觉兜底（视觉结果有独立缓存）。
- 视觉兜底完成后再次 `context.guard()`，再调用页数 progress/context.progress；最终 `mapDoclingDocument(result.document, result.pages, enrichments)`。
- 不把 enrichment 写回 Docling 原始缓存。
- 保持 `DoclingParser` 两参数构造兼容（第三个参数 `@Optional()`）。

- [ ] **Step 1: 写失败测试**

在 `docling-parser.spec.ts` 增加：
```ts
it("passes Docling bytes and context to vision fallback and maps enrichment", ...)
it("still parses when no vision fallback service is injected", ...)
```
用 fake `DoclingClient` 返回含图片的 Docling JSON，fake `VisionFallbackService.enrich` 返回该图片 enrichment；断言 `enrich` 收到原始 bytes/context/filename，最终 figure 文本包含视觉文本。

- [ ] **Step 2: 运行测试确认 RED**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/docling-parser.spec.ts --runInBand
```
Expected: 新测试 FAIL，尚未注入/调用视觉服务。

- [ ] **Step 3: 修改 `DoclingParser` 和 `DocumentsModule`**

在 parser 构造函数增加 `@Optional() private readonly visionFallback?: VisionFallbackService`；在 `parseStructured()` 中调用并传递 enrichments。在 `DocumentsModule` 的 providers 增加 `PdfVisionRenderer`、`VisionFallbackService`。

- [ ] **Step 4: 运行测试确认 GREEN**

Run:
```powershell
node --experimental-vm-modules node_modules/jest/bin/jest.js test/docling-parser.spec.ts test/document-pipeline.spec.ts --runInBand
npm run build
```
Expected: 全部 PASS，构建通过。

---

## Task 8: 配置示例、文档与真实样本验收

**Files:**
- Modify: `nestjs/.env.example`
- Modify: `docs/pdf-hybrid.md`（增加视觉兜底配置和触发规则摘要）
- Test: 全量 Jest、构建、真实 PDF 样本验证

**Interfaces:**
- Consumes: Task 1-7 的全部实现。
- Produces: 可配置的视觉兜底运行说明；真实样本验收记录。

- [ ] **Step 1: 更新 `.env.example`**

加入：
```dotenv
VISION_FALLBACK_ENABLED=true
VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT=50
VISION_FALLBACK_MIN_PAGE_TEXT_CHARS=30
VISION_FALLBACK_MIN_PAGE_INK_RATIO=0.005
VISION_FALLBACK_MIN_PICTURE_TEXT_CHARS=4
VISION_FALLBACK_MIN_PICTURE_AREA_RATIO=0.02
VISION_FALLBACK_REPEATED_PICTURE_MIN_PAGES=2
VISION_FALLBACK_REPEATED_TEXT_MIN_PAGES=3
VISION_FALLBACK_REPEATED_TEXT_MAX_CHARS=100
VISION_FALLBACK_MAX_IMAGE_SIDE=1600
VISION_FALLBACK_MAX_OUTPUT_CHARS=4000
VISION_FALLBACK_CACHE_DIR=.data/vision-fallback
VISION_FALLBACK_PROMPT_VERSION=vision-fallback-v1
```

- [ ] **Step 2: 更新 `docs/pdf-hybrid.md`**

记录：不按 PDF 类型分支；质量门控规则；空白页/重复图片过滤；视觉失败 fail-open；调用上限和缓存；`VISION_ENABLED=false` 会关闭兜底。

- [ ] **Step 3: 运行全量验证**

Run:
```powershell
cd D:\vscode\.vscode\前端\AI-RAG\nestjs
npm run build
npm test
```
Expected: 构建通过；测试除已知沙箱失败 `test/agentic-evaluation-cli.spec.ts`（无法捕获子进程 stderr）外全部通过。

- [ ] **Step 4: 真实样本验收**

使用现有样本：
- `1_生命的律动.pdf`：原生文本 + 图片内部文本；预期 0 次实际视觉调用（空白尾页由空白检测跳过，公式图片有内部文本）。
- `2027公安考前聚焦3小时-配套讲义.pdf`：扫描 OCR 正常；预期重复水印/小图被过滤，0 次或极少视觉调用。
- 临时生成一份包含“纯文字页 + 纯图片页/无文字图片”的 PDF：预期纯文字页 0 次调用，图片页触发整页/图片视觉兜底，结果可检索并能引用到对应页/区域。

验收时检查 Worker 日志中的候选数、跳过原因、实际调用数、缓存命中、失败数；不要把测试临时 PDF 和日志提交到仓库。
