import "reflect-metadata";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { configureApp } from "../src/bootstrap";
import { TaskQueueRuntime } from "../src/modules/tasks/queue/task-queue.runtime";
import { Store } from "../src/persistence/store";
import { MemoryStore } from "../src/persistence/memory.store";
import { AuthSessionService } from "../src/modules/auth/auth-session.service";
import { newRefreshToken } from "../src/modules/auth/auth-tokens";
import { AuthService } from "../src/modules/auth/auth.service";
import { jest } from "@jest/globals";

function refreshSetCookie(headers: Record<string, any>): string {
  const values: string[] = Array.isArray(headers["set-cookie"])
    ? headers["set-cookie"]
    : headers["set-cookie"]
      ? [headers["set-cookie"]]
      : [];
  return values.find((value) => value.startsWith("islet_refresh=")) || "";
}

function cookiePair(setCookie: string): string {
  return setCookie.split(";")[0];
}

describe("dual-token auto login", () => {
  let app: any;
  let http: any;

  beforeAll(async () => {
    process.env.STORAGE_DRIVER = "memory";
    process.env.VECTOR_DRIVER = "memory";
    process.env.QUEUE_DRIVER = "memory";
    process.env.JWT_SECRET = "auth-sessions-test-secret-at-least-32-chars";
    delete process.env.AUTH_COOKIE_SECURE;
    const { AppModule } = await import("../src/app.module");
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(TaskQueueRuntime)
      .useValue({})
      .compile();
    app = module.createNestApplication();
    configureApp(app);
    await app.init();
    http = app.getHttpServer();
  });

  afterAll(async () => {
    await app?.close();
  });

  const register = (username: string) =>
    request(http).post("/api/auth/register").send({ username, password: "secret123" });

  it("issues a 1-day persistent cookie by default and a 7-day cookie when autoLogin is checked", async () => {
    const registered = await register("cookie-user").expect(200);
    expect(Object.keys(registered.body.data).sort()).toEqual(["token", "username"]);
    const registerCookie = refreshSetCookie(registered.headers);
    expect(registerCookie).toMatch(/islet_refresh=v1\.[a-f0-9]{64}\.[A-Za-z0-9_-]{43}/);
    expect(registerCookie).toContain("Max-Age=86400");
    expect(registerCookie).toContain("Path=/api/auth");
    expect(registerCookie).toContain("HttpOnly");
    expect(registerCookie).toContain("SameSite=Strict");
    expect(registerCookie).not.toContain("Secure");

    const normal = await request(http)
      .post("/api/auth/login")
      .send({ username: "cookie-user", password: "secret123" })
      .expect(200);
    expect(refreshSetCookie(normal.headers)).toContain("Max-Age=86400");
    expect(JSON.stringify(normal.body)).not.toContain("refreshToken");

    const remembered = await request(http)
      .post("/api/auth/login")
      .send({ username: "cookie-user", password: "secret123", autoLogin: true })
      .expect(200);
    expect(refreshSetCookie(remembered.headers)).toContain("Max-Age=604800");
    const claims = JSON.parse(
      Buffer.from(remembered.body.data.token.split(".")[1], "base64url").toString("utf8"),
    );
    expect(claims).toMatchObject({ type: "access", userId: expect.any(Number) });
    expect(claims.sid).toMatch(/^[a-f0-9]{64}$/);
    expect(claims.exp - claims.iat).toBe(15 * 60);
  });

  it("rotates the refresh token and revokes the session when an old token is replayed", async () => {
    await register("rotation-user").expect(200);
    const agent = request.agent(http);
    const login = await agent
      .post("/api/auth/login")
      .send({ username: "rotation-user", password: "secret123", autoLogin: true })
      .expect(200);
    const oldCookie = cookiePair(refreshSetCookie(login.headers));

    const refreshed = await agent.post("/api/auth/refresh").expect(200);
    const newSetCookie = refreshSetCookie(refreshed.headers);
    expect(newSetCookie).toContain("HttpOnly");
    expect(newSetCookie).toMatch(/Max-Age=(6047\d\d|604800)/);
    expect(cookiePair(newSetCookie)).not.toBe(oldCookie);
    const newToken = refreshed.body.data.token;
    await request(http)
      .get("/api/knowledge-bases")
      .set("Authorization", "Bearer " + newToken)
      .expect(200);

    const replay = await request(http)
      .post("/api/auth/refresh")
      .set("Cookie", oldCookie)
      .expect(401);
    expect(refreshSetCookie(replay.headers)).toContain("Max-Age=0");

    await agent.post("/api/auth/refresh").expect(401);
    await request(http)
      .get("/api/knowledge-bases")
      .set("Authorization", "Bearer " + newToken)
      .expect(401);
  });

  it("rejects expired sessions for both access and refresh without accepting legacy tokens", async () => {
    const registered = await register("expiry-user").expect(200);
    const token = registered.body.data.token;
    const cookie = cookiePair(refreshSetCookie(registered.headers));
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    const store = app.get(Store);
    const session = (await store.list("authSessions")).find((row) => row.userId === claims.userId);
    await store.save("authSessions", { id: session.id, expiresAt: Date.now() - 1 });
    await request(http)
      .get("/api/knowledge-bases")
      .set("Authorization", "Bearer " + token)
      .expect(401);
    const refreshed = await request(http)
      .post("/api/auth/refresh")
      .set("Cookie", cookie)
      .expect(401);
    expect(refreshSetCookie(refreshed.headers)).toContain("Max-Age=0");

    const { JwtService } = await import("@nestjs/jwt");
    const legacy = new JwtService({ secret: process.env.JWT_SECRET }).sign({
      userId: 1,
      sub: "expiry-user",
    });
    await request(http)
      .get("/api/knowledge-bases")
      .set("Authorization", "Bearer " + legacy)
      .expect(401);
  });

  it("logs out only the current session and makes its access token unusable immediately", async () => {
    await register("logout-user").expect(200);
    const first = request.agent(http);
    const second = request.agent(http);
    const login1 = await first
      .post("/api/auth/login")
      .send({ username: "logout-user", password: "secret123" })
      .expect(200);
    const login2 = await second
      .post("/api/auth/login")
      .send({ username: "logout-user", password: "secret123", autoLogin: true })
      .expect(200);
    const loggedOut = await first.post("/api/auth/logout").expect(200);
    expect(refreshSetCookie(loggedOut.headers)).toContain("Max-Age=0");
    await request(http)
      .get("/api/knowledge-bases")
      .set("Authorization", "Bearer " + login1.body.data.token)
      .expect(401);
    await first.post("/api/auth/refresh").expect(401);
    await request(http)
      .get("/api/knowledge-bases")
      .set("Authorization", "Bearer " + login2.body.data.token)
      .expect(200);
    await second.post("/api/auth/refresh").expect(200);
    await request(http).post("/api/auth/logout").expect(200);
  });

  it("revokes the rotated session when logout carries the previous refresh token", async () => {
    await register("logout-race-user").expect(200);
    const agent = request.agent(http);
    const login = await agent
      .post("/api/auth/login")
      .send({ username: "logout-race-user", password: "secret123", autoLogin: true })
      .expect(200);
    const oldCookie = cookiePair(refreshSetCookie(login.headers));
    const refreshed = await agent.post("/api/auth/refresh").expect(200);
    const newToken = refreshed.body.data.token;
    await request(http).post("/api/auth/logout").set("Cookie", oldCookie).expect(200);
    await request(http)
      .get("/api/knowledge-bases")
      .set("Authorization", "Bearer " + newToken)
      .expect(401);
    await agent.post("/api/auth/refresh").expect(401);
  });

  it("does not clear the refresh cookie when logout storage fails, so a retry can still revoke", async () => {
    const registered = await register("logout-failure-user").expect(200);
    const cookie = cookiePair(refreshSetCookie(registered.headers));
    const auth = app.get(AuthService);
    const spy = jest.spyOn(auth, "logout").mockRejectedValueOnce(new Error("storage unavailable"));
    const failed = await request(http).post("/api/auth/logout").set("Cookie", cookie).expect(500);
    expect(refreshSetCookie(failed.headers)).toBe("");
    spy.mockRestore();
    await request(http).post("/api/auth/logout").set("Cookie", cookie).expect(200);
    await request(http)
      .get("/api/knowledge-bases")
      .set("Authorization", "Bearer " + registered.body.data.token)
      .expect(401);
  });

  it("keeps the current session on password change and revokes every other session", async () => {
    await register("password-user").expect(200);
    const current = request.agent(http);
    const other = request.agent(http);
    const mine = await current
      .post("/api/auth/login")
      .send({ username: "password-user", password: "secret123" })
      .expect(200);
    const theirs = await other
      .post("/api/auth/login")
      .send({ username: "password-user", password: "secret123", autoLogin: true })
      .expect(200);
    await current
      .post("/api/auth/change-password")
      .set("Authorization", "Bearer " + mine.body.data.token)
      .send({ oldPassword: "secret123", newPassword: "new-secret123" })
      .expect(200);
    await request(http)
      .get("/api/knowledge-bases")
      .set("Authorization", "Bearer " + mine.body.data.token)
      .expect(200);
    await current.post("/api/auth/refresh").expect(200);
    await request(http)
      .get("/api/knowledge-bases")
      .set("Authorization", "Bearer " + theirs.body.data.token)
      .expect(401);
    await other.post("/api/auth/refresh").expect(401);
    await request(http)
      .post("/api/auth/login")
      .send({ username: "password-user", password: "secret123" })
      .expect(401);
    await request(http)
      .post("/api/auth/login")
      .send({ username: "password-user", password: "new-secret123" })
      .expect(200);
  });

  it("allows only one concurrent rotation to succeed in memory mode", async () => {
    const store = new MemoryStore();
    const sessions = new AuthSessionService(store);
    const initial = newRefreshToken();
    const now = Date.now();
    await sessions.create({
      sessionId: initial.sessionId,
      userId: 7,
      tokenHash: initial.hash,
      expiresAt: now + 86400000,
      createdAt: now,
    });
    const next = [newRefreshToken(initial.sessionId), newRefreshToken(initial.sessionId)];
    const results = await Promise.all(
      next.map((token) => sessions.rotate(initial.sessionId, initial.hash, token.hash, now + 1)),
    );
    expect(results.map((result) => result.status).sort()).toEqual(["reused", "rotated"]);
    expect(await sessions.findActive(initial.sessionId, 7, now + 2)).toBeNull();
  });
});
