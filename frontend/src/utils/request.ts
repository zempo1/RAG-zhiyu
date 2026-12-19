import axios, { AxiosHeaders } from "axios";
import { toast } from "../composables/useToast";
import { AuthExpiredError } from "./auth-core";
import { expireSession, getAccessToken, renewAccessToken } from "./auth-session";

declare module "axios" {
  interface AxiosRequestConfig {
    silentError?: boolean;
    _authRetried?: boolean;
    _authToken?: string | null;
  }
}

const AUTH_FLOW_PATHS = [
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/refresh",
  "/api/auth/logout",
];

function isAuthFlow(url?: string) {
  return !!url && AUTH_FLOW_PATHS.some((path) => url.endsWith(path));
}

/** Only exposes the in-memory access token for callers that cannot use the shared retry helpers. */
export function getAuthHeaders(): Record<string, string> {
  const token = getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Final auth failure path shared by Axios and other transports. */
export function handleUnauthorized() {
  expireSession();
}

const service = axios.create({
  baseURL: "",
  timeout: 30000,
  headers: {
    "Content-Type": "application/json",
  },
});

service.interceptors.request.use(
  (config) => {
    const token = getAccessToken();
    config._authToken = token;
    if (token) config.headers.set("Authorization", `Bearer ${token}`);
    else config.headers.delete("Authorization");
    return config;
  },
  (error) => Promise.reject(error),
);

service.interceptors.response.use(
  (response) => {
    // 后端统一返回 {code, data, message}，此处解包出 data 供业务直接使用
    const body = response.data as { code?: number; data?: unknown };
    return (body?.data ?? response.data) as any;
  },
  async (error) => {
    if (axios.isCancel(error)) return Promise.reject(error);
    const config = error.config as
      | (typeof error.config & { _authRetried?: boolean; _authToken?: string | null })
      | undefined;
    if (error.response?.status === 401 && !isAuthFlow(config?.url)) {
      if (config && !config._authRetried) {
        config._authRetried = true;
        try {
          const fresh = await renewAccessToken(config._authToken ?? null);
          config.headers = AxiosHeaders.from(config.headers);
          config.headers.set("Authorization", `Bearer ${fresh}`);
          return service.request(config);
        } catch (refreshError) {
          if (!(refreshError instanceof AuthExpiredError) && !config.silentError) {
            toast.error(
              (refreshError as { message?: string })?.message || "登录状态续期失败，请稍后重试",
            );
          }
          return Promise.reject(refreshError);
        }
      }
      expireSession();
      return Promise.reject(error);
    }
    if (error.response?.status === 401 && isAuthFlow(config?.url)) {
      return Promise.reject(error);
    }
    if (!config?.silentError) {
      const msg = error.response?.data?.message || error.message || "请求错误";
      toast.error(msg);
    }
    return Promise.reject(error);
  },
);

export default service;
