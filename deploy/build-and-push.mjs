#!/usr/bin/env node
// 本地构建 → 打包 → 单条 SSH 连接上传并部署
// 用法:
//   DEPLOY_TARGET=root@110.41.80.10 node deploy/build-and-push.mjs
//   DEPLOY_TARGET=root@110.41.80.10 node deploy/build-and-push.mjs --skip-build
//   DEPLOY_TARGET=root@110.41.80.10 node deploy/build-and-push.mjs --rollback
//
// 认证由外部 ssh 提供（密钥 / agent / 交互式密码），脚本内不保存任何密码。
// 整条链路只建立一次 SSH 连接：服务器短时间内被连太多次会被限流。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const skipBuild = args.includes('--skip-build');
const force = args.includes('--force');
const rollback = args.includes('--rollback');
const target = process.env.DEPLOY_TARGET;
const deployDir = process.env.DEPLOY_DIR || '/opt/AI-RAG';

const REMOTE_DIR = '/tmp/ai-rag-deploy';
const REMOTE_SCRIPT = `${REMOTE_DIR}/remote.sh`;
const STATE_FILE = path.join(ROOT, '.tmp', 'deploy-state.json');

const say = (m) => console.log(`\n▸ ${m}`);
const fail = (m) => {
  console.error(`\n✖ ${m}`);
  process.exit(1);
};

const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'cmd.exe' : 'npm';
const npmPrefix = isWin ? ['/c', 'npm'] : [];

function run(cmd, argv, cwd = ROOT) {
  const res = spawnSync(cmd, argv, { stdio: 'inherit', cwd, env: process.env });
  if (res.error) fail(`${cmd} 无法执行: ${res.error.message}`);
  if (res.status !== 0) fail(`${cmd} ${argv.join(' ')} 失败（退出码 ${res.status}）`);
}

// 沙箱环境不允许管道，把输出重定向到临时文件再读
function capture(cmd, argv, cwd = ROOT) {
  const tmp = path.join(os.tmpdir(), `ai-rag-${Date.now()}-${Math.random().toString(16).slice(2)}.out`);
  const fd = fs.openSync(tmp, 'w');
  const res = spawnSync(cmd, argv, { stdio: ['ignore', fd, 'inherit'], cwd, env: process.env });
  fs.closeSync(fd);
  if (res.error) fail(`${cmd} 无法执行: ${res.error.message}`);
  if (res.status !== 0) fail(`${cmd} ${argv.join(' ')} 失败（退出码 ${res.status}）`);
  const out = fs.readFileSync(tmp, 'utf8').trim();
  fs.rmSync(tmp, { force: true });
  return out;
}

// 只关心退出码
function succeeds(cmd, argv, cwd = ROOT) {
  const res = spawnSync(cmd, argv, { stdio: 'ignore', cwd, env: process.env });
  return !res.error && res.status === 0;
}

// 读输出但失败不退出（探测类信息）
function tryCapture(cmd, argv, cwd = ROOT) {
  const tmp = path.join(os.tmpdir(), `ai-rag-try-${Date.now()}-${Math.random().toString(16).slice(2)}.out`);
  const fd = fs.openSync(tmp, 'w');
  const res = spawnSync(cmd, argv, { stdio: ['ignore', fd, 'ignore'], cwd, env: process.env });
  fs.closeSync(fd);
  const out = res.error || res.status !== 0 ? '' : fs.readFileSync(tmp, 'utf8').trim();
  fs.rmSync(tmp, { force: true });
  return out;
}

// Windows 上 esbuild 会在 %TEMP% 里写临时文件再删除，某些环境下删除会被拒绝
// （Access is denied），把 TEMP 指到工作区目录可以稳定绕过。
const buildTemp = path.join(ROOT, '.tmp', 'build-temp');
fs.mkdirSync(buildTemp, { recursive: true });

function runNpm(script, cwd) {
  const env = { ...process.env };
  if (isWin) {
    env.TEMP = buildTemp;
    env.TMP = buildTemp;
  }
  const res = spawnSync(npmCmd, [...npmPrefix, 'run', script], { stdio: 'inherit', cwd, env });
  if (res.error) fail(`${npmCmd} 无法执行: ${res.error.message}`);
  if (res.status !== 0) fail(`npm run ${script} 失败（退出码 ${res.status}）`);
}

function countFiles(dir, filter) {
  let n = 0;
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (!filter || filter(e.name)) n += 1;
    }
  };
  walk(dir);
  return n;
}

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// 用文件句柄作为 stdin，一次性把内容喂给远端命令
function sshWithStdin(remoteCommand, localFile) {
  const fd = fs.openSync(localFile, 'r');
  const res = spawnSync('ssh', [target, remoteCommand], {
    stdio: [fd, 'inherit', 'inherit'],
    env: process.env,
  });
  fs.closeSync(fd);
  if (res.error) fail(`ssh 无法执行: ${res.error.message}`);
  return res.status;
}

if (!target) fail('缺少 DEPLOY_TARGET，例如 DEPLOY_TARGET=root@110.41.80.10');

// ---------- 回滚 ----------
if (rollback) {
  say(`回滚 ${deployDir}（单条 SSH 连接）`);
  const code = sshWithStdin(`cat > /tmp/ai-rag-remote.sh && bash /tmp/ai-rag-remote.sh --rollback`, path.join(ROOT, 'deploy', 'remote.sh'));
  if (code !== 0) fail(`回滚失败（退出码 ${code}）`);
  say('回滚完成');
  process.exit(0);
}

// ---------- 1. 仓库状态 ----------
say('1/6 检查本地仓库状态');
const commit = capture('git', ['rev-parse', 'HEAD']);
const subject = capture('git', ['log', '-1', '--pretty=%s']);
const dirty = capture('git', ['status', '--porcelain', '--untracked-files=no']);
if (dirty && !force) {
  console.error(dirty);
  fail('工作区有未提交改动。提交后再部署，或加 --force 强行继续（产物将无法追溯到 commit）');
}
console.log(`  commit: ${commit}`);
console.log(`  subject: ${subject}`);

// ---------- 2. 构建 ----------
if (skipBuild) {
  say('2/6 跳过构建（--skip-build）');
} else {
  say('2/6 本地构建后端');
  runNpm('build', path.join(ROOT, 'nestjs'));
  say('2/6 本地构建前端');
  runNpm('build', path.join(ROOT, 'frontend'));
}

// ---------- 3. 打包产物 ----------
say('3/6 生成 manifest 并打包产物');
const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rag-artifact-'));
const copyInto = (src, dest) => {
  if (!fs.existsSync(src)) fail(`构建产物缺失: ${src}`);
  if (fs.statSync(src).isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    return;
  }
  fs.mkdirSync(dest, { recursive: true });
  // Node 的 fs.cpSync 在部分 Windows 环境下会直接让进程崩溃
  // （0xC0000409 STATUS_STACK_BUFFER_OVERRUN），改用系统自带复制工具。
  if (isWin) {
    const res = spawnSync('robocopy', [src, dest, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1'], { stdio: 'inherit' });
    if (res.error) fail(`robocopy 无法执行: ${res.error.message}`);
    if (res.status > 7) fail(`robocopy 复制失败（退出码 ${res.status}）`);
  } else {
    run('cp', ['-a', `${src}/.`, dest]);
  }
};
copyInto(path.join(ROOT, 'nestjs', 'dist'), path.join(staging, 'nestjs', 'dist'));
copyInto(path.join(ROOT, 'frontend', 'dist'), path.join(staging, 'frontend', 'dist'));
copyInto(path.join(ROOT, 'nestjs', 'scripts', 'upgrade-schema.cjs'), path.join(staging, 'nestjs', 'scripts', 'upgrade-schema.cjs'));

const manifest = {
  commit,
  commitSubject: subject,
  builtAt: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  lockHash: sha256(path.join(ROOT, 'nestjs', 'package-lock.json')),
  artifacts: {
    nestjsDist: countFiles(path.join(staging, 'nestjs', 'dist'), (n) => n.endsWith('.js')),
    frontendAssets: countFiles(path.join(staging, 'frontend', 'dist')),
  },
};
fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`  后端 js: ${manifest.artifacts.nestjsDist}，前端文件: ${manifest.artifacts.frontendAssets}`);

const artifact = path.join(os.tmpdir(), `ai-rag-artifact-${Date.now()}.tar.gz`);
// 显式列出成员，避免归档里出现 "./" 前缀（服务器端按精确路径校验）
run('tar', ['-czf', artifact, '-C', staging, 'manifest.json', 'nestjs', 'frontend']);
console.log(`  产物: ${(fs.statSync(artifact).size / 1024 / 1024).toFixed(1)} MB`);
fs.rmSync(staging, { recursive: true, force: true });

// ---------- 3.5 提交包（服务器访问 GitHub 不稳定时的兜底） ----------
say('3/6 生成提交包');
let baseCommit = tryCapture('ssh', [target, `git -C ${deployDir} rev-parse HEAD`]);
if (!baseCommit && fs.existsSync(STATE_FILE)) {
  try {
    baseCommit = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).lastCommit || '';
    if (baseCommit) console.log(`  无法读取服务器 HEAD，改用本地记录的 ${baseCommit.slice(0, 8)}`);
  } catch {
    baseCommit = '';
  }
}
const bundle = path.join(os.tmpdir(), `ai-rag-repo-${Date.now()}.bundle`);
// 注意顺序：必须是 `HEAD --not <sha>`；写成 `--not <sha> HEAD` 会把 HEAD 也排除掉，
// git 会报 "Refusing to create empty bundle"。
const bundleArgs = ['bundle', 'create', bundle, 'HEAD'];
if (baseCommit && succeeds('git', ['merge-base', '--is-ancestor', baseCommit, commit])) {
  bundleArgs.push('--not', baseCommit);
  console.log(`  增量包：基于 ${baseCommit.slice(0, 8)}`);
} else {
  console.log('  全量包（缺少共同祖先）');
}
run('git', bundleArgs);
console.log(`  提交包: ${(fs.statSync(bundle).size / 1024).toFixed(1)} KB`);

// ---------- 4. 组装传输包 ----------
say('4/6 组装传输包');
const payloadStage = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-rag-payload-'));
fs.copyFileSync(path.join(ROOT, 'deploy', 'remote.sh'), path.join(payloadStage, 'remote.sh'));
fs.copyFileSync(artifact, path.join(payloadStage, 'artifact.tar.gz'));
fs.copyFileSync(bundle, path.join(payloadStage, 'repo.bundle'));
const payload = path.join(os.tmpdir(), `ai-rag-payload-${Date.now()}.tar.gz`);
run('tar', ['-czf', payload, '-C', payloadStage, 'remote.sh', 'artifact.tar.gz', 'repo.bundle']);
console.log(`  传输包: ${(fs.statSync(payload).size / 1024 / 1024).toFixed(1)} MB`);
fs.rmSync(payloadStage, { recursive: true, force: true });
fs.rmSync(artifact, { force: true });
fs.rmSync(bundle, { force: true });

// ---------- 5. 一条 SSH 完成上传与部署 ----------
say('5/6 上传并部署（单条 SSH 连接，服务器不编译）');
const remoteCommand = [
  `rm -rf ${REMOTE_DIR}`,
  `mkdir -p ${REMOTE_DIR}`,
  `tar -xzf - -C ${REMOTE_DIR}`,
  `bash ${REMOTE_SCRIPT} ${REMOTE_DIR}/artifact.tar.gz ${REMOTE_DIR}/repo.bundle`,
].join(' && ');
const code = sshWithStdin(remoteCommand, payload);
fs.rmSync(payload, { force: true });
if (code !== 0) fail(`远程部署失败（退出码 ${code}）`);

// ---------- 6. 记录状态 ----------
fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
fs.writeFileSync(STATE_FILE, JSON.stringify({ lastCommit: commit, deployedAt: new Date().toISOString() }, null, 2));
say(`6/6 完成: ${commit.slice(0, 8)} ${subject}`);
