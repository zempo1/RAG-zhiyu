# 本地构建产物部署设计（方案 A）

日期：2026-12-13
状态：待确认
关联：`/opt/AI-RAG` 部署在华为云 2G2C ECS（Ubuntu 24.04）

## 背景

服务器只有 2G 内存，`tsc` 与 `vite` 编译会与 MySQL、API、Worker、Qdrant、Redis、pdf-analysis 争抢内存，两次被 OOM killer 杀掉。当前部署需要在服务器上编译，每次都要临时停 Worker 和 pdf-analysis，耗时长且脆弱。

已验证的事实：

- `nestjs/dist` 为纯 JS，无绝对路径，可跨机器移植
- `frontend/dist` 为静态资源，构建不读取任何 `VITE_*` 变量，只用 `import.meta.env.BASE_URL`
- `nestjs` 含原生依赖 `sharp@0.35.5`（平台相关），因此 **不能** 上传 `node_modules`
- 本地 Node v22.21.1、服务器 v22.23.5，均满足 `engines.node >= 22.21.1`

## 目标

1. 部署时服务器零编译，内存压力可忽略
2. 部署时间从十几分钟降到一分钟内
3. 部署的产物可追溯到具体 commit，可回滚
4. 不改变现有运行方式（systemd + nginx），不改 systemd/nginx 配置

## 非目标

- 不迁移到容器运行
- 不改数据库连接方式
- 不处理 `pdf-analysis`（Python 服务）的部署，它继续用 Docker 镜像
- 不引入第三方部署平台

## 方案

### A. 本地构建 + 上传产物（本次实现）

本地构建 → 打包 → `scp` 上传 → 服务器解包 → 幂等迁移 → 重启 → 验证。

产物包内容（`artifact.tar.gz`）：

```
manifest.json            # commit、构建时间、node 版本、package-lock 哈希
nestjs/dist/**           # 后端编译产物
frontend/dist/**         # 前端静态产物
nestjs/scripts/upgrade-schema.cjs   # 迁移入口（仅脚本，不含源码）
```

**一致性保证**：`manifest.json` 记录本地 `git rev-parse HEAD`。服务器解包前比对 `/opt/AI-RAG` 的 HEAD，不一致则先 `git fetch && git checkout <commit>`——服务器只做 checkout，不编译。

**依赖变更**：`manifest.json` 记录 `nestjs/package-lock.json` 的哈希。服务器比对本地记录的上次哈希，若变化则执行 `npm ci`（只装依赖，不编译，内存占用远小于 tsc）。

**原子性与回滚**：解包到 `/opt/AI-RAG/.releases/<commit>-<ts>/`，再把 `dist` 目录 `rsync --delete` 到目标位置，旧版本保留最近 3 份。失败时脚本自动把备份还原。

**迁移**：执行 `node nestjs/scripts/upgrade-schema.cjs`。该脚本幂等（`hasColumn` + `CREATE TABLE IF NOT EXISTS`），只需运行时不需编译。

**验证**：部署后检查 `systemctl is-active`、`/api/documents` 返回 401、站点返回 200、前端 bundle 哈希与产物一致。

本地脚本 `deploy/build-and-push.mjs`（跨平台 Node），服务器脚本 `deploy/remote.sh`（幂等，可重复执行）。

### B. GitHub Actions 构建（后续，不在本次实现）

push tag 触发 Actions 构建并挂 Release，服务器 `curl` 下载后调用同一个 `deploy/remote.sh`。

本次不实现的原因：服务器访问 GitHub 不稳定（今天 `git fetch` 失败过一次），且需要仓库推送权限才能端到端验证。设计上把 `remote.sh` 做成与"产物从哪来"无关，B 落地时只需替换取包方式。

### C. Docker 多阶段构建（不采用）

构建同样发生在别处，并不能减轻服务器负担；它解决的是环境一致性。改成容器需要重做 systemd/nginx 编排，2G 机器上还多一层开销，当前收益不足。

## 关键决策

| 决策 | 理由 |
|---|---|
| 只传 `dist`，不传 `node_modules` | `sharp` 是平台相关原生模块；服务器依赖已就绪 |
| 用 `rsync --delete` 覆盖而非切 symlink | 避免改动 systemd 的 `ExecStart` 与 nginx 的 `root` |
| 服务器仍需 `git checkout` | 保证产物与仓库 commit 对应，避免"跑的和代码不一致" |
| 迁移用 `node` 直接执行脚本 | `npm run schema:upgrade` 会先 `npm run build`，等于又编译一次 |

## 失败处理

| 失败点 | 行为 |
|---|---|
| 本地构建失败 | 不上传，服务器不受影响 |
| 上传中断 | 服务器解包前校验包完整性（`tar -tzf`），失败则退出 |
| commit 不一致且 `git checkout` 失败 | 中止，不覆盖任何文件 |
| 解包后服务启动失败 | 自动还原备份 `dist` 并重启，恢复旧版本 |
| 迁移失败 | 不重启服务，保持旧版本运行 |

## 验收标准

1. 在本地执行一次部署，服务器代码版本、前端 bundle 哈希与本地产物一致
2. 部署过程服务器 `tsc`/`vite` 进程数为 0
3. 部署后 API、Worker、nginx、三个容器均正常，站点返回 200
4. 故意制造一次失败（如篡改 manifest 的 commit），脚本中止且服务不受影响
5. 回滚一次，能恢复到上一个产物

## 未决

- 部署凭据：目前用 SSH 密码。建议改为密钥登录，脚本里不存密码。
- 是否需要"只发前端"或"只发后端"的快速通道（当前设计总是全量，但两者独立，后续可拆）。

## 实测（2026-12-13）

| 项目 | 结果 |
|---|---|
| 完整部署（含本地构建） | 49.1s，其中本地构建约 30s，上传 + 远程约 19s |
| 纯部署（`--skip-build`） | 18.5s |
| 服务器编译进程（tsc/vite） | 0 |
| 服务器可用内存 | 部署前 386Mi → 部署后 1130Mi |
| 产物 | 5.1 MB，后端 350 个 js，前端 73 个资源 |
| 线上 bundle | 与本地构建产物一致（`index-CyBv5nNT.js`） |
| 幂等重跑 | 通过，自动跳过依赖安装 |
| 失败注入（伪造 commit） | 第 4 步中止，产物哈希未变，服务正常 |
| 回滚（先破坏产物） | 通过，哈希还原到备份值，服务正常 |
| 备份保留 | 3 份，超出自动清理 |

### 过程中发现并修复的问题

1. Node 22 在 Windows 上 `fs.cpSync` 会直接崩溃（`0xC0000409`）→ 改用系统 `robocopy`。
2. 用 `.` 作 tar 归档根会生成 `./manifest.json` 前缀 → 改为显式列出成员。
3. `tar -tzf | grep -q` 在 `set -o pipefail` 下因 `grep` 提前退出触发 SIGPIPE，被误判为失败 → 先把清单落盘再匹配。
4. esbuild 在默认 `%TEMP%` 删除临时文件被拒（Access denied）→ 构建时把 `TEMP` 指向工作区目录。
5. `npm ci` 会先删空 `node_modules`，而 `onnxruntime-node` 的 postinstall 需要外网下载二进制，导致安装中途失败且依赖被清空 → 改为 `npm ci --ignore-scripts`，并在安装前把旧依赖整体移走、失败时还原。

第 5 条在实测中真实触发过一次：服务器 `node_modules` 被清空，靠服务进程内存中已加载的模块维持了约 10 分钟，随后用 `--ignore-scripts` 恢复并验证 `sharp` 可加载、API/Worker 可重启。脚本现已内置防护，不会再出现该状态。

## 补充：服务器无法访问 GitHub（2026-12-13 实测）

服务器出网正常（gitee、npm registry 均 200），但 **github.com 的 443 端口被阻断**（80 端口可通，返回 301）。实测结果：

| 目标 | 结果 |
|---|---|
| `github.com:443` | 超时 |
| `github.com:80` | 301 |
| `ssh.github.com:443` | 超时 |
| `ghproxy.net` / `hub.gitmirror.com` / `kkgithub.com` | 超时 |
| `ghfast.top` | 200（但代理拉取仍超时） |
| `gitee.com` / `registry.npmjs.org` | 200 |

因此原设计中"服务器自己 `git fetch`"在本地环境不可用。改为：

1. 本地按服务器当前 HEAD 生成增量提交包（`git bundle create HEAD --not <server-head>`），通常十几 KB，随产物一起上传。
2. 服务器先尝试 `git fetch origin`（25 秒超时），失败则 `git bundle unbundle` 导入提交包，再 `checkout` 到目标 commit。
3. 本地记录 `.tmp/deploy-state.json`，服务器 HEAD 探测失败时仍能生成增量包，避免每次退化成 32 MB 全量包。

另：短时间内多次 SSH 连接会触发服务器 sshd 限流（表现为 `Connection closed` 或 `Connection timed out`）。因此把「传脚本 + 传产物 + 传提交包 + 执行」合并为**一条 SSH 连接**：本地打成传输包，`ssh ... "tar -xzf - && bash remote.sh"` 一次完成，同时也把用户的密码输入次数从 3 次降到 1 次。
