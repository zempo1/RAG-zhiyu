import { CredentialsDto } from "./dto/credentials.dto";
import { ChangePasswordDto } from "./dto/change-password.dto";
import { ChangeUsernameDto } from "./dto/change-username.dto";
import { Body, Controller, Post, Req, Res } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Request, Response } from "express";

import { AuthService, type IssuedSession } from "./auth.service";
import { SessionId, UserId } from "./auth.guard";
import {
  clearRefreshCookieOptions,
  readRefreshCookie,
  REFRESH_COOKIE,
  refreshCookieOptions,
} from "./auth-cookie";
import { ApiError } from "../../common/api-error";

@Controller("api/auth")
export class AuthController {
  private readonly secureCookie: boolean;

  constructor(
    private readonly auth: AuthService,
    config: ConfigService,
  ) {
    this.secureCookie = config.get("AUTH_COOKIE_SECURE") === true;
  }

  private sendSession(res: Response, session: IssuedSession) {
    res.cookie(
      REFRESH_COOKIE,
      session.refreshToken,
      refreshCookieOptions(session.refreshMaxAgeMs, this.secureCookie),
    );
    res.setHeader("Cache-Control", "no-store");
    return { token: session.token, username: session.username };
  }

  private clearRefreshCookie(res: Response) {
    res.cookie(REFRESH_COOKIE, "", {
      ...clearRefreshCookieOptions(this.secureCookie),
      maxAge: 0,
    });
  }

  @Post("register")
  async register(@Body() body: CredentialsDto, @Res({ passthrough: true }) res: Response) {
    return this.sendSession(res, await this.auth.register(body.username, body.password));
  }

  @Post("login")
  async login(@Body() body: CredentialsDto, @Res({ passthrough: true }) res: Response) {
    return this.sendSession(
      res,
      await this.auth.login(body.username, body.password, body.autoLogin === true),
    );
  }

  @Post("refresh")
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    try {
      return this.sendSession(res, await this.auth.refresh(readRefreshCookie(req.headers.cookie)));
    } catch (error) {
      if (error instanceof ApiError && error.getStatus() === 401) this.clearRefreshCookie(res);
      throw error;
    }
  }

  @Post("logout")
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(readRefreshCookie(req.headers.cookie));
    this.clearRefreshCookie(res);
    res.setHeader("Cache-Control", "no-store");
    return { message: "已退出登录" };
  }

  @Post("change-password")
  password(
    @UserId() user: number,
    @SessionId() session: string,
    @Body() body: ChangePasswordDto,
  ) {
    return this.auth.changePassword(user, body.oldPassword, body.newPassword, session);
  }

  @Post("change-username")
  username(@UserId() user: number, @Body() body: ChangeUsernameDto) {
    return this.auth.changeUsername(user, body.newUsername);
  }
}
