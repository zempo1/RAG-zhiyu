# Docling 解析页级进度设计

状态：已选定方案二，待实施。

## 背景与意图

上传 PDF 后，前端长时间只显示“整份 PDF 解析中（Docling）”的不确定进度条。根因是 Docling 服务同步解析完整文档后才返回 JSON，NestJS 客户端只解析最终响应，`DoclingParser` 也只在全部区间完成后上报页数。用户希望看到真实的解析进度，而不是更换解析引擎。

## 目标

- 利用 Docling 2.159.0 原生 `progress_callback`，显示 Docling 已处理页数与总页数。
- 进度覆盖等待解析资源、模型初始化、页面解析、结果整理、视觉兜底、向量化与写入索引。
- 进度持久化到现有任务记录；刷新页面或后台 Worker 执行时仍可恢复。
- 保持解析结果、缓存键、分块、检索、引用和数据库表结构不变。

## 非目标

- 不显示单页内部 OCR、版面或表格模型的百分比；Docling 原生事件不提供该粒度。
- 不实现 Python 推理中途取消。现有超时和取消仍只中止调用方的等待。
- 不新增前端 SSE 连接，不修改旧 `/v1/parse` 的返回格式。

## 方案

### 1. Docling Python 服务

新增 `POST /v1/parse/stream`，返回 `application/x-ndjson`。转换在独立线程执行，不受 FastAPI 事件循环阻塞；`_lock` 仍串行化推理。转换线程通过线程安全队列发出事件，流生成器逐行输出：

```json
{"type":"progress","stage":"waiting","completedPages":0,"totalPages":null}
{"type":"progress","stage":"parsing","completedPages":12,"totalPages":35}
{"type":"result","result":{"manifest":"...","parserVersion":"...","pages":[],"document":{}}}
```

失败时输出 `{"type":"error","status":500,"detail":"..."}`。旧 `/v1/parse` 保留 JSON 返回，但改为在线程池中执行转换，避免阻塞事件循环。

Docling 事件映射：

| Docling 事件 | stage |
|---|---|
| 获取锁之前 | `waiting` |
| `document_started`、`phase_started(initialize)` | `initializing` |
| `phase_started(build)`、`page_completed` | `parsing` |
| `phase_started(assemble)` | `assembling` |
| `phase_started(enrich)`、`enrichment_progress` | `enriching` |
| `document_completed` | `finishing` |

`page_completed` 使用累计 `completed_pages` 与 `total_pages`；计数只增不减并限制在总页数内。每次 `convert` 使用本次调用专属的 `progress_callback`，不修改共享 converter。

### 2. NestJS 客户端与解析器

- `DoclingClient.parse(bytes, filename, options, signal?, onProgress?)` 读取 `/v1/parse/stream` 的 NDJSON，逐条校验进度并等待回调，最终返回与旧接口相同的 `DoclingParseResult`。
- 新增纯逻辑 `DoclingPageProgressTracker`：把多区间（原生文字页与扫描页分开解析）的页数聚合成整份文档进度；缓存命中的区间直接计入已完成；计数单调且不超过总量。
- `DoclingParser` 把 Docling 页进度通过 `ParseContext.progress` 上报；每个区间返回后补齐该区间完成数，再进行视觉兜底。
- `ParseContext.progress` 增加可选 `doclingPhase`。`IndexingService` 把阶段和页数写入既有 `indexProgress`（增加可选 `doclingPhase`），阶段变化和全部页面完成时立即落库，其余更新沿用 350ms 节流。
- 继续使用任务执行令牌、`guard` 和串行 `progressQueue`，旧执行者不能覆盖新任务。

### 3. 前端展示

- `IndexProgress` 增加可选 `doclingPhase`。新增纯函数 `doclingStatusLabel()` 生成中文状态文案。
- `IndexProgressDetails` 接收任务 `stage/completed/total`：
  - 整份文档仍在 Docling 阶段：显示阶段文案；已知总页数时同时显示 `已处理 X / Y 页`。等待资源和加载模型阶段保持不确定进度条，进入页面解析后显示确定进度条；总量未知时始终不确定。
  - 视觉兜底阶段：显示 `识别图片与图表区域 completed / total` 及对应进度条，不再被 Docling 不确定状态遮住。
  - 向量化批次一旦开始就把任务阶段切到 `embedding`，避免在 Docling 阶段遮蔽向量化、写入计数。
- 文档列表和后台任务列表都传入任务进度字段；轮询间隔保持 2 秒。

## 约束与风险

- 多页文档才有明显页级进度；单页扫描件仍可能长时间停在 `0/1`。
- 首次加载模型可能长时间处于 `initializing`，文案需如实说明，不能伪造百分比。
- 完成页数包含 Docling 标记失败的页面，界面使用“已处理”而非“成功识别”；最终结果仍由原有错误处理决定。
- 缓存命中区间没有实时事件，直接计入已完成。
- 不改变 `PARSER_VERSION` 或缓存键，已有解析缓存继续可用。
