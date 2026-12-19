import type { CookieOptions } from "express";

export const REFRESH_COOKIE = "islet_refresh";
export const REFRESH_COOKIE_PATH = "/api/auth";

export function readRefreshCookie(header: string | undefined): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== REFRESH_COOKIE) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function refreshCookieOptions(maxAgeMs: number, secure: boolean): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "strict",
    secure,
    path: REFRESH_COOKIE_PATH,
    maxAge: Math.max(0, Math.floor(maxAgeMs)),
  };
}

export function clearRefreshCookieOptions(secure: boolean): CookieOptions {
  return {
    httpOnly: true,
    sameSite: "strict",
    secure,
    path: REFRESH_COOKIE_PATH,
  };
}
