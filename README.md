<div align="center">

<h1>知屿 · Islet</h1>

<p><strong>多知识库 RAG 学习平台</strong></p>

<p>让每一份知识，都有自己的归处。</p>

<p>上传 PDF / Markdown → 智能解析与向量索引 → 可溯源问答 → 思维导图、闪卡与智能测验</p>

<p>
  <img alt="Vue 3" src="https://img.shields.io/badge/Vue-3-42b883?style=flat-square&amp;logo=vuedotjs&amp;logoColor=white" />
  <img alt="NestJS 12" src="https://img.shields.io/badge/NestJS-12-e0234e?style=flat-square&amp;logo=nestjs&amp;logoColor=white" />
  <img alt="TypeScript 5.9" src="https://img.shields.io/badge/TypeScript-5.9-3178c6?style=flat-square&amp;logo=typescript&amp;logoColor=white" />
  <img alt="Node.js >= 22.21.1" src="https://img.shields.io/badge/Node.js-%E2%89%A522.21.1-5fa04e?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" />
</p>
<p>
  <img alt="MySQL 8" src="https://img.shields.io/badge/MySQL-8-4479a1?style=flat-square&amp;logo=mysql&amp;logoColor=white" />
  <img alt="Qdrant" src="https://img.shields.io/badge/Qdrant-v1.20-7b61ff?style=flat-square" />
  <img alt="Redis 7.4" src="https://img.shields.io/badge/Redis-7.4-dc382d?style=flat-square&amp;logo=redis&amp;logoColor=white" />
  <img alt="Docling 2.159" src="https://img.shields.io/badge/Docling-2.159-1f6feb?style=flat-square" />
  <img alt="Graduation Project" src="https://img.shields.io/badge/Type-Graduation%20Project-8a2be2?style=flat-square" />
</p>

</div>

---

## 项目简介

**知屿（Islet）** 是一个面向个人学习与资料管理的多知识库 RAG 系统，也是本项目的毕业设计作品。

它不是把整份文档直接塞给大模型：上传的资料先由 **Docling** 完成版面、OCR、表格与阅读顺序解析，再由后端映射为可定位的 **SourceUnit**，切分、向量化并写入 Qdrant。提问时，**LangGraph Agent** 先规划问题、调用本地知识库工具检索和读取原文、核查证据是否充分，最后生成带有引用编号的回答。

> **让回答有依据，让知识可积累。** 除了问答，还可以把资料变成思维导图、学习闪卡、智能测验和错题练习。

## 核心能力

| 能力 | 说明 |
| --- | --- |
| 📚 **多知识库与文档管理** | 用户私有知识库、一级分类、文档筛选与替换；支持分片续传、失败重试、单文档重建和全库重建，新索引发布前旧版本仍可问答。 |
| 📄 **Docling 2.159 PDF 解析** | 原生文字页、扫描页和图文混排统一处理；保留页码、标题层级、表格和引用坐标。长文档实时显示已处理页数与当前阶段，随后继续显示视觉兜底、向量化和写入进度。 |
| 👁️ **内容驱动的视觉兜底** | 仅对有效文字不足、图片/表格/公式为空或 OCR 碎片化的页面与区域调用视觉模型，失败不阻断整体解析，结果按图片与模型身份缓存。 |
| 🧠 **Agentic RAG** | 生产问答使用 LangGraph 持久化图：规划 → 选择工具 → 检索原文 → 核查证据覆盖 → 生成回答。工具范围限定在本次授权的用户、知识库、文档和已发布索引版本。 |
| 🔗 **引用可追溯** | 回答中的 `[n]` 对应真实原文片段；点击引用可在内置 PDF 阅读器中定位页码、段落和区域，历史消息保留当时的引用快照。 |
| 🎛️ **账号级模型设置** | 对话、Agent、图片理解、查询规划、向量化、重排可分别配置 API 地址、Key 和模型；支持管理员全站默认，密钥加密保存，后台任务继承受理时的配置快照。 |
| 🧩 **学习工作台** | 文档摘要、学习闪卡、后台生成并可编辑/全屏查看的思维导图；支持带逐题解析的智能测验、错题按知识点整理、原题复练与变式练习。 |
| 🛡️ **可靠的后台处理** | MySQL 任务记录作为持久 outbox，Redis/BullMQ 分发到独立 Worker；支持进度持久化、幂等重试、执行租约和取消，长任务可转后台并在刷新后恢复。 |

## 系统架构

```mermaid
flowchart LR
    subgraph Client["浏览器"]
        UI["Vue 3 前端<br/>知识库 · 问答 · 阅读器 · 学习工作台"]
    end

    subgraph Server["NestJS 后端"]
        API["HTTP API / SSE"]
        WORKER["独立 Worker"]
    end

    subgraph Infra["数据与调度"]
        MYSQL[("MySQL<br/>业务数据 · 任务 · 检查点")]
        REDIS[("Redis + BullMQ<br/>任务队列")]
        QDRANT[("Qdrant<br/>向量索引")]
        FILES[("本地存储<br/>原件 · 页面图 · 解析缓存")]
    end

    subgraph AI["解析与模型服务"]
        DOCLING["Docling 2.159<br/>版面 · OCR · 表格结构"]
        VISION["视觉模型<br/>按需兜底"]
        MODELS["Embedding / Rerank<br/>对话与 Agent 模型"]
    end

    UI -->|"REST · SSE · 任务轮询"| API
    API --> MYSQL
    API --> REDIS
    API --> QDRANT
    API --> FILES
    API --> MODELS
    REDIS --> WORKER
    WORKER --> MYSQL
    WORKER --> QDRANT
    WORKER --> FILES
    WORKER -->|"NDJSON 页级进度"| DOCLING
    WORKER --> VISION
    WORKER --> MODELS
```

**一次文档入库：**

```text
上传 / 分片续传 → 原件与版本 → Docling 解析 → SourceUnit 映射 → 切分
→ Embedding → Qdrant 写入 → 校验可检索 → 发布新索引
```

**一次知识库问答：**

```text
问题规划 → 选择知识库工具 → 混合检索 / 原文读取 / 全文总结
→ 证据覆盖核查 → 生成回答 → 引用规范化 → 保存消息与引用快照
```

## 技术栈

| 层次 | 技术 | 在本项目中的用途 |
| --- | --- | --- |
| 前端 | Vue 3、TypeScript、Vite、Element Plus、SCSS | 知识库管理、流式问答、文档阅读器、导图编辑器、测验与学习工作台 |
| 文档与交互 | PDF.js、markdown-it、KaTeX、simple-mind-map | 本地 PDF 渲染与引用高亮、数学公式排版、思维导图编辑与导出 |
| 后端 | NestJS 12、TypeScript、Node.js ≥ 22.21.1 | 模块化 API、JWT 鉴权、上传、检索、任务与学习功能 |
| Agent 与模型 | LangGraph、LangChain OpenAI、OpenAI 兼容接口 | 持久化问答工作流、工具调用、流式输出；支持百炼、硅基流动及兼容服务 |
| 文档解析 | Python、FastAPI、Uvicorn、Docling 2.159 | 本地 PDF 版面分析、RapidOCR、表格结构、页级进度回调与视觉兜底协作 |
| 数据存储 | MySQL 8、TypeORM、Qdrant、Redis 7.4 / BullMQ | 业务数据与任务持久化、向量检索、队列调度与独立 Worker |
| 部署 | Docker Compose | 一键启动 Docling、Redis、Qdrant 及测试用依赖服务 |

## 快速开始

### 环境要求

- **Node.js ≥ 22.21.1** 与 npm
- **MySQL 8.x**（需提前创建数据库并配置账号）
- **Docker Desktop / Docker Compose**（运行 Docling、Redis、Qdrant）
- 可用的模型服务 API Key（默认面向百炼 / 硅基流动的 OpenAI 兼容接口，可在界面切换）

### 1. 启动基础服务

在项目根目录执行：

```powershell
docker compose up -d --build docling-parser redis qdrant
```

首次构建 Docling 镜像和加载模型需要一些时间，模型缓存保存在 Docker 卷 `docling-cache` 中。MySQL 不包含在默认 Compose 服务内，需要单独准备。

### 2. 配置并启动后端

```powershell
cd nestjs
npm install
Copy-Item .env.example .env
```

编辑 `nestjs/.env`，至少填写 `DB_USER`、`DB_PASSWORD`、`JWT_SECRET`（至少 32 字符）以及可用的模型配置。macOS / Linux 可将 `Copy-Item` 换成 `cp`。

选择数据库初始化方式：

```powershell
# 全新空数据库：执行迁移
npm run migration:run

# 已有数据库：先备份并停止写入，再显式升级结构
npm run schema:upgrade
```

> 应用启动只检查数据库结构，不会自动改表。不要对已有数据库执行空库初始化。

在**两个终端**分别启动 API 和 Worker：

```powershell
# 终端一：API，默认 http://localhost:8080
npm run start:dev

# 终端二：后台 Worker
npm run start:worker:dev
```

### 3. 启动前端

```powershell
cd frontend
npm install
npm run dev
```

按终端提示打开页面（Vite 默认 `http://localhost:5173`）。开发服务器会把 `/api` 代理到 `http://localhost:8080`。

### 4. 开始使用

1. 注册并登录账号，创建知识库并上传 PDF 或 Markdown。
2. 上传列表会显示排队、Docling 解析页数、视觉兜底、向量化与写入索引的实时进度。
3. 文档就绪后进入问答，选择知识库或具体文档提问；点击引用编号可回到原文位置。
4. 在侧边栏「模型设置」中按账号调整各类模型，或在工作台生成导图、闪卡与智能测验。

## 模型配置

- 支持在侧边栏 **「模型设置」** 中按账号配置 **对话、Agent、图片理解、查询规划、向量化、重排** 六类用途，也可由管理员设置全站默认。
- 未配置账号设置时按用途依次回退个人设置、全站默认和环境变量；Agent 还支持回退到个人或全站的对话配置。
- API Key 不回显；账号密钥与后台任务模型快照使用 AES-256-GCM 加密，API 与 Worker 必须使用相同且稳定的 `JWT_SECRET`。
- 更换向量模型或维度后，已有知识库需要按指引手动重建索引；仅更换 Key 无需重建。

详细说明见 [模型设置指南](docs/model-settings.md)。

## 文档地图

| 想了解什么 | 推荐阅读 |
| --- | --- |
| 项目原理与整体概念 | [项目学习指南](docs/项目学习指南.md) |
| 后端目录、模块职责和调用链 | [后端源码导读](nestjs/源码导读.md) |
| PDF 解析、Docling、视觉兜底、索引进度 | [PDF 解析与索引恢复指南](docs/pdf-hybrid.md) |
| 原文阅读、引用定位与高亮 | [来源阅读器指南](docs/pdf-source-viewer.md) |
| Agentic RAG 工作流、预算与验收 | [Agentic RAG 运行与验收](docs/agentic-rag.md) |
| 混合检索、重排与质量运行 | [问答质量运行指南](docs/rag-quality-deployment.md) |
| 模型设置与密钥保护 | [模型设置指南](docs/model-settings.md) |
| 思维导图生成与编辑 | [思维导图指南](docs/mindmap.md) |
| 智能测验、判分与错题复习 | [智能测验指南](docs/smart-quiz.md) |
| 答辩评估样例与流程 | [评测资料](docs/evaluation/README.md) |

## 项目结构

```text
AI-RAG/
├── frontend/                 # Vue 3 前端：知识库、问答、阅读器、导图、测验与设置
│   └── src/
│       ├── api/              # 后端接口与 SSE / 任务轮询封装
│       ├── features/         # upload、chat、reader、mindmap、quiz、workbench 等页面
│       └── utils/            # 流解析、Markdown、引用渲染、进度展示等纯逻辑
├── nestjs/                   # NestJS 后端（API 与 Worker 共用代码）
│   ├── src/modules/          # agent、documents、rag、tasks、quizzes 等业务模块
│   ├── src/persistence/      # Store 抽象、MySQL/内存实现、实体与迁移
│   ├── scripts/              # 开发启动、数据库升级、质量与 Agent 评估
│   ├── test/                 # 单元测试、集成与评测用例
│   └── 源码导读.md           # 后端阅读入口与调用链说明
├── services/
│   └── docling-parser/       # Python FastAPI + Docling 本地 PDF 解析服务
├── docs/                     # 解析、引用、模型、导图、测验、评测等专题文档
├── compose.yaml              # Docling、Redis、Qdrant 及测试依赖服务
└── README.md
```

## 测试与评估

| 范围 | 命令 | 说明 |
| --- | --- | --- |
| 后端单元与回归测试 | `cd nestjs && npm test` | 使用受控模型响应，不调用付费模型 |
| 后端编译 | `cd nestjs && npm run build` | TypeScript 编译检查 |
| 真实存储与队列集成 | `docker compose --profile test up -d mysql-test redis-test qdrant-test` 后执行 `cd nestjs && npm run test:integration` | 使用专用测试容器与固定模型响应 |
| 前端测试与构建 | `cd frontend && npm test && npm run build` | Node 测试、Vue 类型检查与 Vite 生产构建 |
| Docling 进度服务测试 | `python -m unittest discover -s services/docling-parser -p "test_*.py" -v` | 在已安装 `services/docling-parser/requirements.txt` 的 Python 环境执行 |

真实模型质量评估与 Agent 评测是独立流程，可能产生模型费用，详见 [评测资料](docs/evaluation/README.md) 与 [Agentic RAG 运行与验收](docs/agentic-rag.md)。程序回归通过不等于真实模型效果已验收。

## 常见问题

<details>
<summary><strong>上传后提示 Docling 解析失败 HTTP 404 Not Found？</strong></summary>

新版后端使用 `POST /v1/parse/stream` 获取 Docling 页级进度。如果运行中的 Docling 容器还是旧镜像，就会出现 404。在项目根目录重新构建并重启：

```powershell
docker compose up -d --build docling-parser
```

确认新路由已注册：

```powershell
(Invoke-RestMethod http://127.0.0.1:8092/openapi.json).paths.PSObject.Properties.Name
```

输出中应包含 `/v1/parse/stream`，然后在前端点击失败任务的「重试」。

</details>

<details>
<summary><strong>上传后一直排队或停在处理中？</strong></summary>

确认 MySQL、Redis、Qdrant、Docling 均可访问，并且 API 与 Worker 都已启动。BullMQ 模式下只启动 API 不会消费后台索引任务；API 与 Worker 还需要使用相同的数据库、`QUEUE_PREFIX`、`QDRANT_COLLECTION`、`ORIGINALS_DIR` 和 `JWT_SECRET`。

</details>

<details>
<summary><strong>启动时报数据库结构错误？</strong></summary>

已有数据库需要执行 `npm run schema:upgrade`；只有全新的空数据库才执行 `npm run migration:run`。升级前先备份，并在维护窗口停止 API、Worker 等写入进程。升级不会清空已有业务数据。

</details>

<details>
<summary><strong>为什么有些问题没有回答？</strong></summary>

文档问答只依据本次检索到的已授权原文证据，证据不足时会明确说明，而不是编造答案。可以检查知识库/文档是否已就绪、问题是否过于宽泛，或改用「通用回答」询问与文档无关的内容。

</details>

---

<div align="center">

<strong>知屿 · Islet</strong><br />
让每一份知识，都有自己的归处。

</div>
