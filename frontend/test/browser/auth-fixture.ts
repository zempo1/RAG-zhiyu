import type { Page } from "@playwright/test";

/**
 * Simulates a valid HttpOnly refresh session without injecting a token into Web Storage.
 * The app must obtain its in-memory access token through POST /api/auth/refresh.
 */
export async function useTestSession(
  page: Page,
  options: { token?: string; username?: string } = {},
) {
  const token = options.token ?? "test-token";
  const fallbackUsername = options.username ?? "测试账号";
  await page.addInitScript(
    ({ token, fallbackUsername }) => {
      const realFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const raw =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const pathname = new URL(raw, window.location.origin).pathname;
        if (pathname === "/api/auth/refresh") {
          return new Response(
            JSON.stringify({
              data: {
                token,
                username: localStorage.getItem("username") || fallbackUsername,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return realFetch(input, init);
      };
    },
    { token, fallbackUsername },
  );
}

/** Makes the initial startup refresh behave like a browser without a refresh cookie. */
export async function mockAnonymousSession(page: Page) {
  await page.route("**/api/auth/refresh", (route) =>
    route.fulfill({ status: 401, json: { code: 401, message: "未登录或登录已过期" } }),
  );
}
