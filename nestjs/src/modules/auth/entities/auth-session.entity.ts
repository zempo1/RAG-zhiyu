import { Entity, Column, PrimaryColumn, Generated } from "typeorm";

const bigintNumber = {
  to: (value: number | null | undefined) => value,
  from: (value: string | number | null) => {
    if (value == null) return null;
    const result = Number(value);
    if (!Number.isSafeInteger(result))
      throw new Error("Database ID exceeds JavaScript safe integer range");
    return result;
  },
};

/** Server-side refresh session. Only a hash of the current refresh token is stored. */
@Entity("auth_session")
export class AuthSession {
  @PrimaryColumn({ type: "bigint", transformer: bigintNumber })
  @Generated("increment")
  id: number;

  @Column({ type: "varchar", length: 64, unique: true, name: "session_id" })
  sessionId: string;

  @Column({ type: "bigint", name: "user_id", transformer: bigintNumber })
  userId: number;

  @Column({ type: "varchar", length: 64, name: "token_hash" })
  tokenHash: string;

  @Column({ type: "bigint", name: "expires_at", transformer: bigintNumber })
  expiresAt: number;

  @Column({ type: "bigint", nullable: true, name: "revoked_at", transformer: bigintNumber })
  revokedAt: number | null;

  @Column({ type: "bigint", name: "created_at", transformer: bigintNumber })
  createdAt: number;
}
