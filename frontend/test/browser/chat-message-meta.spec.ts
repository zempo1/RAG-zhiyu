import { expect, test } from "@playwright/test";
import { useTestSession } from "./auth-fixture";

test("用户消息显示时间和复制按钮，复制原始文本，新发消息立即带时间", async ({ page }) => {
  await useTestSession(page);
  await page.addInitScript(() => {
    (window as any).__copiedText = null;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as any).__copiedText = text;
        },
      },
    });
  });

  const now = new Date();
  const todayAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 13, 7, 0);
  const olderAt = new Date(2025, 0, 2, 9, 5, 0);
  const userText = "请解释一下 TCP 三次握手\n需要包含第二行";
  await page.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/api/")) return route.continue();
    if (pathname === "/api/stream-chat") {
      return route.fulfill({
        contentType: "text/event-stream",
        body:
          'event: chatId\ndata: 41\n\nevent: message\ndata: "收到"\n\n' +
          'event: done\ndata: {"answer":"收到","citations":[],"chatId":41,"generationStatus":"completed"}\n\n',
      });
    }
    let data: unknown = [];
    if (pathname === "/api/knowledge-bases")
      data = [{ id: 1, name: "测试知识库", rebuildTaskId: null }];
    else if (pathname.endsWith("/documents")) data = { items: [], total: 0 };
    else if (pathname === "/api/chats")
      data = [{ id: 41, title: "消息时间测试", knowledgeBaseId: 1 }];
    else if (pathname === "/api/chats/41")
      data = {
        id: 41,
        knowledgeBaseId: 1,
        pendingTasks: [],
        messages: [
          {
            role: "user",
            content: userText,
            createdAt: todayAt.toISOString(),
            retrievalContext: { mode: "general" },
          },
          {
            role: "assistant",
            content: "这是历史回答",
            citations: [],
            generationStatus: "completed",
            createdAt: todayAt.toISOString(),
          },
          { role: "user", content: "旧消息", createdAt: olderAt.toISOString() },
        ],
      };
    return route.fulfill({ json: { data } });
  });

  await page.goto("/");
  await page.getByText("消息时间测试", { exact: true }).click();
  const userRows = page.locator(".message-row.user");
  await expect(userRows).toHaveCount(2);
  await expect(userRows.nth(0).locator(".user-message-time")).toHaveText("13:07");
  await expect(userRows.nth(0).locator(".user-message-time")).toHaveAttribute(
    "title",
    /^\d{4}-\d{2}-\d{2} 13:07:00$/,
  );
  await expect(userRows.nth(1).locator(".user-message-time")).toHaveText("2025-01-02 09:05");

  const assistant = page.locator(".message-row.assistant");
  await expect(assistant.locator(".user-message-time")).toHaveCount(0);
  await expect(assistant.locator(".copy-message-btn")).toHaveCount(0);
  await page.screenshot({ path: "test-results/chat-user-message-meta.png" });

  await userRows.nth(0).getByRole("button", { name: "复制消息" }).click();
  await expect(userRows.nth(0).getByRole("button", { name: "已复制" })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__copiedText)).toBe(userText);
  await expect(page.getByText("已复制", { exact: true })).toBeVisible();

  await page.getByPlaceholder("发送消息...").fill("新发送的问题");
  await page.getByPlaceholder("发送消息...").press("Enter");
  await expect(userRows).toHaveCount(3);
  const newRow = userRows.nth(2);
  await expect(newRow.locator(".user-content")).toHaveText("新发送的问题");
  await expect(newRow.locator(".user-message-time")).toHaveText(/^\d{2}:\d{2}$/);
  await newRow.getByRole("button", { name: "复制消息" }).click();
  await expect(newRow.getByRole("button", { name: "已复制" })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__copiedText)).toBe("新发送的问题");
  await expect(page.locator(".markdown-body").last()).toContainText("收到");
});
