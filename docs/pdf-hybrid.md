# PDF 解析、索引与引用

PDF 解析已切换为本地 **Docling** 服务（`services/docling-parser`）。Docling 负责版面分析、阅读顺序、OCR、表格结构、公式/图片定位，并输出 `DoclingDocument` JSON；NestJS 负责 SourceUnit 映射、分块、检索、引用合并与前端 PDF.js 高亮。

## 运行 Docling 服务

依赖安装与启动说明见 [services/docling-parser/README.md](../services/docling-parser/README.md)。默认地址 `http://127.0.0.1:8092`：

```dotenv
DOCLING_URL=http://127.0.0.1:8092
DOCLING_TIMEOUT_MS=600000
DOCLING_OCR_MODE=auto           # 按页选择：原生文本页 default，扫描页 full_page；可显式设 default/full_page
DOCLING_OCR_LANG=ch
DOCLING_TABLE_STRUCTURE=true
DOCLING_FORMULA_ENRICHMENT=false
DOCLING_PICTURE_DESCRIPTION=false
DOCLING_CACHE_DIR=.data/docling-parsed
DOCLING_PAGE_BATCH_SIZE=4       # 大文档按页分批调用 Docling，限制 2G 服务器峰值内存
```

- `/health` 返回 `{ ready, manifest, parserVersion, doclingVersion }`
- `/v1/parse` 返回 `{ manifest, parserVersion, pages, document }`
- 解析结果按 PDF hash + 解析选项 + manifest 缓存；Docling 模型缓存使用 `HF_HOME`（离线部署需预先准备）。
- 默认 `auto`：按页检测 PDF 原生文本层，有原生文本的页面用 `default`（保留原生文字，避免整页 OCR 丢失数字/表格短文本），无原生文本的扫描页用 `full_page` 保证整页召回；可通过 `DOCLING_OCR_MODE` 显式覆盖。
- 原生 PDF 的表格会优先用 PDF.js 检测矢量边框重建行列；即使 Docling 把续表拆成普通段落，也能恢复完整行。相邻页的表格若前页底部、后页顶部且列宽/列数一致，会合并为同一 table SourceUnit，`locations` 和 `anchors` 同时覆盖两页，引用高亮两页。
- `DOCLING_PAGE_BATCH_SIZE` 只限制 Docling 单次调用的页数；NestJS 在所有批次结果返回后统一构建 SourceUnit，保留跨批次的标题层级、跨页续行、跨页表格合并和段落与列表/表格/图片的上下文组。视觉兜底的实际调用上限仍按整份文档累计。

## 解析进度

- NestJS 调用 `/v1/parse/stream` 读取 NDJSON：Docling 原生进度回调先逐页输出，最终返回完整解析结果；旧 `/v1/parse` 保持 JSON 返回。
- 上传列表与后台任务列表会显示等待 Docling 资源、加载模型、`Docling 解析中 · 已处理 X / Y 页`、整理结果和完成解析；已知总页数时同时显示已处理页数。等待资源和首次加载模型时保持不确定进度条，进入页面解析后显示确定进度条；总量未知时始终不确定。
- `auto` 模式下原生文字页与扫描页可能拆成多个解析区间；NestJS 按整份文档聚合页数，缓存命中区间直接计入已完成。单页超大扫描件在页面完成前仍停在 `0 / 1`。
- Docling 阶段结束后立即显示视觉兜底的 `识别图片与图表区域 completed / total`（从 `0 / N` 开始）；向量化批次一开始就切换到向量化阶段并持续更新向量块与索引写入计数，不再被 Docling 完成状态遮住。进度写入既有任务记录，刷新页面或 Worker 执行时仍可见；不修改数据库表结构、解析缓存键或解析结果。

## 视觉兜底

Docling 负责所有页面的标准解析；NestJS 在映射前按内容质量门控决定是否调用 vision 角色（默认硅基流动）补齐缺失内容。不按 PDF 类型、文件名或元数据分支。

- 有效正文文字很少且页面非空白 → 整页视觉转写；
- 图文混合页中图片没有可用 caption/内部文本、面积足够且不是跨页重复图片 → 只对图片区域调用；
- 图片没有 caption 但内部 OCR 是碎片化文本（多个短片段，或短文本含公式运算符/化学式特征）→ 即使总长度超过阈值也调用视觉模型，要求完整转写公式，保留箭头、条件、电荷和上下标；
- 空表格（即使有 caption）/空公式 → 对区域调用；
- 纯文字页、OCR 正常的扫描页、重复水印/页眉页脚不调用；
- 视觉结果作为 figure/table/formula/ocr SourceUnit 写回，保留页码和 bbox；跨页单元遇到整页兜底时整体删除；
- 视觉失败、超时、空输出、认证失败或达到调用上限时 fail-open；任务取消/删除/索引被取代仍抛出；
- 结果按图片 hash + 模型身份 + 提示词版本缓存；默认单文档最多 50 次实际调用；
- `VISION_ENABLED=false` 或 `VISION_FALLBACK_ENABLED=false` 会关闭兜底；没有任务快照 vision API Key 时跳过；
- 配置项见 `nestjs/.env.example` 中的 `VISION_FALLBACK_*`。

## 文档模型与分块

- Docling 正文块映射为 `SourceUnit`：段落、列表、标题、表格、公式、图；`location.sourceUnitId` 为稳定来源标识，`location.locations` 支持跨页段落/表格。
- Docling 标记为 `content_layer=furniture` 或 `page_header`/`page_footer` 的页眉页脚不进入 SourceUnit 索引。
- 跨页续行合并：前页末尾列表/段落无终止标点、后页顶部同一章节下的无编号 `text` 节点，会合并进前一个 SourceUnit，`locations`/`anchors` 同时覆盖两页；以列表编号开头、句末标点结尾或章节变化时不合并。
- `SourceUnitChunker`（`nestjs/src/modules/documents/chunkers/source-unit.chunker.ts`）每个 chunk 只属于一个 SourceUnit；段落内按 tokenizer 切分，表格超限按行组切分并重复表头，公式/图原子。
- 检索的词法索引使用 `embeddingText`（含章节标题/表格标题）而不是只使用表格单元格文本；因此“肺癌的国际分期”这类按标题提问也能命中没有正文标题的跨页 TNM 表格，旧索引无需重建即可生效。
- 表格文本输出为 Markdown；模型回答中的表格证据必须保留 Markdown 表格，不能改写成项目符号或省略行列。公式保留 LaTeX（启用 formula enrichment 时）；图片保留 bbox 与 caption。
- 同一 SourceUnit 的多个 chunk 在检索证据中合并为一个引用；`PdfReader.vue` 按锚点矩形高亮整段/整表。

## 索引与兼容

- 旧 `services/pdf-analysis`、旧 PDF 版面/OCR/视觉解析器、旧 `RecursiveChunker` 和 PDF 专用引用切分特判已删除。
- 旧索引需要重建索引后才能使用 SourceUnit 引用；旧 revision 的精确高亮不保证，但历史引用快照与页码仍保留。
- 页面/区域图片与前端 PDF.js 查看器继续保留；页面渲染不依赖 OCR 服务。
- 历史文档中的 `PDF_ANALYSIS_*` 配置不再使用；迁移到 `DOCLING_*`。

## 验证

```powershell
cd nestjs
npm run build
node --experimental-vm-modules node_modules/jest/bin/jest.js test/docling-parser.spec.ts test/source-unit-chunker.spec.ts test/source-unit-citation.spec.ts --runInBand
```

真实文档验证覆盖 `2027公安考前聚焦3小时-配套讲义.pdf`（扫描页，整页 OCR、第 8 页三条列表）和 `1_生命的律动.pdf`（35 页原生文字，花青素/叶枕问题）。新解析/分块/引用测试应保持全量 Jest 通过（仅保留既有沙箱环境失败用例 `agentic-evaluation-cli.spec.ts`）。
