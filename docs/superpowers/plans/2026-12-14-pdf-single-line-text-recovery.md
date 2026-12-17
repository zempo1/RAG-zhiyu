# PDF 单行文字区域丢失修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让扫描页里被判为非正文的单行文字裁剪重新进入 OCR 与索引，并在视觉模型返回空结果时用本地 OCR 文本兜底。

**Architecture:** 两处最小改动：OCR 服务的正文判定放宽到单行；NestJS 视觉服务在升级分支里对空结果回退一次本地 OCR。缓存版本号提升使旧结果失效。

**Tech Stack:** Python 3.11 + FastAPI/PaddleOCR（Docker）、NestJS 12 + Jest、pdf.js。

**Spec:** `docs/superpowers/specs/2026-12-14-pdf-single-line-text-recovery-design.md`

## Global Constraints

- Python 测试解释器：`nestjs/.data/paddle-venv/Scripts/python.exe`（3.12），`PYTHONPATH=.test-deps;.`，工作目录 `services/pdf-analysis`。
- 跳过两个依赖 `tmp_path` 的清单测试（沙箱无法创建嵌套临时目录，与本改动无关）：`-k "not seal and not algorithm_version"`。
- Jest 运行方式：`node --experimental-vm-modules node_modules/jest/bin/jest.js <spec> --runInBand`，工作目录 `nestjs`。
- 缓存版本常量只改 `routingVersion`，不改 `PIPELINE_VERSION`。
- 不修改视觉提示词。

## Review Focus

- 单行**图表**裁剪（如仅含坐标轴标题的图）不应被误判为正文：依赖长宽比与 `uncovered_ink` 两道拒绝，见 Task 1 的竖长块测试与现有 `test_detector_polygons_are_reused_and_unrecognized_lines_keep_expected_boxes`。
- 裁剪块内检测到 0 行文字时仍应升级视觉，不得因放宽下限而变成空正文。
- 视觉返回的块若全为空文本，`parseVisualBlocks` 会丢弃它们，因此等同于“没有补充内容”，允许回退；回退结果同样受 `ocrCoverage` 的平均 0.85 门槛约束。
- 回退 OCR 平均置信度低于 0.85 时应保持区域为空，不注入低质文本。
- 旧缓存：`recognition=vision` 的区域仍会命中旧的 `[]` 视觉缓存，这是预期（那些是图形区域）；`recognition=classify` 的区域必须因版本号变化而重跑。

---

### Task 1: OCR 正文判定接受单行文字裁剪

**Files:**
- Modify: `services/pdf-analysis/pdf_analysis/backend.py:58-61`
- Test: `services/pdf-analysis/tests/test_backend.py`

**Interfaces:**
- Consumes: `classify_text_region(rgb, boxes) -> str`，`PaddleBackend.infer(operation, image)`。
- Produces: `classify` 操作对单行文字裁剪返回 `textOnly=True` 且 `blocks` 非空。

- [ ] **Step 1: 写失败测试**

在 `tests/test_backend.py` 末尾追加两个测试，复用文件里已有的 `Pixels`/`SimpleNamespace` 写法：

```python
def test_single_line_text_crop_is_prose_and_recognized():
    class Pixels:
        def __getitem__(self, key):
            return self

        def copy(self):
            return self

    sample = Image.new('RGB', (600, 120), 'white')
    font = ImageFont.load_default(size=30)
    draw = ImageDraw.Draw(sample)
    origin = (24, 28)
    draw.text(origin, 'Single line', font=font, fill='black')
    x0, y0, x1, y1 = draw.textbbox(origin, 'Single line', font=font)
    polygon = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]

    backend = object.__new__(PaddleBackend)
    calls = []
    backend.np = SimpleNamespace(asarray=lambda _: Pixels())
    backend.detect = SimpleNamespace(predict=lambda image, batch_size: calls.append('detect') or [{'dt_polys': [polygon]}])
    backend.sort_boxes = lambda boxes: boxes
    backend.crop = lambda image, boxes: boxes
    backend.recognize = SimpleNamespace(
        predict=lambda crops, batch_size: calls.append('recognize') or [{'rec_text': 'Single line', 'rec_score': 0.98}]
    )
    buffer = io.BytesIO()
    sample.save(buffer, format='PNG')

    result = backend.infer('classify', buffer.getvalue())
    assert calls == ['detect', 'recognize']
    assert result['textOnly'] is True
    assert result['blocks'] == [{'text': 'Single line', 'bbox': result['detectedBoxes'][0], 'score': 0.98}]


def test_single_tall_box_is_not_prose():
    class Pixels:
        def __getitem__(self, key):
            return self

        def copy(self):
            return self

    sample = Image.new('RGB', (200, 400), 'white')
    draw = ImageDraw.Draw(sample)
    draw.rectangle((60, 40, 120, 360), fill='black')
    polygon = [[60, 40], [120, 40], [120, 360], [60, 360]]

    backend = object.__new__(PaddleBackend)
    calls = []
    backend.np = SimpleNamespace(asarray=lambda _: Pixels())
    backend.detect = SimpleNamespace(predict=lambda image, batch_size: calls.append('detect') or [{'dt_polys': [polygon]}])
    backend.sort_boxes = lambda boxes: boxes
    backend.crop = lambda image, boxes: boxes
    backend.recognize = SimpleNamespace(predict=lambda crops, batch_size: calls.append('recognize') or [])
    buffer = io.BytesIO()
    sample.save(buffer, format='PNG')

    result = backend.infer('classify', buffer.getvalue())
    assert calls == ['detect']
    assert result['textOnly'] is False
    assert result['classificationReason'] == 'non_line_text_box'
```

- [ ] **Step 2: 运行确认失败**

```
cd services/pdf-analysis
$env:PYTHONPATH=".test-deps;."
..\..\nestjs\.data\paddle-venv\Scripts\python.exe -m pytest tests/test_backend.py -q -k "single_line or single_tall"
```

Expected: `test_single_line_text_crop_is_prose_and_recognized` FAIL（`textOnly` 为 False、`calls == ['detect']`）；`test_single_tall_box_is_not_prose` PASS。

- [ ] **Step 3: 修改判定**

`backend.py` 中：

```python
    if not 1 <= len(boxes) <= 400:
        return 'text_box_count'
```

只改下限，其余检查（长宽比、墨迹密度、连续线条、覆盖率）保持不变。

- [ ] **Step 4: 运行确认通过**

```
cd services/pdf-analysis
$env:PYTHONPATH=".test-deps;."
..\..\nestjs\.data\paddle-venv\Scripts\python.exe -m pytest tests/test_backend.py -q -k "not seal and not algorithm_version"
```

Expected: `9 passed, 2 deselected`。

- [ ] **Step 5: 提交**

```
git add services/pdf-analysis/pdf_analysis/backend.py services/pdf-analysis/tests/test_backend.py
git commit -m "fix(pdf-analysis): treat single-line text crops as prose"
```

---

### Task 2: 视觉空结果回退本地 OCR，并让旧缓存失效

**Files:**
- Modify: `nestjs/src/modules/documents/parsers/pdf/vision/pdf-visual.service.ts:62`
- Modify: `nestjs/src/modules/documents/parsers/pdf/vision/pdf-visual.service.ts:996-1002`
- Test: `nestjs/test/pdf-hybrid-pipeline.spec.ts`

**Interfaces:**
- Consumes: `ocrCoverage(result, region) -> { blocks: VisualBlock[]; missing: RegionBox[] }`（已在该文件导入）；`this.ocr(bytes, directory, manifest, scope, classify)`。
- Produces: 升级分支在视觉空结果时返回 `type: "ocr"` 的块，`route` 记为 `ocr_after_empty_vision`。

- [ ] **Step 1: 写失败测试**

在 `pdf-hybrid-pipeline.spec.ts` 的 `describe("hybrid PDF recognition", ...)` 内追加：

```ts
  it("falls back to local OCR text when vision returns nothing for a rejected text crop", async () => {
    const calls: boolean[] = [];
    const f = setup(
      async (_bytes?: Buffer, _signal?: AbortSignal, classify?: boolean) => {
        calls.push(!!classify);
        return classify
          ? { manifest: "ocr-v1", textOnly: false, classificationReason: "text_box_count", blocks: [] }
          : { manifest: "ocr-v1", blocks: [{ text: "检查妇女的身体，应当由女性工作人员或者医师进行。", bbox: [0, 0, 1, 1], score: 0.99 }] };
      },
      async () => JSON.stringify({ blocks: [] }),
    );
    const blocks = await f.run({ ...region, recognition: "classify" });
    expect(calls).toEqual([true, false]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: "ocr", text: "检查妇女的身体，应当由女性工作人员或者医师进行。" });
  });

  it("does not re-run OCR when vision returns blocks", async () => {
    const calls: boolean[] = [];
    const f = setup(
      async (_bytes?: Buffer, _signal?: AbortSignal, classify?: boolean) => {
        calls.push(!!classify);
        return { manifest: "ocr-v1", textOnly: false, blocks: [] };
      },
      async () => JSON.stringify({ blocks: [{ type: "figure", text: "diagram" }] }),
    );
    await f.run({ ...region, recognition: "classify" });
    expect(calls).toEqual([true]);
  });
```

- [ ] **Step 2: 运行确认失败**

```
cd nestjs
node --experimental-vm-modules node_modules/jest/bin/jest.js test/pdf-hybrid-pipeline.spec.ts --runInBand -t "falls back to local OCR"
```

Expected: FAIL（`calls` 为 `[true]`，块数为 0）。

- [ ] **Step 3: 实现回退并提升缓存版本**

`routingVersion`：

```ts
const routingVersion = "ocr-single-line-v3";
```

升级分支：

```ts
          parsed = await vision(bytes, region);
          if (!parsed.length) {
            // 视觉提示词要求"只补充原生文字未覆盖的内容"，纯文字裁剪可能返回空。
            // 保留本地 OCR 文本，避免整个区域从索引中消失。
            const fallback = ocrCoverage(
              await this.ocr(bytes, recognitionPath, manifest, scope, false),
              region,
            );
            if (fallback.blocks.length) {
              parsed = fallback.blocks;
              route = "ocr_after_empty_vision";
              reason = "vision_returned_empty";
              this.logger.log(
                JSON.stringify({ event: "pdf-region-vision-empty", ...trace, blocks: fallback.blocks.length }),
              );
            }
          }
```

- [ ] **Step 4: 运行确认通过**

```
cd nestjs
node --experimental-vm-modules node_modules/jest/bin/jest.js test/pdf-hybrid-pipeline.spec.ts --runInBand
```

Expected: `26 passed`（原 24 + 新增 2）。

- [ ] **Step 5: 提交**

```
git add nestjs/src/modules/documents/parsers/pdf/vision/pdf-visual.service.ts nestjs/test/pdf-hybrid-pipeline.spec.ts
git commit -m "fix(pdf): fall back to local OCR when vision returns no blocks"
```

---

### Task 3: 跑完受影响测试套件

**Files:** 无改动。

- [ ] **Step 1: Python 全量**

```
cd services/pdf-analysis
$env:PYTHONPATH=".test-deps;."
..\..\nestjs\.data\paddle-venv\Scripts\python.exe -m pytest tests/test_backend.py -q -k "not seal and not algorithm_version"
```

Expected: `9 passed, 2 deselected`。

- [ ] **Step 2: 相关 Jest 套件**

```
cd nestjs
node --experimental-vm-modules node_modules/jest/bin/jest.js test/pdf-hybrid-pipeline.spec.ts test/visual-pipeline.spec.ts test/pdf-regions.spec.ts test/vision-output.spec.ts test/pdf-analysis.spec.ts test/hybrid-layout.spec.ts --runInBand
```

Expected: 全部通过，无新增失败。

- [ ] **Step 3: 记录结果**

把通过数量与任何既有失败写进最终报告；不改测试来"修好"失败。

---

### Task 4: 部署、重建文档索引并验证召回

**Files:** 无源码改动。

**Interfaces:**
- Consumes: `POST /api/documents/54/reindex`（JWT：`{ userId: 1, sub: "..." }`，HS256，密钥取 `nestjs/.env` 的 `JWT_SECRET`）。
- Produces: 文档 54 的新解析结果与索引。

- [ ] **Step 1: 重建并重启 OCR 服务**

```
docker compose --profile pdf-analysis build pdf-analysis
docker compose --profile pdf-analysis up -d pdf-analysis
```

Expected: 容器健康，`GET http://127.0.0.1:8091/health` 返回 `ready: true`。

- [ ] **Step 2: 重新编译 API**

```
cd nestjs
npm run build
```

Expected: `tsc` 无错误。若 API 以 `node --watch dist/main.js` 运行，会自行重启；否则由用户重启。

- [ ] **Step 3: 触发重建索引**

用 `nestjs/node_modules/jsonwebtoken` 或 `@nestjs/jwt` 签发 token，然后：

```
curl -X POST http://127.0.0.1:8080/api/documents/54/reindex -H "Authorization: Bearer <token>"
```

Expected: 202/200 且返回任务信息。

- [ ] **Step 4: 等待完成并检查解析结果**

轮询任务状态直到 completed，然后在 `.data/pages/1/54/<新版本>/` 的页 4 区域 JSON 中查找：

```
grep -r "检查妇女的身体" nestjs/.data/pages/1/54/
```

Expected: 命中，且该区域 `blocks` 非空。

- [ ] **Step 5: 验证检索**

用检索接口（或聊天接口）以「检查妇女的身体应该由谁进行」查询，确认返回的片段包含该行；若检索仍不召回，记录实际分数与排名，另开问题。
