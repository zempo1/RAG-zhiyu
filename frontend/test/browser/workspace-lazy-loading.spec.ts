import { expect, test, type Page } from "@playwright/test";
import { useTestSession } from "./auth-fixture";

const deferredModules = {
  documentList: "/src/features/upload/DocumentList.vue",
  quiz: "/src/features/quiz/QuizWorkbench.vue",
  review: "/src/features/quiz/ReviewWorkbench.vue",
  flashcard: "/src/features/flashcard/FlashcardViewer.vue",
  settings: "/src/features/settings/ModelSettingsDialog.vue",
  profile: "/src/features/account/ChangePasswordDialog.vue",
};

async function mockWorkspaceApi(page: Page, documents: unknown[] = []) {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.startsWith("/api/")) return route.continue();
    let data: any = [];
    if (url.pathname === "/api/knowledge-bases")
      data = [{ id: 1, name: "默认知识库", isDefault: 1 }];
    else if (url.pathname.endsWith("/documents")) data = { items: documents, total: documents.length };
    else if (url.pathname === "/api/mindmaps/workspace") data = { items: [], generationTasks: [] };
    else if (url.pathname === "/api/quizzes/workspace") data = { items: [], tasks: [] };
    else if (url.pathname === "/api/quiz-reviews/workspace")
      data = {
        items: [],
        total: 0,
        page: 1,
        pageSize: 20,
        counts: { pending: 0, mastered: 0, unclassified: 0 },
        documents: [],
        topics: [],
        practices: [],
      };
    else if (url.pathname === "/api/analysis" && url.searchParams.get("type") === "FLASHCARD")
      data = [
        {
          id: 21,
          documentId: 7,
          documentName: "网络原理.md",
          type: "FLASHCARD",
          content: JSON.stringify([{ q: "什么是帧？", a: "数据链路层的传输单位。" }]),
          createdAt: "2026-11-17T10:00:00",
        },
      ];
    await route.fulfill({ json: { code: 200, data } });
  });
}

test("工作台先渲染壳层，上传管理列表异步加载", async ({ page }) => {
  let releaseList!: () => void;
  const listGate = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  let listRequested = false;
  await page.route("**/src/features/upload/DocumentList.vue*", async (route) => {
    listRequested = true;
    await listGate;
    await route.continue();
  });
  await useTestSession(page);
  await mockWorkspaceApi(page, [
    {
      id: 1,
      filename: "资料.md",
      knowledgeBaseId: 1,
      categoryId: null,
      status: "ready",
      activeIndexRevisionId: 1,
      activeVersionId: 1,
    },
  ]);
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.locator(".app-layout")).toBeVisible({ timeout: 5000 });
    await expect(page.locator("#document-sidebar .brand")).toBeVisible();
    await expect(page.locator("#panel-workbench .wb-header")).toBeVisible();
    await expect(page.locator(".library-feature")).toBeVisible();
    expect(listRequested).toBe(false);
    await page.getByRole("button", { name: "管理文档", exact: true }).click();
    await expect.poll(() => listRequested).toBe(true);
  } finally {
    releaseList();
  }
  await expect(page.locator(".document-card")).toBeVisible();
});

test("未使用的重组件不会在工作台首屏预加载", async ({ page }) => {
  const requested = new Set<string>();
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/src/")) requested.add(pathname);
  });
  await useTestSession(page);
  await mockWorkspaceApi(page);
  await page.goto("/");
  await expect(page.locator(".library-feature")).toBeVisible();
  await page.waitForLoadState("networkidle");
  const loaded = Object.values(deferredModules).filter((module) => requested.has(module));
  expect(loaded).toEqual([]);
});

test("首次打开功能时才加载对应的重组件", async ({ page }) => {
  const requested = new Set<string>();
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/src/")) requested.add(pathname);
  });
  await useTestSession(page);
  await mockWorkspaceApi(page);
  await page.goto("/");
  await expect(page.locator(".library-feature")).toBeVisible();

  await page.getByRole("button", { name: "账户设置" }).click();
  await page.getByRole("menuitem", { name: "模型设置" }).click();
  const settings = page.getByRole("dialog", { name: "模型设置", exact: true });
  await expect(settings).toBeVisible();
  await expect.poll(() => requested.has(deferredModules.settings)).toBe(true);
  await settings.getByRole("button", { name: "关闭", exact: true }).click();

  await page.getByRole("button", { name: "账户设置" }).click();
  await page.getByRole("menuitem", { name: "修改资料" }).click();
  const profile = page.getByRole("dialog", { name: "账户设置" });
  await expect(profile).toBeVisible();
  await expect.poll(() => requested.has(deferredModules.profile)).toBe(true);
  await profile.getByRole("button", { name: "关闭弹窗" }).click();

  await page.locator(".wb-tab").getByText("智能测验", { exact: true }).click();
  await expect(page.locator(".quiz-workspace")).toBeVisible();
  await expect.poll(() => requested.has(deferredModules.quiz)).toBe(true);

  await page.locator(".wb-tab").getByText("错题整理", { exact: true }).click();
  await expect(page.getByRole("region", { name: "错题整理" })).toBeVisible();
  await expect.poll(() => requested.has(deferredModules.review)).toBe(true);

  await page.locator(".wb-tab").getByText("学习卡片", { exact: true }).click();
  const flashcard = page.locator("#panel-workbench .map-title");
  await expect(flashcard).toHaveText("网络原理.md");
  expect(requested.has(deferredModules.flashcard)).toBe(false);
  await flashcard.click();
  await expect(page.locator(".flashcard-overlay")).toBeVisible();
  await expect.poll(() => requested.has(deferredModules.flashcard)).toBe(true);
});

test("模型设置异步模块延迟到达后仍能自动打开", async ({ page }) => {
  let releaseSettings!: () => void;
  const settingsGate = new Promise<void>((resolve) => {
    releaseSettings = resolve;
  });
  await page.route("**/src/features/settings/ModelSettingsDialog.vue*", async (route) => {
    await settingsGate;
    await route.continue();
  });
  await useTestSession(page);
  await mockWorkspaceApi(page);
  await page.goto("/");
  await expect(page.locator(".library-feature")).toBeVisible();
  await page.getByRole("button", { name: "账户设置" }).click();
  await page.getByRole("menuitem", { name: "模型设置" }).click();
  await expect(page.locator(".model-settings-dialog")).toHaveCount(0);
  releaseSettings();
  await expect(page.getByRole("dialog", { name: "模型设置", exact: true })).toBeVisible();
});
