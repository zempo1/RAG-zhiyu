#!/usr/bin/env bash
# AI-RAG 服务器端部署脚本：解包本地构建产物、幂等迁移、重启、验证、失败回滚
# 用法: remote.sh <artifact.tar.gz> | remote.sh --rollback
set -uo pipefail

REPO=${DEPLOY_DIR:-/opt/AI-RAG}
STATE="$REPO/.deploy"
INCOMING="$STATE/incoming"
BACKUP_ROOT="$STATE/backup"
API_UNIT=ai-rag-api
WORKER_UNIT=ai-rag-worker
API_URL=http://127.0.0.1:8080/api/documents
SITE_URL=https://www.zempo1.xyz/

say() { echo "[deploy] $*"; }
die() { echo "[deploy] 错误: $*" >&2; exit 1; }

verify_service() {
  local ok=1 code
  systemctl is-active --quiet "$API_UNIT" || { echo "[deploy]   api 未运行"; ok=0; }
  systemctl is-active --quiet "$WORKER_UNIT" || { echo "[deploy]   worker 未运行"; ok=0; }
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$API_URL" 2>/dev/null || echo 000)
  [ "$code" = "401" ] || { echo "[deploy]   $API_URL 返回 $code（期望 401）"; ok=0; }
  code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 15 "$SITE_URL" 2>/dev/null || echo 000)
  [ "$code" = "200" ] || { echo "[deploy]   $SITE_URL 返回 $code（期望 200）"; ok=0; }
  [ "$ok" = "1" ]
}

restart_services() {
  systemctl restart "$API_UNIT"
  sleep 5
  systemctl restart "$WORKER_UNIT"
  sleep 3
}

latest_backup() { ls -1d "$BACKUP_ROOT"/*/ 2>/dev/null | sort | tail -1; }

restore_backup() {
  local dir=$1
  [ -d "$dir/nestjs-dist" ] || { echo "[deploy] 备份不完整: $dir" >&2; return 1; }
  rm -rf "$REPO/nestjs/dist" "$REPO/frontend/dist"
  cp -a "$dir/nestjs-dist" "$REPO/nestjs/dist"
  [ -d "$dir/frontend-dist" ] && cp -a "$dir/frontend-dist" "$REPO/frontend/dist"
  say "已还原产物备份: $dir"
}

prune_backups() {
  local dirs
  dirs=$(ls -1d "$BACKUP_ROOT"/*/ 2>/dev/null | sort)
  [ -n "$dirs" ] || return 0
  echo "$dirs" | head -n -3 | while read -r d; do [ -n "$d" ] && rm -rf "$d"; done
}

# ---------- 回滚模式 ----------
if [ "${1:-}" = "--rollback" ]; then
  BK=$(latest_backup)
  [ -n "$BK" ] || die "没有可用备份"
  restore_backup "$BK" || die "还原失败"
  restart_services
  verify_service || die "回滚后验证失败，需要人工介入"
  say "回滚完成: $BK"
  exit 0
fi

# ---------- 部署模式 ----------
ARTIFACT=${1:-}
BUNDLE=${2:-}
[ -n "$ARTIFACT" ] || die "用法: remote.sh <artifact.tar.gz> | --rollback"
[ -f "$ARTIFACT" ] || die "产物不存在: $ARTIFACT"

say "1/9 校验产物"
# 先落盘清单再匹配：直接用 tar | grep -q 会因 grep 提前退出触发 SIGPIPE，
# 在 set -o pipefail 下会被误判为失败。
LIST=$(mktemp)
if ! tar -tzf "$ARTIFACT" >"$LIST" 2>/dev/null; then
  rm -f "$LIST"
  die "产物损坏或被截断"
fi
for need in manifest.json nestjs/dist/main.js frontend/dist/index.html; do
  if ! grep -qx "$need" "$LIST"; then
    rm -f "$LIST"
    die "产物缺少 $need"
  fi
done
rm -f "$LIST"

AVAIL=$(df -m "$REPO" | awk 'NR==2{print $4}')
[ "${AVAIL:-0}" -ge 2048 ] || die "磁盘不足（可用 ${AVAIL}M），需要至少 2048M"

say "2/9 解包到暂存目录"
mkdir -p "$STATE" "$BACKUP_ROOT"
rm -rf "$INCOMING"; mkdir -p "$INCOMING"
tar -xzf "$ARTIFACT" -C "$INCOMING" || die "解包失败"

say "3/9 读取 manifest"
COMMIT=$(node -e "process.stdout.write(String(require('$INCOMING/manifest.json').commit||''))") || die "无法读取 manifest"
LOCKHASH=$(node -e "process.stdout.write(String(require('$INCOMING/manifest.json').lockHash||''))") || true
[ -n "$COMMIT" ] || die "manifest 缺少 commit"

say "4/9 校验代码版本"
HEAD=$(git -C "$REPO" rev-parse HEAD 2>/dev/null) || die "无法读取仓库 HEAD"
if [ "$HEAD" != "$COMMIT" ]; then
  say "    服务器 HEAD=${HEAD:0:8}，产物=${COMMIT:0:8}，切换代码"
  # 国内网络常无法访问 github.com:443，本地会把新提交打成 bundle 一起传过来。
  if ! timeout 25 git -C "$REPO" fetch origin --quiet; then
    if [ -n "$BUNDLE" ] && [ -f "$BUNDLE" ]; then
      say "    无法访问 origin，改用随产物传输的提交包"
      git -C "$REPO" bundle unbundle "$BUNDLE" >/dev/null || die "提交包导入失败"
    else
      die "git fetch 失败，且未提供提交包"
    fi
  fi
  git -C "$REPO" cat-file -e "$COMMIT^{commit}" 2>/dev/null || die "本地仓库缺少提交 $COMMIT"
  git -C "$REPO" checkout --quiet --detach "$COMMIT" 2>/dev/null || die "git checkout $COMMIT 失败"
  [ "$(git -C "$REPO" rev-parse HEAD)" = "$COMMIT" ] || die "切换后 HEAD 仍不一致"
  say "    已切到 $COMMIT（detached HEAD）"
fi

say "5/9 检查依赖"
LAST_LOCK="$STATE/last-lock-hash"
NEED_INSTALL=0
if [ ! -d "$REPO/nestjs/node_modules" ] || [ -z "$(ls -A "$REPO/nestjs/node_modules" 2>/dev/null)" ]; then
  NEED_INSTALL=1
  say "    node_modules 缺失，需要安装"
elif [ -n "$LOCKHASH" ] && { [ ! -f "$LAST_LOCK" ] || [ "$(cat "$LAST_LOCK" 2>/dev/null)" != "$LOCKHASH" ]; }; then
  NEED_INSTALL=1
  say "    依赖哈希变化，需要安装"
else
  say "    依赖未变化，跳过安装"
fi

if [ "$NEED_INSTALL" = "1" ]; then
  NM="$REPO/nestjs/node_modules"
  NM_BAK="/tmp/ai-rag-node_modules-$(date +%s)"
  # npm ci 会先删空 node_modules，一旦中途失败服务重启后就没有依赖可用。
  # 先把旧依赖整体移走（同盘 mv 是瞬时的），失败再还原。
  if [ -d "$NM" ]; then
    mv "$NM" "$NM_BAK" && say "    旧依赖已移到 $NM_BAK"
  fi
  # --ignore-scripts：onnxruntime-node 等包的 postinstall 需要外网下载二进制，
  # 服务器网络不稳会导致整个安装失败；这些包不在本服务的运行时代码路径上。
  if ! ( cd "$REPO/nestjs" && npm ci --ignore-scripts --no-audit --no-fund ); then
    if [ -d "$NM_BAK" ]; then
      rm -rf "$NM"
      mv "$NM_BAK" "$NM"
      say "    安装失败，已还原原有依赖"
    fi
    die "npm ci 失败（依赖已还原，服务未改动）"
  fi
  rm -rf "$NM_BAK"
  [ -n "$LOCKHASH" ] && echo "$LOCKHASH" > "$LAST_LOCK"
fi

say "6/9 备份现有产物"
BK="$BACKUP_ROOT/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BK"
[ -d "$REPO/nestjs/dist" ] && cp -a "$REPO/nestjs/dist" "$BK/nestjs-dist"
[ -d "$REPO/frontend/dist" ] && cp -a "$REPO/frontend/dist" "$BK/frontend-dist"
say "    备份到 $BK"

say "7/9 覆盖产物"
mkdir -p "$REPO/nestjs/dist" "$REPO/frontend/dist"
rsync -a --delete "$INCOMING/nestjs/dist/" "$REPO/nestjs/dist/" || die "后端产物覆盖失败"
rsync -a --delete "$INCOMING/frontend/dist/" "$REPO/frontend/dist/" || die "前端产物覆盖失败"
say "    后端 $(find "$REPO/nestjs/dist" -name '*.js' | wc -l) 个 js，前端 $(ls "$REPO/frontend/dist/assets" 2>/dev/null | wc -l) 个资源"

say "8/9 执行数据库迁移（幂等）"
if ! ( cd "$REPO/nestjs" && node scripts/upgrade-schema.cjs ); then
  restore_backup "$BK" || true
  die "迁移失败，已还原产物，服务未重启"
fi

say "9/9 重启并验证"
restart_services
if ! verify_service; then
  say "    验证失败，回滚到上一版本"
  restore_backup "$BK" || die "还原失败，需要人工介入"
  restart_services
  verify_service || die "回滚后仍无法服务，需要人工介入"
  die "部署失败，已回滚"
fi

echo "$COMMIT" > "$STATE/last-commit"
prune_backups
rm -rf "$INCOMING"
say "部署成功: commit=$COMMIT"
say "  备份保留: $(ls -1d "$BACKUP_ROOT"/*/ 2>/dev/null | wc -l) 份"
exit 0
