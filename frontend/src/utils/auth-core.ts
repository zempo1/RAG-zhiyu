export type AuthStatus = "checking" | "authenticated" | "anonymous" | "unavailable";

export interface AuthSnapshot {
  status: AuthStatus;
  token: string | null;
  username: string;
}

export type AuthMessage = { type: "login" } | { type: "logout" } | { type: "expired" };

export interface AuthEnvironment {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  locks?: { request<T>(name: string, callback: () => Promise<T>): Promise<T> } | null;
  broadcast?: (message: AuthMessage) => void;
  subscribe?: (handler: (message: AuthMessage) => void) => (() => void) | void;
  now?: () => number;
  lockLeaseMs?: number;
  onStateChange?: (snapshot: AuthSnapshot) => void;
  onExpired?: () => void;
}

export interface AuthPayload {
  token: string;
  username: string;
}

export const PENDING_LOGOUT_KEY = "islet.auth.pending-logout";
const REFRESH_LOCK_KEY = "islet.auth.refresh-lock";
const REFRESH_LOCK_NAME = "islet-auth-refresh";
const USERNAME_KEY = "username";
const LEGACY_TOKEN_KEY = "token";
const REFRESH_LOCK_LEASE_MS = 15_000;

export class AuthExpiredError extends Error {
  status = 401;
  constructor(message = "登录已过期，请重新登录") {
    super(message);
    this.name = "AuthExpiredError";
  }
}

export class AuthUnavailableError extends Error {
  status = 0;
  constructor(message = "登录状态检查失败，请检查网络后重试") {
    super(message);
    this.name = "AuthUnavailableError";
  }
}

export class AuthRequestError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "AuthRequestError";
    this.status = status;
  }
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Owns the in-memory access token, silent refresh and logout state.
 * Kept free of Vue/browser singletons so the concurrency rules can be tested in Node.
 */
export function createAuthSession(env: AuthEnvironment) {
  let snapshot: AuthSnapshot = { status: "checking", token: null, username: "" };
  let refreshPromise: Promise<string> | null = null;
  let expiryNotified = false;
  let authEpoch = 0;
  let initPromise: Promise<AuthSnapshot> | null = null;
  let initialized = false;
  const now = env.now ?? Date.now;

  const read = (key: string) => {
    try {
      return env.storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  const write = (key: string, value: string) => {
    try {
      env.storage?.setItem(key, value);
    } catch {
      /* Private-mode storage failures must not break authentication. */
    }
  };
  const remove = (key: string) => {
    try {
      env.storage?.removeItem(key);
    } catch {
      /* Ignore unavailable storage. */
    }
  };
  const publish = (next: AuthSnapshot) => {
    snapshot = next;
    env.onStateChange?.({ ...snapshot });
  };
  const setAnonymous = () =>
    publish({ status: "anonymous", token: null, username: read(USERNAME_KEY) || "" });
  const clearMemory = (removeUsername: boolean) => {
    authEpoch++;
    refreshPromise = null;
    if (removeUsername) remove(USERNAME_KEY);
    publish({ status: "anonymous", token: null, username: "" });
  };
  const establish = (payload: AuthPayload) => {
    authEpoch++;
    initialized = true;
    expiryNotified = false;
    remove(PENDING_LOGOUT_KEY);
    write(USERNAME_KEY, payload.username);
    publish({ status: "authenticated", token: payload.token, username: payload.username });
  };
  const expireSession = () => {
    const wasAuthenticated = snapshot.status === "authenticated" || !!snapshot.token;
    clearMemory(true);
    if (!wasAuthenticated) return;
    if (!expiryNotified) {
      expiryNotified = true;
      env.onExpired?.();
    }
    env.broadcast?.({ type: "expired" });
  };
  const onMessage = (message: AuthMessage) => {
    if (!message || !["login", "logout", "expired"].includes(message.type)) return;
    if (message.type === "login") {
      const adopt = () => {
        if (snapshot.status !== "authenticated" && !read(PENDING_LOGOUT_KEY))
          void refreshAccessToken().catch(() => undefined);
      };
      const pending = refreshPromise;
      if (pending) void pending.catch(() => undefined).then(adopt);
      else adopt();
      return;
    }
    const wasAuthenticated = snapshot.status === "authenticated" || !!snapshot.token;
    clearMemory(true);
    if (message.type === "expired" && wasAuthenticated && !expiryNotified) {
      expiryNotified = true;
      env.onExpired?.();
    }
  };
  env.subscribe?.(onMessage);

  async function postJson(path: string, payload?: unknown): Promise<Response> {
    try {
      return await env.fetch(path, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    } catch {
      throw new AuthUnavailableError("无法连接服务器，请检查网络后重试");
    }
  }

  async function submitCredentials(
    path: "/api/auth/login" | "/api/auth/register",
    body: Record<string, unknown>,
  ): Promise<AuthPayload> {
    const response = await postJson(path, body);
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const message =
        typeof payload?.message === "string"
          ? payload.message
          : response.status === 401
            ? "用户名或密码错误"
            : "请求失败，请稍后重试";
      throw new AuthRequestError(message, response.status);
    }
    const data = payload?.data ?? payload;
    if (typeof data?.token !== "string" || !data.token)
      throw new AuthUnavailableError("服务器返回的登录信息无效，请稍后重试");
    return { token: data.token, username: typeof data.username === "string" ? data.username : "" };
  }

  async function withRefreshLock<T>(task: () => Promise<T>): Promise<T> {
    if (env.locks) return env.locks.request(REFRESH_LOCK_NAME, task);
    if (!env.storage) return task();
    const leaseMs = env.lockLeaseMs ?? REFRESH_LOCK_LEASE_MS;
    const owner = `${now()}-${Math.random().toString(36).slice(2)}`;
    const deadline = now() + leaseMs + 5000;
    while (true) {
      const current = (() => {
        try {
          return JSON.parse(read(REFRESH_LOCK_KEY) || "null") as {
            owner?: string;
            expiresAt?: number;
          } | null;
        } catch {
          return null;
        }
      })();
      if (!current || typeof current.expiresAt !== "number" || current.expiresAt <= now()) {
        write(REFRESH_LOCK_KEY, JSON.stringify({ owner, expiresAt: now() + leaseMs }));
        await delay(25);
        const verified = (() => {
          try {
            return JSON.parse(read(REFRESH_LOCK_KEY) || "null") as { owner?: string } | null;
          } catch {
            return null;
          }
        })();
        if (verified?.owner === owner) {
          let held = true;
          const renew = () => {
            if (!held) return;
            try {
              const latest = JSON.parse(read(REFRESH_LOCK_KEY) || "null") as {
                owner?: string;
              } | null;
              if (latest?.owner !== owner) {
                held = false;
                return;
              }
              write(REFRESH_LOCK_KEY, JSON.stringify({ owner, expiresAt: now() + leaseMs }));
            } catch {
              held = false;
            }
          };
          const heartbeat = setInterval(renew, Math.max(5, Math.floor(leaseMs / 3)));
          try {
            const result = await task();
            if (!held) throw new AuthUnavailableError("登录续期锁已失效，请稍后重试");
            return result;
          } finally {
            held = false;
            clearInterval(heartbeat);
            try {
              const stillMine = JSON.parse(read(REFRESH_LOCK_KEY) || "null") as {
                owner?: string;
              } | null;
              if (stillMine?.owner === owner) remove(REFRESH_LOCK_KEY);
            } catch {
              remove(REFRESH_LOCK_KEY);
            }
          }
        }
      }
      if (now() >= deadline) throw new AuthUnavailableError("等待登录续期超时，请稍后重试");
      await delay(40 + Math.floor(Math.random() * 40));
    }
  }

  async function refreshAccessToken(): Promise<string> {
    if (read(PENDING_LOGOUT_KEY)) return Promise.reject(new AuthExpiredError("已退出登录"));
    if (refreshPromise) return refreshPromise;
    let task: Promise<string>;
    task = withRefreshLock(async () => {
      if (read(PENDING_LOGOUT_KEY)) throw new AuthExpiredError("已退出登录");
      const epoch = authEpoch;
      let response: Response;
      try {
        response = await env.fetch("/api/auth/refresh", {
          method: "POST",
          credentials: "include",
          headers: { Accept: "application/json" },
        });
      } catch {
        if (epoch !== authEpoch || read(PENDING_LOGOUT_KEY)) throw new AuthExpiredError();
        throw new AuthUnavailableError();
      }
      if (epoch !== authEpoch || read(PENDING_LOGOUT_KEY)) throw new AuthExpiredError();
      if (response.status === 401) {
        expireSession();
        throw new AuthExpiredError();
      }
      if (!response.ok) throw new AuthUnavailableError();
      const body = await response.json().catch(() => null);
      const data = body?.data ?? body;
      if (typeof data?.token !== "string" || !data.token) throw new AuthUnavailableError();
      const payload = {
        token: data.token,
        username: typeof data.username === "string" ? data.username : "",
      };
      if (epoch !== authEpoch || read(PENDING_LOGOUT_KEY)) throw new AuthExpiredError();
      establish(payload);
      return payload.token;
    }).finally(() => {
      if (refreshPromise === task) refreshPromise = null;
    });
    refreshPromise = task;
    return task;
  }

  async function renewAccessToken(failedToken?: string | null): Promise<string> {
    const current = snapshot.token;
    if (current && failedToken && current !== failedToken) return current;
    return refreshAccessToken();
  }

  async function initializeAuth(): Promise<AuthSnapshot> {
    remove(LEGACY_TOKEN_KEY);
    if (read(PENDING_LOGOUT_KEY)) {
      const confirmed = await confirmLogout();
      if (confirmed) remove(PENDING_LOGOUT_KEY);
      clearMemory(true);
      return { ...snapshot };
    }
    publish({ status: "checking", token: null, username: read(USERNAME_KEY) || "" });
    try {
      await refreshAccessToken();
      return { ...snapshot };
    } catch (error) {
      if (error instanceof AuthExpiredError) {
        if (snapshot.status !== "authenticated") setAnonymous();
        return { ...snapshot };
      }
      publish({ status: "unavailable", token: null, username: "" });
      throw error;
    }
  }

  function ensureAuthInitialized(): Promise<AuthSnapshot> {
    if (initialized) return Promise.resolve({ ...snapshot });
    if (initPromise) return initPromise;
    let task: Promise<AuthSnapshot>;
    task = initializeAuth()
      .then((result) => {
        initialized = true;
        return result;
      })
      .catch((error) => {
        if (initPromise === task) initPromise = null;
        throw error;
      });
    initPromise = task;
    return task;
  }

  async function loginWithPassword(
    username: string,
    password: string,
    autoLogin: boolean,
  ): Promise<AuthPayload> {
    const payload = await submitCredentials("/api/auth/login", {
      username,
      password,
      autoLogin: autoLogin === true,
    });
    establish(payload);
    env.broadcast?.({ type: "login" });
    return payload;
  }

  async function registerAccount(username: string, password: string): Promise<AuthPayload> {
    const payload = await submitCredentials("/api/auth/register", { username, password });
    establish(payload);
    env.broadcast?.({ type: "login" });
    return payload;
  }

  async function confirmLogout(): Promise<boolean> {
    try {
      const response = await env.fetch("/api/auth/logout", {
        method: "POST",
        credentials: "include",
        headers: { Accept: "application/json" },
      });
      return response.ok || response.status === 401;
    } catch {
      return false;
    }
  }

  async function logoutSession(): Promise<void> {
    write(PENDING_LOGOUT_KEY, "1");
    clearMemory(true);
    env.broadcast?.({ type: "logout" });
    if (await confirmLogout()) remove(PENDING_LOGOUT_KEY);
  }

  function authHeaders(init: RequestInit | undefined, token: string | null): Headers {
    const headers = new Headers(init?.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    else headers.delete("Authorization");
    return headers;
  }

  async function authenticatedFetch(input: string, init?: RequestInit): Promise<Response> {
    const usedToken = snapshot.token;
    const first = await env.fetch(input, {
      ...init,
      headers: authHeaders(init, usedToken),
      credentials: init?.credentials ?? "include",
    });
    if (first.status !== 401) return first;
    void first.body?.cancel().catch(() => undefined);
    const fresh = await renewAccessToken(usedToken);
    const retried = await env.fetch(input, {
      ...init,
      headers: authHeaders(init, fresh),
      credentials: init?.credentials ?? "include",
    });
    if (retried.status === 401) {
      expireSession();
      throw new AuthExpiredError();
    }
    return retried;
  }

  return {
    initializeAuth,
    ensureAuthInitialized,
    loginWithPassword,
    registerAccount,
    logoutSession,
    refreshAccessToken,
    renewAccessToken,
    authenticatedFetch,
    expireSession,
    getSnapshot: (): AuthSnapshot => ({ ...snapshot }),
    getAccessToken: () => snapshot.token,
  };
}

export type AuthSession = ReturnType<typeof createAuthSession>;
