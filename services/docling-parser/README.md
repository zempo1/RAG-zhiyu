# Docling PDF Parser

本地 PDF 解析服务，输出 `DoclingDocument` JSON。OCR、版面、阅读顺序、表格结构由 Docling 标准 PDF 管线完成；不承载检索、分块、权限和聊天。

## 启动

```powershell
# 项目虚拟环境（Python >= 3.10）
nestjs\.data\paddle-venv\Scripts\python.exe -m pip install -r services\docling-parser\requirements.txt
$env:HF_HOME = "$PWD\nestjs\.data\docling-cache"
$env:HF_ENDPOINT = "https://hf-mirror.com"
$env:HF_HUB_DISABLE_SYMLINKS = "1"
$env:HF_HUB_DISABLE_XET = "1"
python -m uvicorn app:app --app-dir services\docling-parser --host 127.0.0.1 --port 8092
```

## 接口

- `GET /health` → `{ ready, manifest, parserVersion, doclingVersion }`
- `POST /v1/parse`（multipart PDF）→ `{ manifest, parserVersion, pages, document }`
- `POST /v1/parse/stream`（multipart PDF）→ `application/x-ndjson`：先逐行输出
  `{ type: "progress", stage, completedPages, totalPages }`，最后输出
  `{ type: "result", result }`；失败输出 `{ type: "error", status, detail }`。

进度流使用 Docling 原生的 `progress_callback`。`stage` 依次可能为 `waiting`（等待解析锁）、
`initializing`（加载模型/初始化）、`parsing`（逐页解析）、`assembling`、`enriching`、
`finishing`。`completedPages/totalPages` 是 Docling 已处理页数与总页数；多页文档会逐页变化，
单页扫描件只会在该页完成时从 0 变为 1。首次加载模型可能长时间处于 `initializing`。
转换在独立线程中执行，`/v1/parse` 也在线程池中执行，不阻塞其他请求；推理仍由进程内锁串行化。
取消或断开进度连接不会中止已经开始的 Docling 推理。

`document` 是 Docling `export_to_dict()` 的结果，NestJS 负责归一化 bbox 和映射为 SourceUnit。

## Docker 部署

项目根目录已经提供 `docling-parser` 服务定义（`compose.yaml`）和 `services/docling-parser/Dockerfile`：

```powershell
cd D:\vscode\.vscode\前端\AI-RAG
docker compose build docling-parser
docker compose up -d docling-parser
docker compose logs -f docling-parser
```

健康检查：

```powershell
Invoke-RestMethod http://127.0.0.1:8092/health
```

注意：

- 首次解析会从 Hugging Face 下载 Docling 模型到 `docling-cache` 卷；离线部署时先把模型缓存复制到该卷，或配置内网 `HF_ENDPOINT`。
- 如果 API/Worker 也运行在 Docker Compose 中，`DOCLING_URL` 设为 `http://docling-parser:8092`；如果 API/Worker 在宿主机运行，保持 `http://127.0.0.1:8092`。
- 使用 Docker 前先停止宿主机上的本地 Docling 进程，否则 8092 端口会冲突。
