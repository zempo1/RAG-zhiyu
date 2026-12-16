# Docling + 硅基流动视觉兜底设计

## 背景与意图

当前 PDF 解析由 Docling 标准管线完成：OCR、版面、阅读顺序、表格结构和图片区域都由 Docling 输出。NestJS 将 Docling 结果映射为 SourceUnit 后分块、向量化并支持引用。

Docling 能识别图片区域，并会输出图片内部的 OCR 文本、caption 和 bbox；但以下内容仍可能无法进入索引：

- 图片区域没有 caption，也没有可用的 OCR 文本；
- 整页是扫描图片，OCR 结果为空或极少；
- 页面以图片为主，但 Docling 只识别出少量水印、页眉页脚；
- 图片中的公式、图表、表格无法通过 OCR 得到可靠文本。

用户要求：**不按 PDF 类型写死**。同一套规则要覆盖数字文本 PDF、扫描文字 PDF、图文混合 PDF、纯图片 PDF，以及公式/表格密集的 PDF。只有 Docling 结果质量不足的页面或区域才调用视觉模型，纯文字页和 OCR 正常的页面不产生视觉调用。

已确认的决策：

- 采用方案 B：Docling 标准管线 + 内容驱动的硅基流动视觉兜底；
- 允许把需要兜底的图片/页面发送到硅基流动；
- 不仅“完全无文字”触发，文字很少、OCR 明显不足时也触发；
- 单文档视觉调用有上限，默认 50 次，可配置；
- 视觉调用失败时保留 Docling 结果继续索引，不因视觉失败导致文档失败。

## 目标

- 对所有类型的 PDF，尽可能保留 Docling 已解析出的文本、表格、公式、阅读顺序和引用几何信息；
- 只对质量门控判定为不足的图片区域或页面调用硅基流动视觉模型；
- 把视觉结果写回解析结果，形成可检索、可引用、带页码和 bbox 的 SourceUnit；
- 视觉兜底可配置、可缓存、可观测、可取消，并有调用次数和并发限制；
- 不在 Docling Python 服务中保存硅基流动 API Key，也不重复实现模型设置逻辑。

## 非目标

- 不保证所有 PDF 100% 识别正确；手写体、低分辨率扫描、复杂跨页表格仍可能失败；
- 不把 Docling 本地 VLM 或全页 VLM 作为主解析器；
- 不在本次实现中做问答时的视觉检索或聊天图片输入；
- 不重新启用旧的 PaddleOCR/PP-DocLayout-M 管线；
- 不要求第一版对所有“文字不少但质量差”的 OCR 做置信度判断；Docling 导出结果中没有 OCR 置信度字段。

## 反目标

- 不能根据“扫描件/图文混合/纯文字”之类文档分类写分支；
- 不能对所有页面或所有图片无条件调用视觉模型；
- 不能把视觉失败变成解析失败；
- 不能把视觉结果变成无法定位到页码/区域的孤立文本；
- 不能把 API Key 放进 Docling 容器或前端；
- 不能让重新建立索引时重复为同一张图片付费。

## 方案对比

| 方案 | 做法 | 优点 | 代价/风险 | 结论 |
|---|---|---|---|---|
| A. 仅 Docling 标准管线 | 只使用 OCR、表格、图片内部文字 | 快、本地、引用几何稳定 | 无文字图片、OCR 失败页、图片公式无法理解 | 不满足“所有类型” |
| **B. Docling 标准 + 硅基流动视觉兜底** | Docling 处理全部页面；NestJS 按内容质量门控调用视觉模型 | 覆盖纯文字/扫描/混合/纯图；无需 GPU；复用现有模型设置；可缓存限流 | 图片出网、按次计费、需要质量门控 | **采用** |
| C. Docling 标准 + Docling 本地 VLM | 用 Docling 的图片描述或 VLM pipeline | 可离线、数据不出内网 | 当前是 CPU 部署，35 页标准解析已约 3 分钟；本地 VLM 更慢且可能需要 GPU/大模型；与 NestJS 模型设置脱节 | 作为后续离线可选方案 |
| D. 全页 VLM/专用解析器为主 | 整份 PDF 交给 Docling VLM、MinerU、Marker、PaddleOCR-VL 等 | 复杂扫描页可能端到端更强 | 慢、贵、可能幻觉、引用 bbox/表格结构不如标准管线稳定、引入新服务 | 不作为第一版；失败样本足够多时再评估为第二解析器 |
| E. 问答时视觉 | 解析不调用，回答时把页面发给视觉模型 | 只对真正被问到的图片付费 | 纯图片 PDF 没有文字可检索，可能找不到该看哪一页；问答延迟高 | 后续可做增强，不作为主方案 |

### 为什么选 B，而不是 Docling 本地视觉模型

- 当前 Docling 服务是 CPU 部署，标准管线已较慢；本地 VLM 会显著增加解析时间和资源占用。
- 项目已有 `LlmService` 的 vision 能力、`VISION_MODEL`/`VISION_API_KEY` 配置和模型设置体系，硅基流动视觉模型可以直接复用。
- Docling 标准管线的 bbox、阅读顺序、表格结构比全页 VLM 更稳定；视觉模型只用于补缺，不让整份文档依赖模型输出。
- 以后可以替换视觉模型或增加离线 provider，而不改变质量门控和索引结构。

## 总体流程

```text
原始 PDF bytes
  │
  ▼
Docling 标准管线（OCR + 版面 + 表格 + 图片 bbox）
  │  原始 Docling JSON（缓存命中时直接读取）
  ▼
内容质量门控（逐页、逐图片、空表格、空公式）
  │
  ├─ 页面文本充足、无缺字图片 ──► 不调用视觉模型
  │
  ├─ 低文字图片页 ──► 整页渲染 ──► 硅基流动视觉模型 ──► 整页 ocr SourceUnit
  │
  ├─ 图文混合页中无文字图片 ──► 图片区域渲染 ──► 硅基流动视觉模型 ──► 图片 figure SourceUnit
  │
  └─ 空表格/空公式 ──► 区域渲染 ──► 视觉模型 ──► table/formula SourceUnit
  │
  ▼
映射为 ParsedDocument（统一偏移、bbox、anchors、SourceUnit）
  │
  ▼
SourceUnitChunker → 向量化 → 发布索引 → 引用高亮
```

视觉兜底在 NestJS 的 `DoclingParser` 获取原始 Docling 结果之后、`mapDoclingDocument()` 映射之前执行。Docling 原始缓存只保存原始 JSON，不把视觉结果写回 Docling 缓存；视觉结果使用独立缓存，便于模型切换和重建。

## 内容质量门控

### 判定信号

对每一页从 Docling 原始文档计算：

- **有效正文文字量**：统计所有非 `furniture` 的文字节点（段落、标题、列表、caption、公式文字），加上表格单元格文本，以及图片内部去重后的 caption/children 文本；`page_header`/`page_footer` 不计入；
- **重复模板文字过滤**：跨页重复出现且很短的文字（例如水印、页眉）不计入有效正文。默认同一文本出现在至少 3 页且长度不超过 100 字符视为模板文字，可配置；
- **空白页检测**：对有效正文文字不足的页面渲染页面图，计算非背景像素占比；低于 `VISION_FALLBACK_MIN_PAGE_INK_RATIO` 的页面视为空白页，不调用视觉模型；
- **重复图片过滤**：同一归一化 bbox 在至少 `VISION_FALLBACK_REPEATED_PICTURE_MIN_PAGES` 页重复出现时，视为水印/页眉/装饰图，不参与图片兜底；
- **图片面积占比**：单个图片 bbox 面积 / 页面面积，用于过滤小图标/装饰图；
- **图片可用文本**：caption + 图片内部 `children` 文本，按当前映射规则去重后剩余的文本长度；
- **碎片化图片/公式图片**：没有 caption，内部文本由多个短片段组成，或短文本包含公式运算符/化学式特征（如 `+`、`=`、`→`、`^`、`_`、字母数字组合）时，即使总长度超过阈值也视为需要视觉转写；
- **空表格**：Docling 表格节点没有 cells（caption 不算表格内容；有 caption 但没有单元格仍视为空表格）；
- **空公式**：Docling 公式节点没有文本或 LaTeX。

“可用文本”使用与 `mapDoclingDocument()` 相同的去重规则，避免把图片内部的重复水印当成可用内容。

### 触发规则（按顺序）

1. **整页兜底**：页面有效正文文字量低于 `VISION_FALLBACK_MIN_PAGE_TEXT_CHARS`，且渲染后的非背景像素占比不低于 `VISION_FALLBACK_MIN_PAGE_INK_RATIO`（排除空白页），则把整页作为视觉候选；该页不再产生图片/表格/公式候选，避免重复调用。扫描页即使 Docling 没有把扫描背景识别成 PictureItem，也会因为低文字且非空白而进入整页兜底。
2. **图片兜底**：未触发整页兜底的页面中，图片可用文本长度低于 `VISION_FALLBACK_MIN_PICTURE_TEXT_CHARS`，或图片没有 caption 且内部文本呈碎片化/公式特征；同时图片面积占比不低于 `VISION_FALLBACK_MIN_PICTURE_AREA_RATIO`，且该图片 bbox 不是跨页重复几何，则对该图片 bbox 调用视觉模型。
3. **空表格兜底**：未触发整页兜底的页面中，空表格节点区域调用视觉模型，要求转写为 Markdown 表格。
4. **空公式兜底**：未触发整页兜底的页面中，空公式节点区域调用视觉模型，要求转写为 LaTeX。
5. 没有候选的页面不产生视觉调用。

这套规则不读取文件名、扩展名、PDF 元数据或文档分类；同一套逻辑处理纯文字、扫描、混合和纯图片 PDF。

### 默认阈值

| 配置 | 默认值 | 说明 |
|---|---|---|
| `VISION_FALLBACK_ENABLED` | `true` | 总开关；没有可用视觉模型配置时自动跳过并记录日志 |
| `VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT` | `50` | 单文档最多实际调用次数；缓存命中不计数 |
| `VISION_FALLBACK_MIN_PAGE_TEXT_CHARS` | `30` | 低于该正文长度才考虑整页兜底 |
| `VISION_FALLBACK_MIN_PAGE_INK_RATIO` | `0.005` | 低文字页面的非背景像素占比低于该值视为空白页 |
| `VISION_FALLBACK_MIN_PICTURE_TEXT_CHARS` | `4` | 图片可用文本低于该长度视为缺少内容 |
| `VISION_FALLBACK_MIN_PICTURE_AREA_RATIO` | `0.02` | 跳过过小图标/装饰图；公式图片通常约 2% 面积 |
| `VISION_FALLBACK_REPEATED_PICTURE_MIN_PAGES` | `2` | 同一归一化 bbox 出现页数达到该值视为重复图片 |
| `VISION_FALLBACK_REPEATED_TEXT_MIN_PAGES` | `3` | 模板文字最少出现页数 |
| `VISION_FALLBACK_REPEATED_TEXT_MAX_CHARS` | `100` | 模板文字最大长度 |
| `VISION_FALLBACK_MAX_IMAGE_SIDE` | `1600` | 发送视觉模型前图片最长边，控制 token 和带宽 |
| `VISION_FALLBACK_MAX_OUTPUT_CHARS` | `4000` | 单个视觉结果最大保留字符数 |
| `VISION_FALLBACK_CACHE_DIR` | `.data/vision-fallback` | 视觉结果缓存目录 |
| `VISION_FALLBACK_PROMPT_VERSION` | `vision-fallback-v1` | 提示词版本，变化后缓存失效 |

复用现有配置：`VISION_CONCURRENCY`、`VISION_TIMEOUT_MS`、`VISION_OUTPUT_TOKENS`、vision 角色的模型与 API Key。新的布尔配置必须正确解析 `.env` 中的字符串 `"true"`/`"false"`，不能只做 `=== true` 判断。现有 `VISION_ENABLED=false` 也必须抑制视觉兜底；是否可用按当前任务快照解析出的 vision binding 判断（`modelBinding(config, "vision").apiKey` 存在），而不是只看环境变量 `VISION_API_KEY`。

## 视觉兜底执行

### 渲染

- 使用原始 PDF bytes 和 `pdfjs-dist` 加载一次文档，按需获取页面；
- 复用现有 `pdf-render-cache.ts` 的 `renderPdfRegion()` / `withPdfPageRaster()` 和 `localRendering` 渲染限制；
- 整页使用 `bbox = [0, 0, 1, 1]`，图片/表格/公式使用 Docling `prov` 的归一化 bbox；
- 渲染后如需控制成本，使用 `sharp` 等比缩放到最长边不超过 `VISION_FALLBACK_MAX_IMAGE_SIDE`；
- 渲染失败只跳过该候选并记录日志，不影响其他页面和 Docling 结果；
- 文档处理结束或取消时销毁 PDF.js 文档对象。

### 模型调用

- 通过现有 `LlmService.complete()` 调用，传入一张图片（data URL），因为传入了图片，`LlmService` 会自动使用 vision 角色和任务快照中的模型设置；
- 不新增独立的模型设置项，不读取或打印 API Key；
- 使用 `visionPool(VISION_CONCURRENCY)`（或等价 RequestScheduler）限制并发；
- 每次调用前检查 `context.signal` 和 `context.guard`，调用前触发 `context.beforeRequest`；
- 通过 `onAttempt` 回调接入 `context.modelAttempt`，使现有的模型调用次数、耗时和 token 统计包含视觉兜底；
- 视觉阶段通过 `context.stage?.("vision", done, total)` 报告，前端沿用现有“识别图片与图表区域”阶段文案。

### 提示词

第一版使用纯文本/Markdown 输出，不强制 JSON，避免小模型 JSON 解析失败。提示词按候选类型区分：

- **整页**：只根据页面图片按阅读顺序转写全部文字；表格用 Markdown；公式用 LaTeX；示意图描述标题、节点、箭头方向、关键数据；看不清写 `[看不清]`；不要补充图片中没有的内容；
- **图片区域**：转写图片中所有可辨认文字；如果是示意图/图表，描述节点、连线、方向和关键数据；如果是公式，输出 LaTeX；
- **表格**：将图片中的表格转写为 Markdown，保留表头；无法辨认的单元格写 `[看不清]`；
- **公式**：将图片中的公式转写为 LaTeX，只输出公式和必要说明。

模型输出会去除首尾空白，超过 `VISION_FALLBACK_MAX_OUTPUT_CHARS` 时截断；空结果不写入索引。提示词要明确禁止猜测和补写。

### 缓存

- 缓存键：`sha256(渲染后的图片字节)` + vision 模型身份 + `VISION_FALLBACK_PROMPT_VERSION`；
- 缓存内容：视觉文本、模型身份、提示词版本、创建时间；
- 缓存命中时直接复用，不调用模型，也不计入单文档调用上限；
- 缓存目录使用 `VISION_FALLBACK_CACHE_DIR`；缓存文件写入采用临时文件 + 原子重命名；
- 不把视觉结果写回 Docling 原始 JSON 缓存。

### 限制与失败处理

- 实际模型调用次数达到 `VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT` 后，剩余候选记录为 `limit` 跳过；
- 单次调用超时、网络错误、模型返回空内容或解析失败：记录日志，跳过该候选，继续处理其他候选；
- 认证/权限错误（例如 401/403、未配置视觉模型）或明确的不可重试错误：记录一次日志后停止该文档后续视觉调用，避免重复失败；
- 任务取消、文档删除、索引版本被取代：按现有 `ParseContext` 的取消/guard 机制抛出，不吞掉取消；
- 视觉调用不阻塞 Docling 已完成的解析结果；所有视觉失败都 fail-open。

## 结果写回与引用

`VisionFallbackService` 返回一组 `VisionEnrichment`：

```text
{
  page,
  bbox,               // 归一化坐标，左上角原点
  kind: "page" | "picture" | "table" | "formula",
  targetRef?,         // Docling 节点 self_ref；整页为空
  text,
}
```

`mapDoclingDocument()` 接受可选 enrichment 列表，在构建最终 `ParsedDocument` 前合并：

- **图片级**：把视觉文本合并到对应图片 figure 的文本中。若原图片有 caption，保留 caption 并追加视觉结果；若原图片只有 1~3 个字符的内部 OCR 文本且没有 caption，用视觉文本**替换**这段短文本，避免保留噪声或重复；若原文本为空/仅 `[图片]`，使用视觉文本。保留原图片的 `sourceUnitId`、页码和 bbox，引用仍高亮图片区域；
- **整页级**：为该页生成一个 `sourceUnitType: "paragraph"`、`contentType: "ocr"`、`sourceUnitId: "vision:page:<page>"` 的 SourceUnit，bbox 为整页；删除该页原有非标题单元（含表格、公式、图片、正文碎片），避免水印和 OCR 碎片重复进入检索。标题单元保留在 blocks 中但不参与分块（现有 chunker 跳过 heading），以保证后续页面 headingPath 连续；
- **跨页单元**：如果某个多页段落/表格/列表包含兜底页，删除整个 SourceUnit，因为无法可靠地按页拆分单元文本，保留它会造成“其他页引用里包含兜底页文字”的错误归属；标题单元仍保留用于 headingPath；
- **空表格/空公式**：使用视觉文本替换该节点原本为空的内容，保留原表格/公式 SourceUnit 类型和 bbox；空表格即使有 caption 也触发，caption 保留并和视觉表格 Markdown 合并；视觉公式的 `status` 标记为 `uncertain`，不能标成 `verified`；
- 所有 enrichment 都在最终偏移计算前合并，统一重算 `ParsedDocument.text`、block `start/end` 和 `anchors`；
- 视觉文本不会改变页码和区域 bbox；前端仍用现有页面渲染和区域高亮显示引用。

## 配置与可观测性

- 新增配置按上表加入 `configuration.ts` 校验，布尔配置支持布尔值和字符串 `"true"`/`"false"`；
- 记录结构化日志：候选数量、跳过原因（无文字/整页覆盖/小图/缓存/上限/无凭据/失败）、每次实际调用（page、kind、model、elapsedMs、tokens）、最终汇总（calls、cacheHits、failures、skipped、pages、regions、elapsedMs）；
- 不记录图片 base64、提示词全文、API Key 或敏感文档文本；
- 视觉调用次数、耗时和 token 进入现有模型调用诊断；第一版不新增前端任务字段，视觉阶段沿用现有 `vision` 阶段文案。

## 测试与验收

### 单元测试

- 质量门控纯函数：
  - 纯文字页/有效文本充足的页面：无候选；
  - 图文混合页、图片有 caption/内部文本：无候选；
  - 图片无文本/文本过短：只产生图片候选；
  - 页面文字很少且非空白：产生整页候选，并抑制该页图片候选；空白页不产生候选；
  - 扫描背景不是 PictureItem 的低文字页面：仍产生整页候选；
  - 跨页重复 bbox 的水印/页脚图片不产生图片候选；
  - 大表格/公式文字计入有效正文，避免误触发整页兜底；
  - 重复水印/页眉页脚不把低文字页面误判为有正文；
  - 空表格（即使有 caption）/空公式产生对应候选；
  - 阈值、开关和调用上限生效。
- 映射：
  - 图片级 enrichment 合并到 figure 文本，保留 bbox/SourceUnit；短内部文本被视觉文本替换，caption 保留并追加；
  - 整页 enrichment 生成 page ocr SourceUnit，移除非标题单元，保留标题的 headingPath 作用；
  - 包含兜底页的跨页单元整体删除，避免跨页引用归属错误；
  - 视觉公式标记为 uncertain；
  - 合并后所有 block 偏移和 anchors 仍能切回原文；
  - 视觉文本为空时不生成空块。
- 视觉执行：
  - 渲染和 `LlmService` 调用参数正确，图片走 vision 角色；
  - 缓存命中不调用模型、不计调用上限；
  - 并发限制、单文档上限、超时、空输出、认证失败、取消都能按设计处理；
  - 视觉失败时 Docling 结果仍能完成索引。

### 真实样本验证

至少覆盖：

- 原生文本 PDF：`1_生命的律动.pdf`（含公式图片/图表，图片内部有 OCR 文本）；
- 扫描 OCR PDF：`2027公安考前聚焦3小时-配套讲义.pdf`（含扫描文字、表格、图片）；
- 额外的纯图片页/图文混合页样本，用于验证视觉兜底实际触发；
- 一份纯文字 PDF，验证 0 次视觉调用。

验收标准：

- 纯文字页/OCR 正常页不调用视觉模型；
- 无文字图片和低文字图片页能触发视觉兜底，结果可检索并可引用到对应页/区域；
- 单文档调用次数不超过配置上限，缓存命中不重复调用；
- 视觉模型失败/未配置时文档仍能完成索引，日志能说明跳过原因；
- `VISION_ENABLED=false` 或任务快照没有 vision API Key 时，不调用视觉模型；
- `npm run build` 和全量测试通过（已知沙箱子进程 stderr 测试除外）。

## 风险与后续

- **模型幻觉**：提示词限制“只转写可见内容”，引用保留页面/区域，用户可核对原图；
- **成本与延迟**：通过质量门控、缓存、并发、单文档上限控制；后续可在任务 UI 展示视觉调用次数；
- **OCR 乱码检测**：第一版主要依赖有效文字量、空白页检测和重复模板过滤；对“文字很多但乱码”的页面需要后续样本评估后再加启发式；
- **复杂表格/公式**：第一版只处理空表格/空公式；识别质量差但非空的表格/公式需要后续置信度或样本评估。默认关闭 `DOCLING_FORMULA_ENRICHMENT` 时，Docling 很少输出 formula 节点，公式图片主要通过 picture 分支处理；
- **PDF 旋转/裁剪**：Docling bbox 与 PDF.js viewport 的坐标转换需要真实旋转页验证；
- **离线部署**：如果后续要求数据不出内网，可增加本地 VLM provider，复用同一质量门控和写回协议；
- **专用解析器**：如果大量困难样本在视觉兜底后仍失败，再评估 MinerU/Marker/PaddleOCR-VL 作为第二解析器，而不是一开始替换 Docling。
