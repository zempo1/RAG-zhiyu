import { test, expect, type Page } from "@playwright/test";
import { useTestSession } from "./auth-fixture";

const names = {
  chat: "对话",
  agent: "Agent",
  vision: "图片理解",
  queryPlan: "查询规划",
  embedding: "向量化",
  rerank: "重排",
};
async function fixture(page: Page, legacy = false, admin = false) {
  let settings = Object.entries(names).map(([role]) => ({
    role,
    provider: role === "rerank" ? "dashscope" : "openai-compatible",
    model: role === "embedding" ? "old-embedding" : "old-model",
    baseUrl: "https://old.example/v1",
    hasApiKey: true,
    source: "system",
    ...(role === "embedding" ? { dimensions: 1024, sendDimensions: true } : {}),
  }));
  const writes: { role: string; body: any }[] = [];
  let globalSettings = settings.map((item) => ({
    ...item,
    hasOverride: item.role === "chat",
    fallbackModel: item.model,
    model: item.role === "chat" ? "site-chat" : item.model,
    source: item.role === "chat" ? "global" : "system",
  }));
  const probes: { role: string; body: any }[] = [];
  const globalWrites: { role: string; body: any }[] = [];
  const adminRoot = "/api/admin/model-settings";
  let failSave = false;
  let leakedHeader = false;
  await page.addInitScript(
    ({ legacy }) => {
      localStorage.setItem("username", "测试账号");
      if (legacy) localStorage.setItem("user_api_key", "old-browser-secret");
    },
    { legacy },
  );
  await useTestSession(page);
  await page.route("**/api/**", async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (!url.pathname.startsWith("/api/")) return route.continue();
    if (req.headers()["x-api-key"]) leakedHeader = true;
    if (url.pathname === adminRoot || url.pathname.startsWith(adminRoot + "/")) {
      if (!admin) return route.fulfill({ status: 403, json: { message: "仅限管理员" } });
      if (url.pathname === adminRoot) return route.fulfill({ json: { data: globalSettings } });
      const [role, action] = url.pathname.slice(adminRoot.length + 1).split("/");
      if (action === "test") {
        const body = req.postDataJSON();
        probes.push({ role, body });
        if (body.model === "unavailable")
          return route.fulfill({ status: 400, json: { message: "供应商配额不足" } });
        return route.fulfill({ json: { data: { success: true } } });
      }
      if (req.method() === "DELETE") {
        globalSettings = globalSettings.map((item) =>
          item.role === role ? { ...item, model: item.fallbackModel, hasOverride: false } : item,
        );
      } else {
        globalWrites.push({ role, body: req.postDataJSON() });
        globalSettings = globalSettings.map((item) =>
          item.role === role
            ? { ...item, ...req.postDataJSON(), apiKey: undefined, hasOverride: true }
            : item,
        );
      }
      return route.fulfill({ json: { data: globalSettings.find((item) => item.role === role) } });
    }
    if (url.pathname === "/api/model-settings")
      return route.fulfill({ json: { code: 200, data: settings } });
    if (url.pathname.startsWith("/api/model-settings/")) {
      const role = url.pathname.split("/").at(-1)!;
      if (req.method() === "DELETE") {
        settings = settings.map((s) =>
          s.role === role
            ? { ...s, source: "system", model: "old-model", baseUrl: "https://old.example/v1" }
            : s,
        );
        return route.fulfill({ json: { data: settings.find((s) => s.role === role) } });
      }
      writes.push({ role, body: req.postDataJSON() });
      if (failSave) return route.fulfill({ status: 400, json: { message: "API 地址配置有误" } });
      settings = settings.map((s) =>
        s.role === role
          ? { ...s, ...req.postDataJSON(), apiKey: undefined, source: "custom", hasApiKey: true }
          : s,
      );
      return route.fulfill({ json: { data: settings.find((s) => s.role === role) } });
    }
    if (url.pathname === "/api/knowledge-bases")
      return route.fulfill({ json: { data: [{ id: 1, name: "默认知识库", isDefault: 1 }] } });
    if (url.pathname.includes("/documents"))
      return route.fulfill({ json: { data: { items: [], total: 0 } } });
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/");
  return {
    writes,
    probes,
    globalWrites,
    setFail: (value: boolean) => {
      failSave = value;
    },
    hasLeakedHeader: () => leakedHeader,
  };
}

test("saves SiliconFlow BGE-M3 per account and reloads without showing the stored key", async ({
  page,
}) => {
  const state = await fixture(page);
  await page.getByRole("button", { name: "账户设置" }).click();
  await page.getByRole("menuitem", { name: "模型设置" }).click();
  const dialog = page.getByRole("dialog", { name: "模型设置", exact: true });
  await expect(dialog.getByRole("tab", { name: "全站默认" })).toHaveCount(0);
  await dialog.getByRole("tab", { name: "向量化", exact: true }).click();
  await dialog.getByLabel("接口协议", { exact: true }).press("ArrowDown");
  await page.getByRole("option", { name: "硅基流动", exact: true }).click();
  await dialog.getByLabel("模型名称", { exact: true }).fill("BAAI/bge-m3");
  await expect(dialog.getByLabel("API 地址", { exact: true })).toHaveValue(
    "https://api.siliconflow.cn/v1",
  );
  await dialog.getByLabel("API Key", { exact: true }).fill("new-silicon-key");
  await expect(dialog.getByLabel("发送 dimensions", { exact: true })).not.toBeChecked();
  await dialog.getByRole("button", { name: "保存当前配置", exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]).toMatchObject({
    role: "embedding",
    body: {
      model: "BAAI/bge-m3",
      provider: "siliconflow",
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKey: "new-silicon-key",
      dimensions: 1024,
      sendDimensions: false,
    },
  });
  await expect(dialog.getByLabel("API Key", { exact: true })).toHaveValue("");
  await expect(dialog).toContainText("需手动重建索引");
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await page.reload();
  await page.getByRole("button", { name: "账户设置" }).click();
  await page.getByRole("menuitem", { name: "模型设置" }).click();
  await dialog.getByRole("tab", { name: "向量化", exact: true }).click();
  await expect(dialog.getByLabel("模型名称", { exact: true })).toHaveValue("BAAI/bge-m3");
  await expect(dialog.getByLabel("API Key", { exact: true })).toHaveValue("");
  await page.screenshot({ path: "test-results/model-settings-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog.getByRole("button", { name: "保存当前配置", exact: true })).toBeInViewport();
  await page.screenshot({ path: "test-results/model-settings-mobile.png" });
});

test("管理员可独立测试、保存和恢复全站默认模型", async ({ page }) => {
  const state = await fixture(page, false, true);
  await page.getByRole("button", { name: "账户设置" }).click();
  await page.getByRole("menuitem", { name: "模型设置" }).click();
  const dialog = page.getByRole("dialog", { name: "模型设置", exact: true });
  const model = dialog.getByLabel("模型名称", { exact: true });
  await expect(model).toHaveValue("old-model");
  await dialog.getByRole("tab", { name: "全站默认", exact: true }).click();
  await expect(model).toHaveValue("site-chat");
  await model.fill("unavailable");
  await dialog.getByRole("button", { name: "测试连接" }).click();
  await expect(dialog).toContainText("供应商配额不足");
  expect(state.globalWrites).toHaveLength(0);
  await model.fill("deepseek-v4.1-flash");
  await dialog.getByRole("button", { name: "测试连接" }).click();
  await expect(dialog.getByRole("status")).toContainText("连接测试通过");
  expect(state.probes).toHaveLength(2);
  await dialog.getByRole("button", { name: "保存当前配置" }).click();
  await expect.poll(() => state.globalWrites.length).toBe(1);
  expect(state.globalWrites[0]).toMatchObject({
    role: "chat",
    body: { model: "deepseek-v4.1-flash" },
  });
  expect(state.writes).toHaveLength(0);
  await dialog.getByRole("button", { name: "恢复默认", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "恢复默认", exact: true })).toContainText("old-model");
  await page.getByRole("button", { name: "确认恢复", exact: true }).click();
  await expect(model).toHaveValue("old-model");
  await dialog.getByRole("tab", { name: "个人设置", exact: true }).click();
  await expect(model).toHaveValue("old-model");
  await dialog.getByRole("tab", { name: "全站默认", exact: true }).click();
  await dialog.getByRole("tab", { name: "向量化", exact: true }).click();
  await model.fill("new-embedding");
  await dialog.getByRole("button", { name: "保存当前配置" }).click();
  const confirm = page.getByRole("dialog", { name: "更换全站向量模型" });
  await expect(confirm).toContainText("可能需要手动重建索引");
  await confirm.getByRole("button", { name: "取消", exact: true }).click();
  expect(state.globalWrites).toHaveLength(1);
  await dialog.getByRole("button", { name: "保存当前配置" }).click();
  await confirm.getByRole("button", { name: "确认更换" }).click();
  await expect.poll(() => state.globalWrites.length).toBe(2);
  expect(state.globalWrites[1]).toMatchObject({
    role: "embedding",
    body: { model: "new-embedding", confirmEmbeddingChange: true },
  });
});

test("requires a key for a new endpoint, preserves drafts on failure and restores the default", async ({
  page,
}) => {
  const state = await fixture(page);
  await page.getByRole("button", { name: "账户设置" }).click();
  await page.getByRole("menuitem", { name: "模型设置" }).click();
  const dialog = page.getByRole("dialog", { name: "模型设置", exact: true });
  await dialog.getByLabel("API 地址", { exact: true }).fill("https://new.example/v1");
  await dialog.getByRole("button", { name: "保存当前配置", exact: true }).click();
  await expect(dialog).toContainText("修改 API 地址时请填写对应的 Key");
  expect(state.writes).toHaveLength(0);
  await dialog.getByLabel("API Key", { exact: true }).fill("replacement-key");
  state.setFail(true);
  await dialog.getByRole("button", { name: "保存当前配置", exact: true }).click();
  await expect(dialog).toContainText("API 地址配置有误");
  await expect(dialog.getByLabel("API Key", { exact: true })).toHaveValue("replacement-key");
  state.setFail(false);
  await dialog.getByRole("button", { name: "恢复服务端默认", exact: true }).click();
  await expect(dialog.getByLabel("API 地址", { exact: true })).toHaveValue(
    "https://old.example/v1",
  );
  await expect(dialog.getByLabel("API Key", { exact: true })).toHaveValue("");
});

test("imports a legacy key only on explicit action and stops injecting it into all requests", async ({
  page,
}) => {
  const state = await fixture(page, true);
  await page.getByRole("button", { name: "账户设置" }).click();
  await page.getByRole("menuitem", { name: "模型设置" }).click();
  const dialog = page.getByRole("dialog", { name: "模型设置", exact: true });
  await expect(dialog.getByLabel("API Key", { exact: true })).toHaveValue("");
  expect(await page.evaluate(() => localStorage.getItem("user_api_key"))).toBe(
    "old-browser-secret",
  );
  await dialog.getByRole("button", { name: "导入旧浏览器 Key", exact: true }).click();
  await dialog.getByRole("button", { name: "保存当前配置", exact: true }).click();
  await expect.poll(() => state.writes.length).toBe(1);
  expect(state.writes[0]).toMatchObject({ role: "chat", body: { apiKey: "old-browser-secret" } });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("user_api_key"))).toBeNull();
  expect(state.hasLeakedHeader()).toBe(false);
});

test("vision settings offer Zhipu and fill its base URL", async ({ page }) => {
  const state = await fixture(page);
  await page.getByRole("button", { name: "账户设置" }).click();
  await page.getByRole("menuitem", { name: "模型设置" }).click();
  const dialog = page.getByRole("dialog", { name: "模型设置", exact: true });
  await dialog.getByRole("tab", { name: "图片理解", exact: true }).click();
  await dialog.getByLabel("接口协议", { exact: true }).press("ArrowDown");
  await page.getByRole("option", { name: "智谱 BigModel", exact: true }).click();
  await expect(dialog.getByLabel("API 地址", { exact: true })).toHaveValue(
    "https://open.bigmodel.cn/api/paas/v4",
  );
  expect(state.writes).toHaveLength(0);
});
