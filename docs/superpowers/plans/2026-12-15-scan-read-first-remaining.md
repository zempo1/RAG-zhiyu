# 扫描读取优先剩余项 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按 `2026-12-14-scan-read-first-design.md` 补齐混合页读取优先、多栏阅读顺序、分层缓存、classify 清理与引用/表格契约。

**Architecture:** 沿用三层模型（OCR 行几何 → 句/段展示引用 → 滑窗 chunk）。混合页只对没有原生文字覆盖的扫描区域跑行级 OCR；原生文字仍是权威。版面模型 1600px 只做结构，OCR 结果按页图 hash + manifest 缓存。扫描页和 local_layout 路径不再用逐区域 classify 升级；原生图文快路径保留图形补充。

**Tech Stack:** NestJS 12 + Jest、pdf.js、PaddleOCR（Docker）。

**Spec:** `docs/superpowers/specs/2026-12-14-scan-read-first-design.md`

## Global Constraints

- **不要 git commit / git add**（用户明确要求），改动留在工作区。
- Jest：`node --experimental-vm-modules node_modules/jest/bin/jest.js <spec> --runInBand`，工作目录 `nestjs`。
- 不改数字版原生文字提取与锚点逻辑。
- 表格、公式不与相邻正文合并；滑窗不重叠。
- 两份真实文档：`2027公安考前聚焦3小时-配套讲义.pdf`（doc 54）、`1_生命的律动.pdf`（doc 55）。

## Review Focus

- 混合页原生文字不被 OCR 重复输出，扫描区域不漏读。
- 双栏扫描页不按 y 交错，按栏读完再读右栏。
- 页 OCR 缓存按 scope/manifest 隔离，旧模型缓存不复用。
- 表格/公式块不被并进正文窗口、不被重叠滑窗切开。
- 移除 classify 后，原生图文快路径不产生新的模型调用。

---

### Task 1: 混合页扫描区域读取优先

**Files:**
- Modify: `nestjs/src/modules/documents/parsers/pdf/layout/adaptive-layout.ts`
- Modify: `nestjs/src/modules/documents/parsers/pdf/layout/scan-read-first.ts`
- Test: `nestjs/test/hybrid-layout.spec.ts`

**Interfaces:**
- `locateScanReadFirst(..., native?: string, texts?: TextPosition[])`：过滤掉被原生文字覆盖的 OCR 行。
- `coveredByNativeText(box: RegionBox, texts: TextPosition[]): boolean`：行框与原生文字 x 覆盖 ≥50% 视为已覆盖。

- [x] **Step 1: 写失败测试**：scan-native 页面 pageOcr 同时返回原生行与扫描行；断言输出只含扫描行、且为 `ocr` 段落。
- [x] **Step 2: 跑测试确认失败**
- [x] **Step 3: 实现**：`scanRegion && !nativeCovers(...)` 也走读取优先；local_layout 有未覆盖 raster 时用页 OCR 行填充 `ocr` seeds 的 `precomputedLines`。
- [x] **Step 4: 跑测试确认通过**

### Task 2: 多栏扫描阅读顺序

**Files:**
- Modify: `nestjs/src/modules/documents/parsers/pdf/layout/scan-read-first.ts`
- Test: `nestjs/test/scan-read-first.spec.ts`

- [x] **Step 1: 写失败测试**：左右两栏交错 y 输入，断言段落按“左栏上→下，再右栏上→下”排序。
- [x] **Step 2: 跑测试确认失败**
- [x] **Step 3: 实现**：`buildScanRegions` 在同线合并后按 x 重叠聚类栏，标题/宽行作为分隔，栏内按 y 排序；原生 PDF 块也用同一 `orderByColumns` 按栏重排。
- [x] **Step 4: 跑测试确认通过**

### Task 3: 分层缓存与版面 1600px

**Files:**
- Modify: `nestjs/src/modules/documents/parsers/pdf/layout/adaptive-layout.ts`
- Modify: `nestjs/src/modules/documents/parsers/pdf/vision/pdf-visual.service.ts`（缓存版本）
- Test: `nestjs/test/hybrid-layout.spec.ts`

- [x] **Step 1: 写失败测试**：同一 scope 连续两次 `run("scan")`，第二次不再调用 `pageOcr`。
- [x] **Step 2: 跑测试确认失败**
- [x] **Step 3: 实现**：`pageOcr` 磁盘缓存（页图 hash/sourceHash + manifest + 版本），layout 渲染 1600px 并提升缓存版本。
- [x] **Step 4: 跑测试确认通过**

### Task 4: 移除被替代的 classify 路径

**Files:**
- Modify: `nestjs/src/modules/documents/parsers/pdf/layout/adaptive-layout.ts`
- Modify: `nestjs/src/modules/documents/parsers/pdf/vision/pdf-visual.service.ts`
- Modify: `nestjs/src/modules/documents/parsers/pdf/layout/pdf-layout.ts`
- Test: `nestjs/test/hybrid-layout.spec.ts`、`nestjs/test/pdf-hybrid-pipeline.spec.ts`

- [x] **Step 1: 更新/写失败测试**：扫描页/混合页文字走 `ocr`/vision，不再出现 `classify`；原生图文快路径仍不产生 locate 阶段模型调用。
- [x] **Step 2: 跑测试确认失败**
- [x] **Step 3: 实现**：删除 `classify` 分支与 `routingVersion`；raster 图形直接 vision，文字 seed 用 ocr/precomputedLines。
- [x] **Step 4: 跑测试确认通过**

### Task 5: 表格/公式分块契约与引用句子边界

**Files:**
- Modify: `nestjs/src/modules/documents/chunkers/recursive.chunker.ts`（如需）
- Test: `nestjs/test/semantic-chunking.spec.ts`、`nestjs/test/pdf-citation-granularity.spec.ts`

- [x] **Step 1: 写测试**：长表格/公式不与正文合并、不被重叠滑窗切开；引用切片保持整句多矩形。
- [x] **Step 2: 按测试结果修复或确认现有实现**：语义分块下表/公式在 ≤8192 token 内整块输出，超过嵌入上限才按行回退；引用保持多矩形句子锚点。
- [x] **Step 3: 跑测试确认通过**

### Task 6: 全量验证

- [x] 相关 Jest 套件（9 个套件 145 passed）
- [x] 全量 Jest：687 passed，1 个既有失败 `agentic-evaluation-cli.spec.ts`
- [x] `npm run build` 通过
- [ ] 两份真实文档重建/上传验证（若环境可用）
