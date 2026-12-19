import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const DEFAULT_AUTO_LOGIN_MS = 24 * 60 * 60 * 1000;
export const EXTENDED_AUTO_LOGIN_MS = 7 * 24 * 60 * 60 * 1000;

export function autoLoginDuration(autoLogin?: boolean): number {
  return autoLogin === true ? EXTENDED_AUTO_LOGIN_MS : DEFAULT_AUTO_LOGIN_MS;
}

export function hashRefreshToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export interface RefreshTokenPair {
  sessionId: string;
  raw: string;
  hash: string;
}

/** The session id is public within the HttpOnly token; only the random secret protects it. */
export function newRefreshToken(sessionId = randomBytes(32).toString("hex")): RefreshTokenPair {
  const secret = randomBytes(32).toString("base64url");
  const raw = `v1.${sessionId}.${secret}`;
  return { sessionId, raw, hash: hashRefreshToken(raw) };
}

export function parseRefreshToken(
  rawToken: string | undefined,
): { sessionId: string; hash: string } | null {
  if (!rawToken) return null;
  const match = /^v1\.([a-f0-9]{64})\.[A-Za-z0-9_-]{43}$/.exec(rawToken);
  if (!match) return null;
  return { sessionId: match[1], hash: hashRefreshToken(rawToken) };
}

export function refreshHashesEqual(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}
