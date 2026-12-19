import { CanActivate, ExecutionContext, Injectable, createParamDecorator } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import type { Request } from "express";
import { InjectRepository } from "@nestjs/typeorm";
import { User } from "./entities/user.entity";
import type { UserRepository } from "./user-repository";
import { ApiError } from "../../common/api-error";
import { AuthSessionService } from "./auth-session.service";

export type AuthRequest = Request & { userId: number; sessionId: string };

const PUBLIC_PATHS = [
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/refresh",
  "/api/auth/logout",
];

export const UserId = createParamDecorator(
  (_data: unknown, context: ExecutionContext) =>
    context.switchToHttp().getRequest<AuthRequest>().userId,
);

export const SessionId = createParamDecorator(
  (_data: unknown, context: ExecutionContext) =>
    context.switchToHttp().getRequest<AuthRequest>().sessionId,
);

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    @InjectRepository(User) private readonly users: UserRepository,
    private readonly sessions: AuthSessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthRequest>();
    if (req.method === "OPTIONS" || PUBLIC_PATHS.includes(req.path)) return true;
    try {
      if (!req.headers.authorization?.startsWith("Bearer ")) throw new Error();
      const claims = this.jwt.verify(req.headers.authorization.slice(7), { algorithms: ["HS256"] });
      if (
        claims.type !== "access" ||
        !Number.isSafeInteger(claims.userId) ||
        typeof claims.sid !== "string" ||
        !/^[a-f0-9]{64}$/.test(claims.sid)
      )
        throw new Error();
      const [session, user] = await Promise.all([
        this.sessions.findActive(claims.sid, claims.userId, Date.now()),
        this.users.findOneBy({ id: claims.userId }),
      ]);
      if (!session || !user) throw new Error();
      req.userId = claims.userId;
      req.sessionId = claims.sid;
      return true;
    } catch {
      throw new ApiError(401, "未登录或登录已过期");
    }
  }
}
