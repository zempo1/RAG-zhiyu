/** 实现业务处理；所属能力：用户注册、登录、双令牌会话和账号资料管理。 */
import { Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { compare, hash } from "bcryptjs";
import { InjectRepository } from "@nestjs/typeorm";
import { User } from "./entities/user.entity";
import type { UserRepository } from "./user-repository";
import { ApiError } from "../../common/api-error";
import { AuthSessionService } from "./auth-session.service";
import { autoLoginDuration, newRefreshToken, parseRefreshToken } from "./auth-tokens";

const EXPIRED_MESSAGE = "未登录或登录已过期";

export interface IssuedSession {
  token: string;
  username: string;
  refreshToken: string;
  refreshMaxAgeMs: number;
}

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(User) private readonly users: UserRepository,
    private readonly jwt: JwtService,
    private readonly sessions: AuthSessionService,
  ) {}

  private accessToken(user: User, sessionId: string) {
    return this.jwt.sign({
      userId: user.id,
      sub: user.username,
      type: "access",
      sid: sessionId,
    });
  }

  private async issueSession(user: User, autoLogin: boolean): Promise<IssuedSession> {
    const now = Date.now();
    const duration = autoLoginDuration(autoLogin);
    const refresh = newRefreshToken();
    await this.sessions.create({
      sessionId: refresh.sessionId,
      userId: user.id,
      tokenHash: refresh.hash,
      expiresAt: now + duration,
      createdAt: now,
    });
    return {
      token: this.accessToken(user, refresh.sessionId),
      username: user.username,
      refreshToken: refresh.raw,
      refreshMaxAgeMs: duration,
    };
  }

  async register(username: string, password: string): Promise<IssuedSession> {
    // 密码仅保存 bcrypt 哈希；登录用 compare 校验，不能通过数据库记录还原明文。
    if (await this.users.findOneBy({ username }))
      throw new ApiError(500, "Registration failed: Username already exists");
    try {
      const user = await this.users.save({
        username,
        password: await hash(password, 10),
        createdAt: new Date(),
      });
      return await this.issueSession(user, false);
    } catch (e: any) {
      throw new ApiError(500, "Registration failed: " + e.message);
    }
  }

  async login(username: string, password: string, autoLogin = false): Promise<IssuedSession> {
    const user = await this.users.findOneBy({ username });
    if (!user) throw new ApiError(401, "用户名不存在");
    if (!(await compare(password, user.password))) throw new ApiError(401, "密码错误");
    return this.issueSession(user, autoLogin === true);
  }

  async refresh(rawToken: string | undefined): Promise<IssuedSession> {
    const parsed = parseRefreshToken(rawToken);
    if (!parsed) throw new ApiError(401, EXPIRED_MESSAGE);
    const next = newRefreshToken(parsed.sessionId);
    const now = Date.now();
    const rotated = await this.sessions.rotate(parsed.sessionId, parsed.hash, next.hash, now);
    if (rotated.status !== "rotated") throw new ApiError(401, EXPIRED_MESSAGE);
    const user = await this.users.findOneBy({ id: rotated.session.userId });
    if (!user) {
      await this.sessions.revokeIfMatches(parsed.sessionId, next.hash, Date.now());
      throw new ApiError(401, EXPIRED_MESSAGE);
    }
    const remaining = rotated.session.expiresAt - Date.now();
    if (remaining <= 0) {
      await this.sessions.revokeIfMatches(parsed.sessionId, next.hash, Date.now());
      throw new ApiError(401, EXPIRED_MESSAGE);
    }
    return {
      token: this.accessToken(user, parsed.sessionId),
      username: user.username,
      refreshToken: next.raw,
      refreshMaxAgeMs: remaining,
    };
  }

  async logout(rawToken: string | undefined): Promise<void> {
    const parsed = parseRefreshToken(rawToken);
    if (!parsed) return;
    await this.sessions.revoke(parsed.sessionId, Date.now());
  }

  async changePassword(
    userId: number,
    oldPassword: string,
    newPassword: string,
    currentSessionId?: string,
  ) {
    const user = (await this.users.findOneBy({ id: userId }))!;
    if (!(await compare(oldPassword, user.password))) throw new ApiError(400, "原密码错误");
    if (newPassword.length < 6) throw new ApiError(400, "新密码长度不能少于6位");
    await this.users.update(userId, { password: await hash(newPassword, 10) });
    await this.sessions.revokeOthers(userId, currentSessionId ?? null, Date.now());
    return { message: "密码修改成功" };
  }

  async changeUsername(userId: number, newUsername: string) {
    if (newUsername.trim().length < 2 || newUsername.length > 20)
      throw new ApiError(400, "用户名长度需要在2-20个字符之间");
    const taken = await this.users.findOneBy({ username: newUsername });
    // 预检查改善错误提示；并发修改仍可能竞争，后面的数据库唯一约束异常也需处理。
    if (taken && taken.id !== userId) throw new ApiError(400, "用户名已被使用");
    try {
      await this.users.update(userId, { username: newUsername });
    } catch (error: any) {
      if (error.code === "ER_DUP_ENTRY") throw new ApiError(400, "用户名已被使用");
      throw error;
    }
    return { message: "用户名修改成功", username: newUsername };
  }
}
