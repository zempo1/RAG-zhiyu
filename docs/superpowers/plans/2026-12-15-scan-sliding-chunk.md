# 行级块 + 滑窗分块 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 检索分块不再由段落/区域边界决定，改为连续块滑窗；用两份真实 PDF 验证所有页面类型不回归。

**Architecture:** 分块器解除“同 `regionId` 才合并”的限制，连续块跨区域合并后走既有 `SemanticWindows` 384/64 滑窗与 1536 父窗；跨区域组清空 `regionImage`，引用改由页面图 + 句子锚点定位。扫描页的句块（含每行矩形）不变，段落只用于展示与区域图。

**Tech Stack:** NestJS 12 + Jest、pdf.js、PaddleOCR（Docker）。

**Spec:** `docs/superpowers/specs/2026-12-14-scan-read-first-design.md`

## Global Constraints

- **不要 git commit / git add**（用户明确要求），改动留在工作区。
- Jest：`node --experimental-vm-modules node_modules/jest/bin/jest.js <spec> --runInBand`，工作目录 `nestjs`。
- 表格、公式保持原子块，不参与跨区域合并。
- 段落只用于展示与区域图；chunk 是滑窗。
- 两份测试文档：
  - `D:\xwechat_files\wxid_5jpwqyt70mgw22_c751\msg\file\2026-12\2027公安考前聚焦3小时-配套讲义.pdf`（文档 54，38 页扫描）
  - `D:\xwechat_files\wxid_5jpwqyt70mgw22_c751\msg\file\2026-11\1_生命的律动.pdf`（35 页原生文字，约 4 万字，3 张图）

## Review Focus

- 跨区域合并后 chunk 文本不重复、不丢块，`location` 偏移与文本一致。
- 跨区域 chunk 的 `regionImage` 为空时引用仍能定位到页面锚点。
- 表格、公式、标题块不被并进普通正文窗口。
- 原生文字页（35 页文档）分块与引用不回归。
- 扫描页三条列表仍落在同一窗口，第 4/11 页句子可检索。

---

### Task 1: 分块器解除区域边界

**Files:**
- Modify: `nestjs/src/modules/documents/chunkers/recursive.chunker.ts`
- Test: `nestjs/test/semantic-chunking.spec.ts`（或新 spec）

**Interfaces:**
- `RecursiveChunker.splitTokenStructured(document, tokenizer, profile, textOffset)` 行为：连续同页、同标题、同 `contentType`、同 `contextText`、同 `table.id`、文本连续的块合并成组（不再要求同 `regionId`）；组内跨区域时清空 `location.regionImage`。

- [ ] **Step 1: 写失败测试**（同页两个不同 regionId 的连续 OCR 块合并进同一 chunk；表格块不与正文合并）
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 跑测试确认通过**

### Task 2: 跑受影响测试

- [ ] 相关 Jest 套件（chunking / pdf-index-stream / pdf-regions / hybrid-layout / pdf-hybrid-pipeline / visual-pipeline）
- [ ] 全量 Jest，记录既有失败

### Task 3: 部署并测试两份文档

- [ ] 重新编译 API/worker 并启动
- [ ] 重建文档 54 索引，验证三条列表、第 4 页、第 11 页
- [ ] 上传并索引 `1_生命的律动.pdf`，提问验证原生文字与图文混排路径

### Task 4: 记录结果

- [ ] 汇总测试输出与两份文档的验证结果
