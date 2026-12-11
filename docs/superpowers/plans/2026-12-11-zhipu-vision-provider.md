# 智谱视觉接入与视觉模型切换 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让模型设置支持「智谱 BigModel」协议（个人与全站默认都可选），并解除 `Qwen/Qwen3-VL-8B-Instruct` 被误发 `enable_thinking` 导致的 400，使视觉模型可以从 70 秒的 `Qwen3.5-4B` 换成 2 秒的 `Qwen3-VL-8B-Instruct`。

**Architecture:** 新增一个 provider 枚举值 `zhipu`，复用现有的「用户级/全站级绑定 + 加密 Key」机制，不做多套配置并存。把 `enable_thinking` 的判定从散落的正则收敛成 `model-runtime.ts` 里的一个具名函数，视觉调用与连接探测共用。

**Tech Stack:** NestJS 12 + TypeORM + Jest 30（`nestjs/`）；Vue 3 + Element Plus + Playwright（`frontend/`）。

**Spec:** `docs/superpowers/specs/2026-12-11-zhipu-vision-provider-design.md`

## Global Constraints

- provider 取值必须精确为 `zhipu`；智谱 Base URL 必须精确为 `https://open.bigmodel.cn/api/paas/v4`。
- `Qwen/Qwen3-VL-*` 一律不得携带 `enable_thinking`；`Qwen/Qwen3.5-*`、`Qwen3.6-*`、`Qwen3.8-*` 仍必须携带。
- 全站默认的域名白名单必须继续拒绝 `https://open.bigmodel.cn.evil.test/v1`、`http://open.bigmodel.cn/...`、带端口或查询串的地址。
- 不新增依赖；不改数据库表结构。
- 后端测试命令：`cd nestjs && npm test -- <pattern>`；前端构建：`cd frontend && npm run build`。

## Review Focus

1. **智谱 Base URL 带尾斜杠** — `https://open.bigmodel.cn/api/paas/v4/` 必须存成不带尾斜杠的形式，否则 OpenAI SDK 会拼出 `//chat/completions`。粘成完整 `/chat/completions` 的情况仍只靠输入框提示拦（与现有百炼、硅基一致，本次不扩大范围）。
2. **全站默认保存伪造域名** — `https://open.bigmodel.cn.evil.test/v1` 必须被拒，不能因为加了白名单而放松精确匹配。
3. **现有 Qwen3.5 / Qwen3.8 绑定** — 收窄正则后，硅基流动 `Qwen/Qwen3.5-4B` 与百炼 `qwen3.8-max-0902` 仍必须收到 `enable_thinking:false`，否则等于悄悄改了线上对话行为。
4. **切换协议时 Key 留空** — 从硅基流动切到智谱、baseUrl 已变，此时留空 Key 必须报「请填写对应的 API Key」，绝不能复用上一个供应商的 Key。
5. **`glm-4v-flash` 的 1024 token 上限** — 该模型 `max_tokens` 只接受 `[1,1024]`，若 `VISION_OUTPUT_TOKENS` 仍是 8192，应是一次明确的 400，而不是重试到任务超时。

---

### Task 1: 收敛思考开关判定，解锁 Qwen3-VL

**Files:**
- Modify: `nestjs/src/modules/model-settings/runtime/model-runtime.ts`（在 `isDashscopeDeepseekFlash` 附近新增导出函数）
- Modify: `nestjs/src/modules/llm/llm.service.ts:62-70`
- Modify: `nestjs/src/modules/model-settings/model-probe.ts:110-112`
- Test: `nestjs/test/model-probe.spec.ts`

**Interfaces:**
- Produces: `export function supportsThinkingSwitch(model: string): boolean`，位于 `nestjs/src/modules/model-settings/runtime/model-runtime.ts`。
- Consumes: 无。

- [ ] **Step 1: 写失败测试**

在 `nestjs/test/model-probe.spec.ts` 第 3 行的 import 之后补一行
`import { supportsThinkingSwitch } from "../src/modules/model-settings/runtime/model-runtime";`，
然后在文件末尾追加：

```ts
test.each([
  ["Qwen/Qwen3.5-4B", true],
  ["Qwen/Qwen3.6-27B", true],
  ["Qwen/Qwen3.8-27B", true],
  ["qwen3.8-max-0902", true],
  ["Qwen/Qwen3-VL-8B-Instruct", false],
  ["Qwen/Qwen3-Omni-30B-A3B-Instruct", false],
  ["glm-4.6v-flash", false],
])("supportsThinkingSwitch(%s) === %s", (model, expected) => {
  expect(supportsThinkingSwitch(model)).toBe(expected);
});

test("vision probes never send the thinking switch to Qwen3-VL routes", async () => {
  const fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ choices: [{ message: { content: "blue" } }] }));
  await probeModel("vision", {
    ...siliconFlow,
    provider: "openai-compatible",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "Qwen/Qwen3-VL-8B-Instruct",
  });
  expect(JSON.parse(fetchMock.mock.calls[0]![1]?.body as string)).not.toHaveProperty(
    "enable_thinking",
  );
  await probeModel("vision", { ...siliconFlow, model: "Qwen/Qwen3.5-4B" });
  expect(JSON.parse(fetchMock.mock.calls[1]![1]?.body as string)).toMatchObject({
    enable_thinking: false,
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd nestjs && npm test -- model-probe.spec`
Expected: FAIL — `supportsThinkingSwitch is not a function`（或导入报错）。

- [ ] **Step 3: 实现 `supportsThinkingSwitch` 并替换两处正则**

在 `nestjs/src/modules/model-settings/runtime/model-runtime.ts` 的 `isDashscopeDeepseekFlash` 之后新增：

```ts
/** Qwen3-VL / Qwen3-Omni 等路由不接受 enable_thinking，发送即 400。 */
export function supportsThinkingSwitch(model: string) {
  return /(?:^|\/)qwen3\.(?:5|6|8)/i.test(model);
}
```

`nestjs/src/modules/llm/llm.service.ts:62`：把 `/^qwen/i.test(model)` 换成 `supportsThinkingSwitch(model)`（并在文件顶部的 `model-runtime` 导入里加上该名字）。

`nestjs/src/modules/model-settings/model-probe.ts:110`：把 `/^qwen/i.test(model)` 换成 `supportsThinkingSwitch(model)`，同样补导入。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd nestjs && npm test -- model-probe.spec`
Expected: PASS（含新增 8 个用例）。

- [ ] **Step 5: 跑相关回归**

Run: `cd nestjs && npm test -- llm.spec model-routing.spec`
Expected: PASS。若有失败，检查是否把 kimi / deepseek 的既有断言改坏了——这两条路由不经过 `supportsThinkingSwitch`，不应受影响。

- [ ] **Step 6: 提交**

```bash
git add nestjs/src/modules/model-settings/runtime/model-runtime.ts \
        nestjs/src/modules/llm/llm.service.ts \
        nestjs/src/modules/model-settings/model-probe.ts \
        nestjs/test/model-probe.spec.ts
git commit -m "fix: 视觉路由不再向 Qwen3-VL 发送 enable_thinking"
```

---

### Task 2: provider 枚举加入 zhipu（个人设置可保存）

**Files:**
- Modify: `nestjs/src/modules/model-settings/runtime/model-runtime.ts:8`
- Modify: `nestjs/src/modules/model-settings/model-settings.service.ts:114`
- Modify: `frontend/src/api/model-settings.ts:4`
- Test: `nestjs/test/model-settings.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `supportsThinkingSwitch`（本任务不使用，仅顺序依赖）。
- Produces: `ModelProvider` 联合类型新增 `"zhipu"`；后端 `validateBinding` 接受 `provider: "zhipu"`。

- [ ] **Step 1: 写失败测试**

在 `nestjs/test/model-settings.spec.ts` 末尾追加（沿用文件内已有的 `custom` 夹具与 `settings` 实例）：

```ts
test("accepts the zhipu provider for a personal vision binding", async () => {
  const saved = await settings.save(1, "vision", {
    provider: "zhipu",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4.6v-flash",
    apiKey: "zhipu-test-key",
  });
  expect(saved.provider).toBe("zhipu");
  expect(saved.baseUrl).toBe("https://open.bigmodel.cn/api/paas/v4");
  expect(saved.hasApiKey).toBe(true);
});

test("normalizes a trailing slash on the zhipu base URL", async () => {
  const saved = await settings.save(1, "vision", {
    provider: "zhipu",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4/",
    model: "glm-4.6v-flash",
    apiKey: "zhipu-test-key",
  });
  expect(saved.baseUrl).toBe("https://open.bigmodel.cn/api/paas/v4");
});

test("changing the base URL still requires a new API key", async () => {
  await settings.save(1, "vision", {
    provider: "siliconflow",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen3-VL-8B-Instruct",
    apiKey: "siliconflow-test-key",
  });
  await expect(
    settings.save(1, "vision", {
      provider: "zhipu",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      model: "glm-4.6v-flash",
    }),
  ).rejects.toThrow("请填写对应的 API Key");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd nestjs && npm test -- model-settings.spec`
Expected: FAIL — `请选择有效的模型接口协议`。

- [ ] **Step 3: 加枚举值**

`nestjs/src/modules/model-settings/runtime/model-runtime.ts:8`：

```ts
export type ModelProvider = "local" | "dashscope" | "siliconflow" | "openai-compatible" | "zhipu";
```

`nestjs/src/modules/model-settings/model-settings.service.ts:114`：

```ts
!["dashscope", "siliconflow", "openai-compatible", "zhipu"].includes(input.provider) ||
```

`frontend/src/api/model-settings.ts:4` 同步加 `| "zhipu"`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd nestjs && npm test -- model-settings.spec`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add nestjs/src/modules/model-settings/runtime/model-runtime.ts \
        nestjs/src/modules/model-settings/model-settings.service.ts \
        frontend/src/api/model-settings.ts \
        nestjs/test/model-settings.spec.ts
git commit -m "feat: 模型设置支持智谱协议"
```

---

### Task 3: 全站默认允许 open.bigmodel.cn

**Files:**
- Modify: `nestjs/src/modules/model-settings/model-probe.ts:5-29`
- Test: `nestjs/test/model-probe.spec.ts`

**Interfaces:**
- Consumes: Task 2 的 `"zhipu"` 枚举值。
- Produces: `assertSystemModelUrl` 接受 `https://open.bigmodel.cn/...`。

- [ ] **Step 1: 写失败测试**

在 `nestjs/test/model-probe.spec.ts` 的「only known public HTTPS model endpoints」用例里追加：

```ts
expect(() => assertSystemModelUrl("https://open.bigmodel.cn/api/paas/v4")).not.toThrow();
for (const address of [
  "https://open.bigmodel.cn.evil.test/api/paas/v4",
  "http://open.bigmodel.cn/api/paas/v4",
  "https://open.bigmodel.cn:8443/api/paas/v4",
  "https://open.bigmodel.cn/api/paas/v4?key=test",
]) {
  expect(() => assertSystemModelUrl(address)).toThrow();
}
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd nestjs && npm test -- model-probe.spec`
Expected: FAIL — 第一个 `not.toThrow()` 抛错。

- [ ] **Step 3: 加白名单并更新文案**

`nestjs/src/modules/model-settings/model-probe.ts:5` 的 `PROVIDER_HOSTS` 加入 `"open.bigmodel.cn"`；
第 28 行文案改为：

```ts
throw new ApiError(400, "全站模型须使用百炼、硅基流动、DeepSeek、OpenAI 或智谱的 HTTPS 接口地址");
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd nestjs && npm test -- model-probe.spec`
Expected: PASS（伪造域名四条仍抛错）。

- [ ] **Step 5: 提交**

```bash
git add nestjs/src/modules/model-settings/model-probe.ts nestjs/test/model-probe.spec.ts
git commit -m "feat: 全站默认模型允许智谱接口地址"
```

---

### Task 4: 设置页增加「智谱 BigModel」选项

**Files:**
- Modify: `frontend/src/features/settings/ModelSettingsDialog.vue:61-67`（下拉）、`:83`（全站提示文案）、`:412-421`（`chooseProvider`）
- Test: `frontend/test/browser/model-settings.spec.ts`

**Interfaces:**
- Consumes: Task 2 的前端 `ModelProvider` 类型。
- Produces: 无（纯 UI）。

- [ ] **Step 1: 写失败测试**

在 `frontend/test/browser/model-settings.spec.ts` 末尾追加：

```ts
test("vision settings offer Zhipu and fill its base URL", async ({ page }) => {
  await fixture(page);
  await page.goto("/");
  await page.getByRole("button", { name: "账户设置" }).click();
  await page.getByRole("menuitem", { name: "模型设置" }).click();
  const dialog = page.getByRole("dialog", { name: "模型设置", exact: true });
  await dialog.getByRole("tab", { name: "图片理解", exact: true }).click();
  await dialog.getByLabel("接口协议").click();
  await page.getByRole("option", { name: "智谱 BigModel", exact: true }).click();
  await expect(dialog.getByLabel("API 地址")).toHaveValue("https://open.bigmodel.cn/api/paas/v4");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx playwright test test/browser/model-settings.spec.ts -g "Zhipu"`
Expected: FAIL — 找不到「智谱 BigModel」选项。

- [ ] **Step 3: 加下拉项、自动填充、文案**

`ModelSettingsDialog.vue` 第 62 行后插入：

```html
<el-option label="智谱 BigModel" value="zhipu" />
```

`:412` 的 `chooseProvider` 增加分支：

```ts
else if (draft.provider === "zhipu") draft.baseUrl = "https://open.bigmodel.cn/api/paas/v4";
```

第 83 行文案改为：

```html
全站默认支持百炼、硅基流动、智谱、DeepSeek 和 OpenAI 的 HTTPS 接口地址。
```

- [ ] **Step 4: 跑测试与构建**

Run: `cd frontend && npx playwright test test/browser/model-settings.spec.ts`
Run: `cd frontend && npm run build`
Expected: 两个命令都通过（`vue-tsc` 不因新增枚举值报错）。

- [ ] **Step 5: 提交**

```bash
git add frontend/src/features/settings/ModelSettingsDialog.vue \
        frontend/test/browser/model-settings.spec.ts
git commit -m "feat: 模型设置增加智谱选项并自动填充地址"
```

---

### Task 5: 切到 Qwen3-VL-8B 并重建失败文档

**Files:** 无代码改动。

**Interfaces:**
- Consumes: Task 1-4 的产物。
- Produces: document 43 重新索引成功。

- [ ] **Step 1: 改视觉绑定**

模型设置 → 图片理解 → 协议「硅基流动」，模型填 `Qwen/Qwen3-VL-8B-Instruct`，Key 留空保持原 Key，保存。

- [ ] **Step 2: 可选加固超时**

在 `nestjs/.env` 加 `VISION_REQUEST_TIMEOUT_MS=150000`（8B 实测 2-5 秒，此步只为兜底）。

- [ ] **Step 3: 重启 API 与 worker**

Run: `cd nestjs && npm run build`，然后重启 `npm run start:dev` 与 `npm run start:worker:dev`。

- [ ] **Step 4: 重建失败文档**

Run: `POST /api/documents/43/reindex`（用登录态调用）。

- [ ] **Step 5: 验证**

Run: `cd nestjs && node .tmp/diag-jobs.cjs`
Expected: `processing_tasks` 出现新任务且 `status=completed`；`document_files.id=43` 的 `status=ready`。
若仍失败，先看错误里是否出现 `enable_thinking`（说明 Task 1 没生效）或 `max_tokens`（说明智谱分支的 1024 上限问题）。
