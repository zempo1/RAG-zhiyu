import test from "node:test";
import assert from "node:assert/strict";
import {
  AuthExpiredError,
  AuthUnavailableError,
  PENDING_LOGOUT_KEY,
  createAuthSession,
} from "../src/utils/auth-core.ts";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSession(fetchImpl, extra = {}) {
  const storage = extra.storage ?? memoryStorage();
  const states = [];
  const messages = [];
  let expired = 0;
  const session = createAuthSession({
    fetch: fetchImpl,
    storage,
    locks: "locks" in extra ? extra.locks : { request: (_name, callback) => callback() },
    onStateChange: (state) => states.push(state),
    onExpired: () => expired++,
    broadcast: (message) => messages.push(message),
    ...extra,
  });
  return { session, storage, states, messages, expired: () => expired };
}

test("startup refreshes into memory, clears the legacy token, and never stores tokens", async () => {
  const storage = memoryStorage({ token: "legacy-jwt", username: "旧账号" });
  const calls = [];
  const { session, states } = makeSession(
    async (url, init) => {
      calls.push({ url, init });
      return json({ data: { token: "access-1", username: "alice" } });
    },
    { storage },
  );
  const result = await session.initializeAuth();
  assert.deepEqual(result, { status: "authenticated", token: "access-1", username: "alice" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/auth/refresh");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.credentials, "include");
  assert.equal(storage.getItem("token"), null);
  assert.equal(storage.getItem("username"), "alice");
  assert.equal(
    [...storage.values.values()].some((value) => value.includes("access-1")),
    false,
  );
  assert.deepEqual(
    states.map((state) => state.status),
    ["checking", "authenticated"],
  );
});

test("startup without a session is a quiet anonymous result, not an expiry warning", async () => {
  const { session, expired, messages } = makeSession(async () => json({ message: "expired" }, 401));
  const result = await session.initializeAuth();
  assert.equal(result.status, "anonymous");
  assert.equal(session.getAccessToken(), null);
  assert.equal(expired(), 0);
  assert.deepEqual(messages, []);
});

test("startup network failure keeps the refresh session retryable instead of logging out", async () => {
  let online = false;
  const { session, expired } = makeSession(async () => {
    if (!online) throw new TypeError("network down");
    return json({ data: { token: "access-after-retry", username: "alice" } });
  });
  await assert.rejects(() => session.initializeAuth(), AuthUnavailableError);
  assert.equal(session.getSnapshot().status, "unavailable");
  assert.equal(expired(), 0);
  online = true;
  const result = await session.initializeAuth();
  assert.equal(result.status, "authenticated");
  assert.equal(result.token, "access-after-retry");
});

test("ensureAuthInitialized shares one startup refresh across callers and caches success", async () => {
  const gate = deferred();
  let calls = 0;
  const { session } = makeSession(async () => {
    calls++;
    await gate.promise;
    return json({ data: { token: "shared-access", username: "alice" } });
  });
  const first = session.ensureAuthInitialized();
  const second = session.ensureAuthInitialized();
  assert.equal(first, second);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 1);
  gate.resolve();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.status, "authenticated");
  assert.equal(two.token, "shared-access");
  await session.ensureAuthInitialized();
  assert.equal(calls, 1);
});

test("failed ensureAuthInitialized clears the shared attempt so retry can succeed", async () => {
  let calls = 0;
  let online = false;
  const { session } = makeSession(async () => {
    calls++;
    if (!online) throw new TypeError("offline");
    return json({ data: { token: "recovered", username: "alice" } });
  });
  await assert.rejects(() => session.ensureAuthInitialized(), AuthUnavailableError);
  await assert.rejects(() => session.ensureAuthInitialized(), AuthUnavailableError);
  assert.equal(calls, 2);
  online = true;
  const recovered = await session.ensureAuthInitialized();
  assert.equal(recovered.status, "authenticated");
  assert.equal(calls, 3);
});

test("after failed startup an explicit login is enough to enter the workspace without re-running startup refresh", async () => {
  let online = false;
  let refreshCalls = 0;
  let loginCalls = 0;
  const { session } = makeSession(async (url) => {
    if (url === "/api/auth/refresh") {
      refreshCalls++;
      if (!online) throw new TypeError("offline");
      return json({ data: { token: "refreshed-access", username: "alice" } });
    }
    if (url === "/api/auth/login") {
      loginCalls++;
      return json({ data: { token: "login-access", username: "alice" } });
    }
    return json({ data: [] });
  });
  await assert.rejects(() => session.ensureAuthInitialized(), AuthUnavailableError);
  assert.equal(session.getSnapshot().status, "unavailable");
  online = true;
  await session.loginWithPassword("alice", "secret", false);
  const ensured = await session.ensureAuthInitialized();
  assert.equal(ensured.status, "authenticated");
  assert.equal(ensured.token, "login-access");
  assert.equal(refreshCalls, 1);
  assert.equal(loginCalls, 1);
});

test("manual login during a slow startup refresh is not overwritten when that refresh later returns 401", async () => {
  const gate = deferred();
  let refreshCalls = 0;
  const { session } = makeSession(async (url) => {
    if (url === "/api/auth/refresh") {
      refreshCalls++;
      await gate.promise;
      return json({ message: "no cookie when this request started" }, 401);
    }
    if (url === "/api/auth/login") {
      return json({ data: { token: "login-access", username: "alice" } });
    }
    return json({ data: [] });
  });
  const startup = session.ensureAuthInitialized();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await session.loginWithPassword("alice", "secret", false);
  assert.equal(session.getSnapshot().status, "authenticated");
  gate.resolve();
  await startup;
  assert.equal(session.getSnapshot().status, "authenticated");
  assert.equal(session.getAccessToken(), "login-access");
  assert.equal(refreshCalls, 1);
});

test("concurrent 401s share one refresh and each request retries once with the new token", async () => {
  const staleGate = deferred();
  let refreshCalls = 0;
  let businessCalls = 0;
  const seen = [];
  let initial = true;
  const live = makeSession(async (url, init) => {
    if (url === "/api/auth/refresh") {
      refreshCalls++;
      if (initial) {
        initial = false;
        return json({ data: { token: "old-token", username: "alice" } });
      }
      await staleGate.promise;
      return json({ data: { token: "fresh-token", username: "alice" } });
    }
    businessCalls++;
    const authorization = new Headers(init.headers).get("Authorization");
    seen.push(authorization);
    return authorization === "Bearer fresh-token"
      ? json({ data: { ok: true } })
      : json({ message: "expired" }, 401);
  });
  refreshCalls = 0;
  businessCalls = 0;
  seen.length = 0;
  await live.session.initializeAuth();
  assert.equal(live.session.getAccessToken(), "old-token");
  refreshCalls = 0;
  businessCalls = 0;
  seen.length = 0;
  const first = live.session.authenticatedFetch("/api/one");
  const second = live.session.authenticatedFetch("/api/two");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(businessCalls, 2);
  assert.equal(refreshCalls, 1);
  assert.equal(live.session.getAccessToken(), "old-token");
  staleGate.resolve();
  const responses = await Promise.all([first, second]);
  assert.deepEqual(
    responses.map((response) => response.status),
    [200, 200],
  );
  assert.equal(refreshCalls, 1);
  assert.equal(businessCalls, 4);
  assert.deepEqual(seen, [
    "Bearer old-token",
    "Bearer old-token",
    "Bearer fresh-token",
    "Bearer fresh-token",
  ]);
});

test("a retried request that still returns 401 expires the session once and does not loop", async () => {
  let refreshCalls = 0;
  let businessCalls = 0;
  const { session, expired, messages } = makeSession(async (url) => {
    if (url === "/api/auth/refresh") {
      refreshCalls++;
      return json({ data: { token: `token-${refreshCalls}`, username: "alice" } });
    }
    businessCalls++;
    return json({ message: "still unauthorized" }, 401);
  });
  await session.initializeAuth();
  refreshCalls = 0;
  businessCalls = 0;
  await assert.rejects(() => session.authenticatedFetch("/api/always-401"), AuthExpiredError);
  assert.equal(refreshCalls, 1);
  assert.equal(businessCalls, 2);
  assert.equal(session.getSnapshot().status, "anonymous");
  assert.equal(expired(), 1);
  assert.deepEqual(messages, [{ type: "expired" }]);
});

test("refresh 401 expires once for concurrent waiters and refresh network errors keep the session", async () => {
  let mode = "ok";
  let refreshCalls = 0;
  const gate = deferred();
  const { session, expired, messages } = makeSession(async (url) => {
    if (url === "/api/auth/refresh") {
      refreshCalls++;
      if (mode === "ok") return json({ data: { token: "access-1", username: "alice" } });
      if (mode === "down") throw new TypeError("offline");
      await gate.promise;
      return json({ message: "expired" }, 401);
    }
    return json({ message: "expired" }, 401);
  });
  await session.initializeAuth();
  refreshCalls = 0;
  mode = "down";
  await assert.rejects(() => session.authenticatedFetch("/api/data"), AuthUnavailableError);
  assert.equal(session.getSnapshot().status, "authenticated");
  assert.equal(session.getAccessToken(), "access-1");
  assert.equal(expired(), 0);
  assert.equal(refreshCalls, 1);

  mode = "expired";
  const one = session.authenticatedFetch("/api/one");
  const two = session.authenticatedFetch("/api/two");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(refreshCalls, 2);
  gate.resolve();
  const results = await Promise.allSettled([one, two]);
  assert.deepEqual(
    results.map((result) => result.status),
    ["rejected", "rejected"],
  );
  assert.ok(results.every((result) => result.reason instanceof AuthExpiredError));
  assert.equal(session.getSnapshot().status, "anonymous");
  assert.equal(expired(), 1);
  assert.deepEqual(messages, [{ type: "expired" }]);
});

test("logout is immediate locally and a pending marker blocks auto-login until revocation is confirmed", async () => {
  let logoutOnline = false;
  let loggedOut = false;
  let refreshCalls = 0;
  const storage = memoryStorage({ username: "alice" });
  const fetchImpl = async (url) => {
    if (url === "/api/auth/logout") {
      if (!logoutOnline) throw new TypeError("offline");
      loggedOut = true;
      return json({ data: { message: "已退出登录" } });
    }
    if (url === "/api/auth/refresh") {
      refreshCalls++;
      if (loggedOut) return json({ message: "未登录或登录已过期" }, 401);
      return json({ data: { token: "should-not-be-used", username: "alice" } });
    }
    if (url === "/api/auth/login") {
      loggedOut = false;
      return json({ data: { token: "new-access", username: "alice" } });
    }
    return json({ data: [] });
  };
  const first = makeSession(fetchImpl, { storage });
  // Establish an authenticated memory state.
  const login = await first.session.loginWithPassword("alice", "secret", true);
  assert.equal(login.token, "new-access");
  refreshCalls = 0;
  first.messages.length = 0;
  await first.session.logoutSession();
  assert.equal(first.session.getSnapshot().status, "anonymous");
  assert.equal(storage.getItem(PENDING_LOGOUT_KEY), "1");
  assert.deepEqual(first.messages, [{ type: "logout" }]);
  assert.equal(
    [...storage.values.values()].some((value) => value.includes("new-access")),
    false,
  );

  // A fresh page load must retry logout, not refresh, while the marker exists.
  const second = makeSession(fetchImpl, { storage });
  const blocked = await second.session.initializeAuth();
  assert.equal(blocked.status, "anonymous");
  assert.equal(refreshCalls, 0);
  assert.equal(storage.getItem(PENDING_LOGOUT_KEY), "1");

  logoutOnline = true;
  const third = makeSession(fetchImpl, { storage });
  const recovered = await third.session.initializeAuth();
  assert.equal(recovered.status, "anonymous");
  assert.equal(storage.getItem(PENDING_LOGOUT_KEY), null);
  assert.equal(refreshCalls, 0);

  // An explicit new login is a new session and clears the pending marker.
  await first.session.logoutSession();
  assert.equal(storage.getItem(PENDING_LOGOUT_KEY), null);
  logoutOnline = false;
  await third.session.logoutSession();
  assert.equal(storage.getItem(PENDING_LOGOUT_KEY), "1");
  await third.session.loginWithPassword("alice", "secret", false);
  assert.equal(storage.getItem(PENDING_LOGOUT_KEY), null);
  assert.equal(third.session.getSnapshot().status, "authenticated");
});

test("a refresh response arriving after logout cannot restore the authenticated state", async () => {
  const gate = deferred();
  let initial = true;
  let logoutCalls = 0;
  const { session, storage, expired } = makeSession(async (url) => {
    if (url === "/api/auth/refresh") {
      if (initial) {
        initial = false;
        return json({ data: { token: "initial-access", username: "alice" } });
      }
      await gate.promise;
      return json({ data: { token: "late-rotated-access", username: "alice" } });
    }
    if (url === "/api/auth/logout") {
      logoutCalls++;
      return json({ data: { message: "已退出登录" } });
    }
    return json({ data: [] });
  });
  await session.initializeAuth();
  const refreshing = session.refreshAccessToken();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await session.logoutSession();
  assert.equal(session.getSnapshot().status, "anonymous");
  gate.resolve();
  await assert.rejects(refreshing, AuthExpiredError);
  assert.equal(session.getSnapshot().status, "anonymous");
  assert.equal(session.getAccessToken(), null);
  assert.equal(storage.getItem(PENDING_LOGOUT_KEY), null);
  assert.equal(logoutCalls, 1);
  assert.equal(expired(), 0);
});

test("an unconfirmed logout blocks refresh triggered by a stale business 401", async () => {
  let initialized = false;
  let refreshCalls = 0;
  const { session, storage, expired } = makeSession(async (url) => {
    if (url === "/api/auth/refresh") {
      refreshCalls++;
      return json({
        data: { token: initialized ? "resurrected-access" : "access-1", username: "alice" },
      });
    }
    if (url === "/api/auth/logout") throw new TypeError("offline");
    return json({ message: "expired" }, 401);
  });
  await session.initializeAuth();
  initialized = true;
  await session.logoutSession();
  const callsAfterLogout = refreshCalls;
  await assert.rejects(() => session.authenticatedFetch("/api/stale"), AuthExpiredError);
  await assert.rejects(() => session.refreshAccessToken(), AuthExpiredError);
  assert.equal(refreshCalls, callsAfterLogout);
  assert.equal(storage.getItem(PENDING_LOGOUT_KEY), "1");
  assert.equal(session.getSnapshot().status, "anonymous");
  assert.equal(session.getAccessToken(), null);
  assert.equal(expired(), 0);
});

test("login in one tab restores an anonymous tab through the shared refresh cookie", async () => {
  let receiveInSecondTab;
  const messages = [];
  const first = makeSession(
    async (url) =>
      url === "/api/auth/login"
        ? json({ data: { token: "first-tab-access", username: "alice" } })
        : json({ data: [] }),
    { broadcast: (message) => messages.push(message) },
  );
  const second = makeSession(
    async (url) =>
      url === "/api/auth/refresh"
        ? json({ data: { token: "second-tab-access", username: "alice" } })
        : json({ data: [] }),
    {
      subscribe: (handler) => {
        receiveInSecondTab = handler;
      },
    },
  );
  await first.session.loginWithPassword("alice", "secret", false);
  assert.deepEqual(messages, [{ type: "login" }]);
  receiveInSecondTab({ type: "login" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(second.session.getSnapshot().status, "authenticated");
  assert.equal(second.session.getAccessToken(), "second-tab-access");
});

test("login notification retries after this tab's older anonymous startup refresh finishes", async () => {
  const gate = deferred();
  let refreshCalls = 0;
  let receive;
  const second = makeSession(
    async (url) => {
      if (url !== "/api/auth/refresh") return json({ data: [] });
      refreshCalls++;
      if (refreshCalls === 1) {
        await gate.promise;
        return json({ message: "no cookie when this request started" }, 401);
      }
      return json({ data: { token: "after-login-access", username: "alice" } });
    },
    {
      subscribe: (handler) => {
        receive = handler;
      },
    },
  );
  const startup = second.session.initializeAuth();
  await new Promise((resolve) => setTimeout(resolve, 0));
  receive({ type: "login" });
  gate.resolve();
  await startup;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(refreshCalls, 2);
  assert.equal(second.session.getSnapshot().status, "authenticated");
  assert.equal(second.session.getAccessToken(), "after-login-access");
});

test("fallback cross-tab lease is renewed while a slow refresh is still running", async () => {
  const storage = memoryStorage();
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    const mine = calls;
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, mine === 1 ? 90 : 10));
    active--;
    return json({ data: { token: `token-${mine}`, username: "alice" } });
  };
  const first = makeSession(fetchImpl, { storage, locks: null, lockLeaseMs: 30 });
  const second = makeSession(fetchImpl, { storage, locks: null, lockLeaseMs: 30 });
  const one = first.session.refreshAccessToken();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const two = second.session.refreshAccessToken();
  const results = await Promise.all([one, two]);
  assert.deepEqual(results, ["token-1", "token-2"]);
  assert.equal(calls, 2);
  assert.equal(maxActive, 1);
  assert.equal(storage.getItem("islet.auth.refresh-lock"), null);
});

test("another tab's logout clears this tab without calling the server again", async () => {
  let receive;
  let fetches = 0;
  const { session } = makeSession(
    async () => {
      fetches++;
      return json({ data: { token: "access", username: "alice" } });
    },
    {
      subscribe: (handler) => {
        receive = handler;
      },
    },
  );
  await session.initializeAuth();
  fetches = 0;
  receive({ type: "logout" });
  assert.equal(session.getSnapshot().status, "anonymous");
  assert.equal(session.getAccessToken(), null);
  assert.equal(fetches, 0);
});

test("an already anonymous tab does not show another tab's expiry warning", async () => {
  let receive;
  const { session, expired } = makeSession(async () => json({ message: "expired" }, 401), {
    subscribe: (handler) => {
      receive = handler;
    },
  });
  await session.initializeAuth();
  receive({ type: "expired" });
  assert.equal(session.getSnapshot().status, "anonymous");
  assert.equal(expired(), 0);
});
