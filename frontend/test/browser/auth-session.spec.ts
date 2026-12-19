import { expect, test } from "@playwright/test";

test("访问令牌过期时 Axios 请求单飞刷新并重试，浏览器存储不保留令牌", async ({ page }) => {
  let refreshCalls = 0;
  const chatAuthorization: string[] = [];
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      refreshCalls++;
      return route.fulfill({
        json: {
          data: {
            token: refreshCalls === 1 ? "access-old" : "access-new",
            username: "alice",
          },
        },
      });
    }
    if (pathname === "/api/chats") {
      const authorization = route.request().headers().authorization || "";
      chatAuthorization.push(authorization);
      if (authorization === "Bearer access-old") {
        return route.fulfill({ status: 401, json: { code: 401, message: "未登录或登录已过期" } });
      }
      return route.fulfill({
        json: { data: [{ id: 1, title: "刷新后的会话", knowledgeBaseId: 1 }] },
      });
    }
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByText("刷新后的会话", { exact: true })).toBeVisible();
  await expect.poll(() => refreshCalls).toBe(2);
  expect(chatAuthorization).toEqual(["Bearer access-old", "Bearer access-new"]);
  expect(await page.evaluate(() => localStorage.getItem("token"))).toBeNull();
  expect(await page.evaluate(() => sessionStorage.getItem("token"))).toBeNull();
});

test("认证检查期间显示正在恢复登录状态过渡页，完成后进入登录页", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      await gate;
      return route.fulfill({ status: 401, json: { code: 401, message: "未登录或登录已过期" } });
    }
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/login", { waitUntil: "domcontentloaded" });
  const boot = page.locator(".auth-boot-state");
  await expect(boot).toContainText("正在恢复登录状态");
  await expect(boot.locator(".auth-boot-brand")).toHaveText("屿");
  await expect(page.getByRole("button", { name: "立即开始" })).toHaveCount(0);
  await expect(page.locator(".workspace-skeleton")).toHaveCount(0);
  release();
  await expect(page.getByRole("button", { name: "立即开始" })).toBeVisible();
  await expect(boot).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/login");
});

test("刷新工作台时显示恢复登录过渡页，不先跳到登录页，确认未登录后再进入登录页", async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      await gate;
      return route.fulfill({ status: 401, json: { code: 401, message: "未登录或登录已过期" } });
    }
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/workspace?from=slow", { waitUntil: "domcontentloaded" });
  const boot = page.locator(".auth-boot-state");
  await expect(boot).toContainText("正在恢复登录状态");
  await expect(page.getByRole("button", { name: "立即开始" })).toHaveCount(0);
  await expect(page.locator(".workspace-skeleton")).toHaveCount(0);
  release();
  await expect(page.getByRole("button", { name: "立即开始" })).toBeVisible();
  await expect(boot).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/login");
  expect(new URL(page.url()).searchParams.get("redirect")).toBe("/workspace?from=slow");
});

test("启动恢复失败时直接显示登录页，手动登录即可进入工作区", async ({ page }) => {
  let online = false;
  let refreshCalls = 0;
  let loginCalls = 0;
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/auth/refresh") {
      refreshCalls++;
      if (!online) return route.fulfill({ status: 503, json: { message: "服务暂时不可用" } });
      return route.fulfill({ json: { data: { token: "recovered-access", username: "alice" } } });
    }
    if (pathname === "/api/auth/login") {
      loginCalls++;
      return route.fulfill({ json: { data: { token: "login-access", username: "alice" } } });
    }
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/workspace?from=offline", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: "立即开始" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/login");
  expect(new URL(page.url()).searchParams.get("redirect")).toBe("/workspace?from=offline");
  await expect(page.getByText("暂时无法确认登录状态")).toHaveCount(0);
  online = true;
  await page.getByRole("button", { name: "立即开始" }).click();
  await page.getByPlaceholder("用户名").fill("alice");
  await page.getByPlaceholder("密码").fill("secret123");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("button", { name: "账户设置" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/workspace");
  expect(new URL(page.url()).search).toBe("?from=offline");
  expect(refreshCalls).toBe(1);
  expect(loginCalls).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem("token"))).toBeNull();
});

test("首次登录成功后立即请求并展示历史对话，无需刷新页面", async ({ page }) => {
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
        json: { data: [{ id: 7, title: "第一次登录就该看到的历史对话", knowledgeBaseId: 1 }] },
      });
    }
    return route.fulfill({ json: { data: [] } });
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "立即开始" }).click();
  await page.getByPlaceholder("用户名").fill("zempo");
  await page.getByPlaceholder("密码").fill("secret123");
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page.getByRole("button", { name: "账户设置" })).toBeVisible();
  await expect.poll(() => chatCalls).toBe(1);
  await expect(page.getByText("第一次登录就该看到的历史对话", { exact: true })).toBeVisible();
});
