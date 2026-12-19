# 自动登录与双令牌无感刷新实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为登录模块增加 1 天/7 天自动登录，并用访问令牌 + 轮换刷新令牌实现所有请求链路的无感续期。

**Architecture:** NestJS 新增服务端会话仓储（MySQL/内存共用 Store 抽象），登录、注册、刷新签发短期访问 JWT 并通过 HttpOnly Cookie 保存不透明刷新令牌；全局守卫同时校验会话。Vue 前端新增只存内存的会话层，统一驱动 Axios、流式 fetch、普通 fetch 和 PDF.js Range 请求，在 401 时单飞刷新并重试一次。

**Tech Stack:** NestJS 12、TypeScript 5.9、TypeORM、Jest/Supertest、Vue 3、Axios、PDF.js、Node test、Playwright。

**Spec:** `docs/superpowers/specs/2026-12-19-auto-login-dual-token-design.md`

## Global Constraints

- 只保留“自动登录”，不保存密码；不勾选 1 天，勾选 7 天，均为登录时刻起的绝对期限。
- 访问令牌 15 分钟、仅内存；刷新令牌仅 HttpOnly Cookie，不进入响应体或 Web Storage。
- Cookie：`islet_refresh; HttpOnly; SameSite=Strict; Path=/api/auth; Max-Age=...`，`Secure` 由 `AUTH_COOKIE_SECURE` 严格布尔控制，默认 false。
- 用户要求：只改工作区，不提交任何代码到 git。

## Review Focus

- 并发 401、多个标签页同时刷新、刷新返回 401 与网络失败的差异。
- 刷新响应丢失后旧 Cookie 重放必须撤销会话，不能重新签发。
- 退出请求失败后重启不得被残留 HttpOnly Cookie 自动恢复。
- SSE 已开始读取后不得重放；PDF Range 请求刷新后只重试原区间。
- 旧格式 JWT、被撤销或过期会话的访问令牌必须立即失效。

### Task 1: 后端会话模型、令牌与 Cookie

**Files:** Create `nestjs/src/modules/auth/entities/auth-session.entity.ts`, `auth-session.service.ts`, `auth-tokens.ts`, `auth-cookie.ts`; modify `auth.service.ts`, `auth.controller.ts`, `auth.guard.ts`, `auth.module.ts`, `dto/credentials.dto.ts`, `persistence/store.ts`, `persistence/data-source.ts`, `config/configuration.ts`, `scripts/upgrade-schema.cjs`, `.env.example`; add migration `persistence/migrations/1795305600000-auth-sessions.ts`.

**Interfaces:** `AuthSessionService` exposes create/findActive/rotate/revokeIfMatches/revokeOthers over `Store`; `AuthService.login(username,password,autoLogin=false)` and `register` return `{token,username,refreshToken,refreshMaxAgeMs}` internally; controller strips refresh token into `Set-Cookie`. `AuthRequest` gains `sessionId`.

- [ ] Add failing auth tests for cookie lifetimes/attributes, refresh rotation/replay, logout, password change, revoked access, memory concurrency.
- [ ] Implement entity/migration/repository and auth endpoints; register migration in both startup paths.
- [ ] Run focused Jest tests and backend build.

### Task 2: 前端会话层与请求接入

**Files:** Create `frontend/src/utils/auth-session.ts`, `frontend/src/utils/auth-retry.ts` (or cohesive submodules), tests under `frontend/test/`; modify `utils/request.ts`, `api/chat.ts`, `api/auth.ts`, `app/App.vue`, `features/landing/LoginLanding.vue`, `features/account/ChangePasswordDialog.vue`, `features/reader/PdfReader.vue` and a PDF Range transport helper.

**Interfaces:** session module exports reactive `authState`, `initializeAuth`, `loginWithPassword`, `registerAccount`, `logoutSession`, `getAccessToken`, `refreshAccessToken`, `authenticatedFetch`, `handleAuthFailure`; retry helpers accept injectable fetch/refresh for unit tests.

- [ ] Add failing Node tests for single-flight refresh, retry-once, expiry vs network failure, pending logout, legacy token cleanup.
- [ ] Implement session module and wire all request paths; preserve SSE no-replay-after-body and PDF cancel/progress.
- [ ] Add failing Playwright coverage for checkbox payload/copy and refresh-based auth bootstrap; update existing test fixtures away from injected `localStorage.token`.
- [ ] Run frontend unit tests, build, and focused browser tests.

### Task 3: 回归与审查

- [ ] Run full frontend/backend unit suites and builds; run available browser auth/reader tests.
- [ ] Review diff against spec, fix findings with tests, report unrun checks honestly; do not git commit.
