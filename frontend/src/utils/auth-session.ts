import { ref, readonly } from "vue";
import { toast } from "../composables/useToast";
import { createAuthSession, type AuthMessage, type AuthSnapshot } from "./auth-core";

const state = ref<AuthSnapshot>({ status: "checking", token: null, username: "" });
const storage = (() => {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
})();
const channel =
  typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("islet-auth") : undefined;
const AUTH_EVENT_KEY = "islet.auth.event";

function broadcast(message: AuthMessage) {
  if (channel) {
    channel.postMessage(message);
    return;
  }
  try {
    storage?.setItem(
      AUTH_EVENT_KEY,
      JSON.stringify({ ...message, nonce: `${Date.now()}-${Math.random()}` }),
    );
  } catch {
    /* Cross-tab notification is best-effort when storage is unavailable. */
  }
}

function subscribe(handler: (message: AuthMessage) => void): (() => void) | void {
  if (channel) {
    const listener = (event: MessageEvent<AuthMessage>) => handler(event.data);
    channel.addEventListener("message", listener);
    return () => channel.removeEventListener("message", listener);
  }
  if (typeof window === "undefined") return;
  const listener = (event: StorageEvent) => {
    if (event.key !== AUTH_EVENT_KEY || !event.newValue) return;
    try {
      const data = JSON.parse(event.newValue) as AuthMessage;
      if (data && ["login", "logout", "expired"].includes(data.type)) handler(data);
    } catch {
      /* Ignore malformed notifications from older tabs. */
    }
  };
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}

const locks =
  typeof navigator !== "undefined" && navigator.locks
    ? {
        request<T>(name: string, callback: () => Promise<T>): Promise<T> {
          return navigator.locks.request(name, callback) as Promise<T>;
        },
      }
    : null;

const session = createAuthSession({
  fetch: (input, init) => fetch(input, init),
  storage,
  locks,
  broadcast,
  subscribe,
  onStateChange: (snapshot) => {
    state.value = snapshot;
  },
  onExpired: () => {
    toast.error("登录已过期，请重新登录");
  },
});

export const authState = readonly(state);
export const initializeAuth = session.initializeAuth;
export const ensureAuthInitialized = session.ensureAuthInitialized;
export const loginWithPassword = session.loginWithPassword;
export const registerAccount = session.registerAccount;
export const logoutSession = session.logoutSession;
export const refreshAccessToken = session.refreshAccessToken;
export const renewAccessToken = session.renewAccessToken;
export const authenticatedFetch = session.authenticatedFetch;
export const expireSession = session.expireSession;
export const getAccessToken = session.getAccessToken;
