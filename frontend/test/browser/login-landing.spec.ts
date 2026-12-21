import { expect, test } from "@playwright/test";
import { mockAnonymousSession } from "./auth-fixture";

test("预览逐字显示回复，且没有引用跳转", async ({ page }) => {
  await mockAnonymousSession(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.install();
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "查看演示" }).click();

  const preview = page.getByRole("region", { name: "知屿工作区预览" });
  const output = preview.locator(".typed-answer");
  await expect(output).toHaveClass(/is-typing/);
  await page.clock.runFor(500);
  await expect(output).toHaveText(/^三次握手.+/);
  await expect(output).not.toContainText("初始序列号");
  await page.clock.runFor(2500);
  await expect(output).toHaveText(/初始序列号。$/);
  await expect(preview.getByRole("link")).toHaveCount(0);
});

test("登录页可向下浏览新版功能，并从底部打开登录", async ({ page }) => {
  await mockAnonymousSession(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "查看演示" }).click();
  await expect(page.getByRole("region", { name: "知屿工作区预览" })).toBeInViewport();
  await page.getByRole("link", { name: "浏览全部功能" }).click();
  await expect(page.getByRole("heading", { name: "从资料到自己的知识" })).toBeInViewport();

  const learning = page.getByRole("region", { name: "学习与复习" });
  await expect(learning).not.toBeInViewport();
  await expect(learning).toHaveCSS("opacity", "0");
  await page.getByRole("link", { name: "学习与复习" }).click();
  await expect(learning).toBeInViewport();
  await expect(learning.getByRole("heading", { name: "错题整理" })).toBeInViewport();
  await expect(learning).toHaveCSS("opacity", "1");

  await page.getByRole("button", { name: "进入知屿" }).click();
  await expect(page.getByRole("heading", { name: "登录", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "立即注册" }).click();
  await expect(page.getByRole("heading", { name: "注册", exact: true })).toBeVisible();
});

test("窄屏下所有功能都可滚动查看，减少动态效果时直接显示", async ({ page }) => {
  await mockAnonymousSession(page);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/#learning", { waitUntil: "domcontentloaded" });

  const learning = page.getByRole("region", { name: "学习与复习" });
  await expect(learning.getByRole("heading", { name: "学习与复习" })).toBeInViewport();
  await expect(learning).toHaveCSS("opacity", "1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

  await page.getByRole("heading", { name: "模型设置" }).scrollIntoViewIfNeeded();
  await expect(page.getByRole("heading", { name: "模型设置" })).toBeInViewport();

  await page.getByRole("link", { name: "查看演示" }).click();
  const preview = page.getByRole("region", { name: "知屿工作区预览" });
  await expect(preview.locator(".typed-answer")).toHaveText(/初始序列号。$/);
  await expect(preview.locator(".is-typing")).toHaveCount(0);
});

test("登录注册弹窗回车提交，点击遮罩不关闭", async ({ page }) => {
  let registerBody: unknown;
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      return route.fulfill({ status: 401, json: { code: 401, message: "未登录或登录已过期" } });
    }
    if (pathname === "/api/auth/register") {
      registerBody = route.request().postDataJSON();
      return route.fulfill({ json: { token: "test-token", username: "new-user" } });
    }
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "立即开始" }).click();
  await page.getByRole("button", { name: "立即注册" }).click();
  await expect(page.getByRole("heading", { name: "注册", exact: true })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "自动登录" })).toHaveCount(0);

  await page.locator(".auth-overlay").click({ position: { x: 5, y: 5 } });
  await expect(page.getByRole("heading", { name: "注册", exact: true })).toBeVisible();

  await page.getByPlaceholder("用户名").fill("new-user");
  await page.getByPlaceholder("密码").fill("secret");
  await page.getByPlaceholder("密码").press("Enter");
  await expect.poll(() => registerBody).toEqual({ username: "new-user", password: "secret" });
});

test("登录时可选择自动登录时长，只发送开关而不保存密码或令牌", async ({ page }) => {
  let loginBody: any;
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      return route.fulfill({ status: 401, json: { code: 401, message: "未登录或登录已过期" } });
    }
    if (pathname === "/api/auth/login") {
      loginBody = route.request().postDataJSON();
      return route.fulfill({ json: { data: { token: "access-only", username: "alice" } } });
    }
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "立即开始" }).click();
  const checkbox = page.getByRole("checkbox", { name: "自动登录" });
  await expect(checkbox).not.toBeChecked();
  await expect(page.locator(".auth-card")).toContainText("1 天内自动登录");
  await expect(page.locator(".auth-card")).not.toContainText("记住密码");
  await page.locator(".auth-auto-login .el-checkbox").click();
  await expect(checkbox).toBeChecked();
  await expect(page.locator(".auth-card")).toContainText("7 天内自动登录");
  await page.getByPlaceholder("用户名").fill("alice");
  await page.getByPlaceholder("密码").fill("secret123");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect.poll(() => loginBody).toEqual({
    username: "alice",
    password: "secret123",
    autoLogin: true,
  });
  await expect(page.getByRole("button", { name: "账户设置" })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("token"))).toBeNull();
  expect(await page.evaluate(() => sessionStorage.getItem("token"))).toBeNull();
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("secret123");
});

test("不勾选提交 autoLogin=false，刷新后通过刷新 Cookie 自动恢复", async ({ page }) => {
  let loginBody: any;
  let refreshCalls = 0;
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      refreshCalls++;
      if (refreshCalls === 1) {
        return route.fulfill({ status: 401, json: { code: 401, message: "未登录或登录已过期" } });
      }
      return route.fulfill({ json: { data: { token: "restored-access", username: "alice" } } });
    }
    if (pathname === "/api/auth/login") {
      loginBody = route.request().postDataJSON();
      return route.fulfill({ json: { data: { token: "login-access", username: "alice" } } });
    }
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "立即开始" }).click();
  await page.getByPlaceholder("用户名").fill("alice");
  await page.getByPlaceholder("密码").fill("secret123");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect.poll(() => loginBody).toEqual({
    username: "alice",
    password: "secret123",
    autoLogin: false,
  });
  await expect(page.getByRole("button", { name: "账户设置" })).toBeVisible();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: "账户设置" })).toBeVisible();
  expect(refreshCalls).toBe(2);
  expect(await page.evaluate(() => localStorage.getItem("token"))).toBeNull();
});

test("登录成功提示等工作台挂载后再出现", async ({ page }) => {
  let releaseWorkspace!: () => void;
  const workspaceGate = new Promise<void>((resolve) => {
    releaseWorkspace = resolve;
  });
  let workspaceRequested = false;
  await page.route("**/src/pages/WorkspacePage.vue*", async (route) => {
    workspaceRequested = true;
    await workspaceGate;
    await route.continue();
  });
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      return route.fulfill({ status: 401, json: { code: 401, message: "未登录或登录已过期" } });
    }
    if (pathname === "/api/auth/login") {
      return route.fulfill({
        json: { code: 200, data: { token: "access-only", username: "alice" } },
      });
    }
    return route.fulfill({ json: { code: 200, data: [] } });
  });
  await page.goto("/login", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "立即开始" }).click();
  await page.getByPlaceholder("用户名").fill("alice");
  await page.getByPlaceholder("密码").fill("secret123");
  try {
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await expect.poll(() => workspaceRequested).toBe(true);
    await expect(page.getByRole("button", { name: /正在进入工作台/ })).toBeVisible();
    await expect(page.locator(".toast-success")).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe("/login");
  } finally {
    releaseWorkspace();
  }
  await expect(page.locator(".app-layout")).toBeVisible();
  await expect(page.locator(".toast-success")).toContainText("登录成功");
});
