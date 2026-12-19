import { Injectable } from "@nestjs/common";
import { Store } from "../../persistence/store";
import type { AuthSession } from "./entities/auth-session.entity";
import { refreshHashesEqual } from "./auth-tokens";

export type RotateSessionResult =
  { status: "rotated"; session: AuthSession } | { status: "reused" } | { status: "inactive" };

/** Refresh-session storage shared by MySQL and the in-memory test driver. */
@Injectable()
export class AuthSessionService {
  constructor(private readonly store: Store) {}

  async create(input: {
    sessionId: string;
    userId: number;
    tokenHash: string;
    expiresAt: number;
    createdAt: number;
  }): Promise<void> {
    await this.store.save("authSessions", { ...input, revokedAt: null });
  }

  async findActive(sessionId: string, userId: number, now: number): Promise<AuthSession | null> {
    const row = (await this.store.list("authSessions", { sessionId }))[0] as
      AuthSession | undefined;
    return row && row.userId === userId && row.revokedAt == null && row.expiresAt > now
      ? row
      : null;
  }

  async rotate(
    sessionId: string,
    expectedHash: string,
    newHash: string,
    now: number,
  ): Promise<RotateSessionResult> {
    return this.store.transaction(async (tx) => {
      const [row] = (await tx.list("authSessions", { sessionId })) as AuthSession[];
      if (!row) return { status: "inactive" };
      const locked = (await tx.lock("authSessions", row.id)) as AuthSession | undefined;
      if (!locked || locked.revokedAt != null || locked.expiresAt <= now)
        return { status: "inactive" };
      if (!refreshHashesEqual(locked.tokenHash, expectedHash)) {
        await tx.save("authSessions", { id: locked.id, revokedAt: now });
        return { status: "reused" };
      }
      await tx.save("authSessions", { id: locked.id, tokenHash: newHash });
      return { status: "rotated", session: locked };
    });
  }

  async revokeIfMatches(sessionId: string, expectedHash: string, now: number): Promise<boolean> {
    return this.store.transaction(async (tx) => {
      const [row] = (await tx.list("authSessions", { sessionId })) as AuthSession[];
      if (!row) return false;
      const locked = (await tx.lock("authSessions", row.id)) as AuthSession | undefined;
      if (
        !locked ||
        locked.revokedAt != null ||
        locked.expiresAt <= now ||
        !refreshHashesEqual(locked.tokenHash, expectedHash)
      )
        return false;
      await tx.save("authSessions", { id: locked.id, revokedAt: now });
      return true;
    });
  }

  /** Logout identifies the session by its unguessable id, so a just-rotated token still revokes it. */
  async revoke(sessionId: string, now: number): Promise<boolean> {
    return this.store.transaction(async (tx) => {
      const [row] = (await tx.list("authSessions", { sessionId })) as AuthSession[];
      if (!row) return false;
      const locked = (await tx.lock("authSessions", row.id)) as AuthSession | undefined;
      if (!locked || locked.revokedAt != null) return false;
      await tx.save("authSessions", { id: locked.id, revokedAt: now });
      return true;
    });
  }

  async revokeOthers(userId: number, keepSessionId: string | null, now: number): Promise<void> {
    await this.store.transaction(async (tx) => {
      const rows = (await tx.list("authSessions", { userId })) as AuthSession[];
      for (const row of rows) {
        if (row.sessionId === keepSessionId || row.revokedAt != null) continue;
        const locked = (await tx.lock("authSessions", row.id)) as AuthSession | undefined;
        if (locked && locked.revokedAt == null)
          await tx.save("authSessions", { id: locked.id, revokedAt: now });
      }
    });
  }
}
