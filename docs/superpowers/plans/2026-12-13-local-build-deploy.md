# 本地构建产物部署 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让服务器部署不再编译，改为本地构建产物后上传解包重启。

**Architecture:** 本地 Node 脚本构建并打包 `nestjs/dist`、`frontend/dist`、迁移脚本与 `manifest.json`，通过 scp 上传，服务器端 shell 脚本校验、备份、覆盖、迁移、重启、验证，失败自动回滚。

**Tech Stack:** Node.js 22（本地编排）、bash + tar + rsync（服务器执行）、systemd、nginx

**Spec:** `docs/superpowers/specs/2026-12-13-local-build-deploy-design.md`

## Global Constraints

- 服务器路径固定为 `/opt/AI-RAG`，不得改为其他路径
- 不上传 `node_modules`（`sharp@0.35.5` 为平台相关原生模块）
- 迁移必须用 `node nestjs/scripts/upgrade-schema.cjs`，不得用 `npm run schema:upgrade`（会触发重新编译）
- 不修改 systemd unit 文件与 nginx 配置
- 部署脚本中不得出现任何密码；认证由外部 ssh 配置/密钥/agent 提供
- 产物必须能追溯到具体 commit，`manifest.json` 的 `commit` 与服务器 checkout 一致才允许覆盖
- 保留最近 3 份备份，超出部分清理

## Review Focus

- 产物包损坏或被截断时，解包前必须中止，不能覆盖现有 `dist`
- `manifest.commit` 与服务器 HEAD 不一致且 checkout 失败时，必须中止且不写任何文件
- 服务重启后 API 起不来时，必须自动还原备份并回到可服务状态
- 迁移失败时不得重启服务，旧版本必须继续运行
- 重复执行同一产物必须幂等（第二次部署不产生副作用）
- 服务器磁盘不足时必须在写入前中止

---

### Task 1: 服务器端部署脚本 `deploy/remote.sh`

**Files:**
- Create: `deploy/remote.sh`

**Interfaces:**
- Consumes: 一个 `.tar.gz` 产物路径，包内根目录含 `manifest.json`、`nestjs/dist/`、`nestjs/scripts/upgrade-schema.cjs`、`frontend/dist/`
- Produces: 退出码 0 表示部署成功且服务已验证；非 0 表示失败且已回滚。写入 `/opt/AI-RAG/.deploy/last-commit` 与 `/opt/AI-RAG/.deploy/last-lock-hash`

- [ ] **Step 1: 写脚本骨架与参数校验**

用法：`bash remote.sh <artifact.tar.gz>` 或 `bash remote.sh --rollback`。
校验：参数存在、文件存在、`tar -tzf` 通过、包内含 `manifest.json`。任一失败 `exit 1` 且不写任何目标文件。

- [ ] **Step 2: 解包到暂存目录并读取 manifest**

解包到 `/opt/AI-RAG/.deploy/incoming`（先清空），用 `node -e` 读取 `manifest.json` 的 `commit` 与 `lockHash`。

- [ ] **Step 3: 校验 commit 与服务器一致**

`git -C /opt/AI-RAG rev-parse HEAD` 与 manifest 的 `commit` 比对；不一致则 `git fetch origin && git checkout <commit>`，失败即中止。

- [ ] **Step 4: 依赖变更检测**

比对 `/opt/AI-RAG/.deploy/last-lock-hash` 与 manifest 的 `lockHash`；不同则 `cd /opt/AI-RAG/nestjs && npm ci`，成功后写入新哈希。磁盘不足（`df` 可用空间 < 2G）时中止。

- [ ] **Step 5: 备份现有产物**

`nestjs/dist` 与 `frontend/dist` 复制到 `/opt/AI-RAG/.deploy/backup/<timestamp>/`。

- [ ] **Step 6: 覆盖产物**

`rsync -a --delete incoming/nestjs/dist/ /opt/AI-RAG/nestjs/dist/`，前端同理。

- [ ] **Step 7: 执行幂等迁移**

`cd /opt/AI-RAG/nestjs && node scripts/upgrade-schema.cjs`。失败则还原备份并 `exit 1`，不重启服务。

- [ ] **Step 8: 重启并验证**

`systemctl restart ai-rag-api`，等待 5 秒，`systemctl restart ai-rag-worker`，再等待 3 秒。
验证三项：两个服务 `is-active`；`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/api/documents` 返回 `401`；`curl -sk -o /dev/null -w '%{http_code}' https://www.zempo1.xyz/` 返回 `200`。
任一失败则还原备份、重启、`exit 1`。

- [ ] **Step 9: 清理与记录**

备份只保留最近 3 份；写入 `last-commit`；输出最终 commit 与验证结果。

- [ ] **Step 10: 实现 `--rollback`**

取最新备份目录，还原到 `nestjs/dist` 与 `frontend/dist`，重启服务，同样执行 Step 8 的验证。

- [ ] **Step 11: 本地静态检查并提交**

Run: `bash -n deploy/remote.sh`
Expected: 无输出（语法通过）

```bash
git add deploy/remote.sh
git commit -m "feat(deploy): 服务器端产物部署脚本"
```

---

### Task 2: 本地构建与上传脚本 `deploy/build-and-push.mjs`

**Files:**
- Create: `deploy/build-and-push.mjs`

**Interfaces:**
- Consumes: Task 1 的 `deploy/remote.sh`；环境变量 `DEPLOY_TARGET`（如 `root@110.41.80.10`）与 `DEPLOY_DIR`（默认 `/opt/AI-RAG`）
- Produces: 本地临时目录中的 `artifact.tar.gz`，上传到 `/tmp/ai-rag-artifact.tar.gz` 并触发远程脚本；退出码透传远程结果

- [ ] **Step 1: 读取参数与环境**

`--skip-build` 可选（跳过构建，仅打包）；`DEPLOY_TARGET` 必填，缺失时报错退出。所有 `spawn` 使用 `stdio: 'inherit'`，需要读取的命令输出重定向到临时文件再读（沙箱不允许管道）。

- [ ] **Step 2: 校验本地仓库状态**

`git rev-parse HEAD` 与 `git status --porcelain --untracked-files=no`；有未提交改动时打印警告并要求 `--force` 才继续。

- [ ] **Step 3: 本地构建**

`nestjs` 下执行 `npm run build`；`frontend` 下执行 `npm run build`。任一失败立即退出，不上传。

- [ ] **Step 4: 生成 manifest**

写入 `manifest.json`：`commit`、`commitSubject`、`builtAt`（ISO）、`node`（`process.version`）、`lockHash`（`nestjs/package-lock.json` 的 sha256）、`artifacts`（两个 dist 的文件数）。

- [ ] **Step 5: 打包**

用系统 `tar` 生成 `artifact.tar.gz`，根目录结构为 `manifest.json`、`nestjs/dist/`、`nestjs/scripts/upgrade-schema.cjs`、`frontend/dist/`。

- [ ] **Step 6: 上传并执行**

`scp artifact.tar.gz $DEPLOY_TARGET:/tmp/ai-rag-artifact.tar.gz`，再 `ssh $DEPLOY_TARGET "bash $DEPLOY_DIR/deploy/remote.sh /tmp/ai-rag-artifact.tar.gz"`；透传退出码。

- [ ] **Step 7: 提交**

```bash
git add deploy/build-and-push.mjs
git commit -m "feat(deploy): 本地构建打包上传脚本"
```

---

### Task 3: 端到端实测

**Files:**
- 无新增文件（仅执行与验证）

**Interfaces:**
- Consumes: Task 1、Task 2 的脚本
- Produces: 实测结论与遗留问题清单

- [ ] **Step 1: 正常部署（同 commit 幂等）**

对当前 `502c2f8` 执行 `node deploy/build-and-push.mjs`。
Expected: 退出码 0；服务器 `tsc`/`vite` 进程数为 0；`systemctl is-active` 两个服务均 active；前端 bundle 哈希与本地产物一致。

- [ ] **Step 2: 验证不产生副作用**

再次执行同一命令。
Expected: 退出码 0，服务仍正常，`last-commit` 不变。

- [ ] **Step 3: 失败注入（commit 不一致）**

手工把 `manifest.json` 的 `commit` 改成不存在的值后重新打包上传执行。
Expected: 脚本中止，`dist` 未被覆盖，服务仍正常。

- [ ] **Step 4: 回滚验证**

`ssh $DEPLOY_TARGET "bash /opt/AI-RAG/deploy/remote.sh --rollback"`。
Expected: 还原成功，服务 active，站点 200。

- [ ] **Step 5: 记录结果**

把实际耗时、服务器内存峰值、验证输出写入 spec 的"实测"小节。
