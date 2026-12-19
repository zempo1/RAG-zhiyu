import { expect, test } from "@playwright/test";
import { mockAnonymousSession, useTestSession } from "./auth-fixture";

test("未登录访问工作台、根路径和未知路径都会被路由守卫送到登录页", async ({ page }) => {
  await mockAnonymousSession(page);
  await page.goto("/workspace?tab=chat#latest");
  await expect(page.getByRole("button", { name: "立即开始" })).toBeVisible();
  let url = new URL(page.url());
  expect(url.pathname).toBe("/login");
  expect(url.searchParams.get("redirect")).toBe("/workspace?tab=chat#latest");

  await page.goto("/");
  await expect(page.getByRole("button", { name: "立即开始" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/login");

  await page.goto("/unknown/page");
  await expect(page.getByRole("button", { name: "立即开始" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/login");
});

test("已登录访问登录页或刷新工作台最终停留在工作台，两个页面均按需懒加载", async ({ page }) => {
  const requested: string[] = [];
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/src/pages/")) requested.push(pathname);
  });
  await useTestSession(page, { token: "workspace-token", username: "alice" });
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/knowledge-bases")
      return route.fulfill({ json: { data: [{ id: 1, name: "默认知识库", isDefault: 1 }] } });
    if (pathname.endsWith("/documents"))
      return route.fulfill({ json: { data: { items: [], total: 0 } } });
    return route.fulfill({ json: { data: [] } });
  });

  await page.goto("/login");
  await expect(page.getByRole("button", { name: "账户设置" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/workspace");
  expect(requested.some((pathname) => pathname.endsWith("/WorkspacePage.vue"))).toBe(true);
  expect(requested.some((pathname) => pathname.endsWith("/LoginPage.vue"))).toBe(true);

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: "账户设置" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/workspace");
});

test("已登录用户刷新工作台时先显示恢复登录过渡页，确认后直接进入工作台", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      await gate;
      return route.fulfill({ json: { data: { token: "slow-access", username: "alice" } } });
    }
    if (pathname === "/api/knowledge-bases")
      return route.fulfill({ json: { data: [{ id: 1, name: "默认知识库", isDefault: 1 }] } });
    if (pathname.endsWith("/documents"))
      return route.fulfill({ json: { data: { items: [], total: 0 } } });
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/workspace", { waitUntil: "domcontentloaded" });
  const boot = page.locator(".auth-boot-state");
  await expect(boot).toContainText("正在恢复登录状态");
  await expect(boot.locator(".auth-boot-brand")).toHaveText("屿");
  await expect(page.getByRole("button", { name: "立即开始" })).toHaveCount(0);
  await expect(page.locator(".workspace-skeleton")).toHaveCount(0);
  release();
  await expect(page.getByRole("button", { name: "账户设置" })).toBeVisible();
  await expect(boot).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/workspace");
  await expect(page.locator(".workspace-skeleton")).toHaveCount(0);
});

test("登录成功回到守卫记录的工作台目标，首次加载历史对话", async ({ page }) => {
  let chatCalls = 0;
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      return route.fulfill({ status: 401, json: { code: 401, message: "未登录或登录已过期" } });
    }
    if (pathname === "/api/auth/login") {
      return route.fulfill({ json: { data: { token: "login-access", username: "zempo" } } });
    }
    if (pathname === "/api/chats") {
      chatCalls++;
      return route.fulfill({
        json: { data: [{ id: 7, title: "登录后立即加载的会话", knowledgeBaseId: 1 }] },
      });
    }
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/workspace?from=guard#latest");
  await expect(page.getByRole("button", { name: "立即开始" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/login");
  await page.getByRole("button", { name: "立即开始" }).click();
  await page.getByPlaceholder("用户名").fill("zempo");
  await page.getByPlaceholder("密码").fill("secret123");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByText("登录后立即加载的会话", { exact: true })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/workspace");
  expect(new URL(page.url()).search).toBe("?from=guard");
  expect(new URL(page.url()).hash).toBe("#latest");
  expect(chatCalls).toBe(1);
});

test("退出后回到登录页，浏览器后退也不能重新显示工作台", async ({ page }) => {
  let loggedOut = false;
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      if (loggedOut)
        return route.fulfill({ status: 401, json: { code: 401, message: "未登录或登录已过期" } });
      return route.fulfill({ json: { data: { token: "access", username: "alice" } } });
    }
    if (pathname === "/api/auth/logout") {
      loggedOut = true;
      return route.fulfill({ json: { data: { message: "已退出登录" } } });
    }
    if (pathname === "/api/knowledge-bases")
      return route.fulfill({ json: { data: [{ id: 1, name: "默认知识库", isDefault: 1 }] } });
    if (pathname.endsWith("/documents"))
      return route.fulfill({ json: { data: { items: [], total: 0 } } });
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/workspace");
  const settings = page.getByRole("button", { name: "账户设置" });
  await expect(settings).toBeVisible();
  await page.goto("/workspace?from=history");
  await expect(settings).toBeVisible();
  await settings.click();
  await page.getByRole("menuitem", { name: "退出登录" }).click();
  await page.getByRole("button", { name: "确定", exact: true }).click();
  await expect(page.getByRole("button", { name: "立即开始" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/login");

  await page.goBack();
  await expect(page.getByRole("button", { name: "立即开始" })).toBeVisible();
  await expect(settings).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/login");
  expect(loggedOut).toBe(true);
});
