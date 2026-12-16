# 扫描 PDF 读取优先 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 扫描页的文字读取改由 OCR 行检测负责，版面模型只做结构标注，段落成区域、句子成锚点。

**Architecture:** 后端新增 `/v1/page-ocr`：整页 det 在降采样图上跑、rec 在 2x 原图上跑。NestJS 在扫描页分支调用它拿行框，按版面模型过滤图/表/公式/装饰，把剩余行按阅读顺序合成段落区域；段落里的行再按句末标点合成句子块，锚点用多矩形覆盖整句。视觉模型只处理非文字区域。

**Tech Stack:** Python 3.11 + PaddleOCR（Docker）、NestJS 12 + Jest、pdf.js。

**Spec:** `docs/superpowers/specs/2026-12-14-scan-read-first-design.md`

## Global Constraints

- **不要 git commit / git add**（用户明确要求），改动留在工作区。
- Python 测试：`nestjs/.data/paddle-venv/Scripts/python.exe`（3.12），`PYTHONPATH=.test-deps;.`，工作目录 `services/pdf-analysis`，跳过两个 `tmp_path` 清单测试：`-k "not seal and not algorithm_version" -p no:cacheprovider`。
- Jest：`node --experimental-vm-modules node_modules/jest/bin/jest.js <spec> --runInBand`，工作目录 `nestjs`。
- 读取优先只用于没有可用原生文字的扫描页；有原生文字的页面路径不变。
- 表格/公式/图区域由视觉模型负责，落在其中的 OCR 行不单独输出；页眉页脚页码按装饰排除。
- 不做墨迹覆盖校验，不新增“可能有未读内容”状态。
- 段落是区域与分块单位；引用锚点句子级（多行多矩形）；单句超 token 预算时沿用现有回退。
- 缓存版本要提升：`ParsedPageCache` 的 parser 版本、layout 的 `VERSION`。

## Review Focus

- 行框落在版面 figure/table/formula/decoration 框内时被排除，不重复输出。
- 段落合并不能跨栏、不能把标题和正文并成一段。
- 句子锚点跨行时 rects 覆盖该句所有行，且 start/end 与段落文本偏移一致。
- 0 行检测时整页仍要走视觉（不能变成空页）。
- 原生文字页、`native_graphics` 页行为不变。
- 缓存命中后重复解析不重复 OCR。

---

### Task 1: OCR 服务新增整页读取操作

**Files:**
- Modify: `services/pdf-analysis/pdf_analysis/backend.py`
- Modify: `services/pdf-analysis/pdf_analysis/app.py`
- Test: `services/pdf-analysis/tests/test_backend.py`, `services/pdf-analysis/tests/test_service.py`

**Interfaces:**
- Produces: `POST /v1/page-ocr`，返回 `{blocks: [{text, bbox, score}], detectedBoxes: [[x0,y0,x1,y1]], manifest}`。
- `PaddleBackend.infer('page_ocr', image)`：det 在 ≤1600px 的降采样图上跑，多边形映射回原图坐标，rec 在原图 2x 像素上按 6 行一批跑。

- [ ] **Step 1: 写失败测试**（mock det/rec，断言 det 收到的是降采样图、rec 收到的是原图坐标裁剪、blocks 坐标归一化到原图）
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现 `_page_ocr` 与路由**
- [ ] **Step 4: 跑测试确认通过**
- [ ] **Step 5: 不提交**

### Task 2: NestJS 客户端封装

**Files:**
- Modify: `nestjs/src/modules/documents/parsers/pdf/vision/pdf-analysis.client.ts`
- Test: `nestjs/test/pdf-analysis.spec.ts`

**Interfaces:**
- Produces: `PdfAnalysisClient.pageOcr(bytes, signal) -> Promise<OcrResult>`，复用 `validateOcr`。

- [ ] **Step 1: 写失败测试**（mock fetch，断言 POST `/v1/page-ocr`、返回校验）
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现 `pageOcr`**
- [ ] **Step 4: 跑测试确认通过**

### Task 3: 扫描页读取优先构建器

**Files:**
- Create: `nestjs/src/modules/documents/parsers/pdf/layout/scan-read-first.ts`
- Test: `nestjs/test/scan-read-first.spec.ts`

**Interfaces:**
- Produces:
  - `buildScanRegions(lines: OcrBlock[], layout: LayoutRegion[], page: {width:number; height:number}) -> { paragraphs: ScanParagraph[]; vision: ScanVisionRegion[] }`
  - `ScanParagraph = { bbox: RegionBox; lines: OcrBlock[]; sentences: { text: string; rects: RegionBox[] }[] }`
  - `ScanVisionRegion = { bbox: RegionBox; kind: LayoutKind; reason: string }`
- 规则：排除落在 figure/table/formula/decoration 框内的行；同栏（水平重叠 ≥ 较窄行宽 50%）、垂直间距 ≤ 1.6 倍中位行高、非标题行才并入当前段；标题行单独成段。段落内行文本按 `\n` 连接，按 `。！？；` 切句，句子 rects 为覆盖该句的行框。

- [ ] **Step 1: 写失败测试**（段落合并、跨栏不合并、标题独立、图内行排除、装饰排除、跨行句子 rects）
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 跑测试确认通过**

### Task 4: 接入扫描页分支与句子锚点

**Files:**
- Modify: `nestjs/src/modules/documents/parsers/pdf/layout/adaptive-layout.ts`
- Modify: `nestjs/src/modules/documents/parsers/pdf/vision/pdf-visual.service.ts`
- Modify: `nestjs/src/modules/documents/parsers/pdf/layout/pdf-layout.ts`（`PdfRegion` 增加 `precomputedLines`）
- Modify: `nestjs/src/modules/documents/parsers/document.parser.ts`（锚点 rects 支持多矩形）
- Modify: `nestjs/src/modules/documents/parsers/pdf/vision/vision-output.ts`（`VisualBlock.sourceRects`）
- Test: `nestjs/test/pdf-hybrid-pipeline.spec.ts` 或新 spec

**Interfaces:**
- `locateAdaptiveRegions` 在 `!readable(native) && geometry.some(kind === 'scan')` 时走读取优先分支：`client.pageOcr(2x page)` + layout，产出段落区域（带 `precomputedLines`）与视觉区域。
- `PdfVisualService.region` 对 `precomputedLines` 直接生成句子块（`sourceRects`），不跑 OCR/vision，但仍写区域 PNG/JSON。
- `document.parser` 用 `sourceRects ?? [sourceBox]` 写锚点 rects。
- 提升 `ParsedPageCache` parser 版本与 layout `VERSION`；layout 输入分辨率 1600。

- [ ] **Step 1: 写失败测试**（扫描页走 pageOcr 不再逐区域 OCR；句子锚点多 rect；图/表走视觉）
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现并跑通相关套件**
- [ ] **Step 4: 跑全量相关测试**

### Task 5: 部署与真实文档验证

- [ ] **Step 1: 重建 OCR 镜像并重启容器**
- [ ] **Step 2: 重新编译 API**
- [ ] **Step 3: 重建文档 54 索引**
- [ ] **Step 4: 验证第 11 页那句进索引、可检索、引用高亮整句**
