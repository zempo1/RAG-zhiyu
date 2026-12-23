import "reflect-metadata";
import { Test } from "@nestjs/testing";
import { INestApplication } from "@nestjs/common";
import request from "supertest";
import { configureApp } from "../src/bootstrap";
import { EmbeddingsService } from "../src/modules/embeddings/embeddings.service";
import { LlmService } from "../src/modules/llm/llm.service";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { ConfigService } from "@nestjs/config";
import { QaTasksService } from "../src/modules/tasks/qa/qa-tasks.service";
import { SummaryService } from "../src/modules/rag/summary.service";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { Store } from "../src/persistence/store";
import { PageAssetsService } from "../src/modules/documents/originals/page-assets.service";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IndexingService } from "../src/modules/documents/indexing/indexing.service";
import { TaskQueueRuntime } from "../src/modules/tasks/queue/task-queue.runtime";
import { agentLlmFixture } from "./helpers/agent-llm.fixture";
import { MindMapsService } from "../src/modules/mindmaps/mindmaps.service";
import { createCanvas } from "@napi-rs/canvas";

describe("existing Vue API contract", () => {
  let app: INestApplication;
  let token: string;
  let other: string;
  let doc: number;
  let directory: string;
  let failLlm = false;
  let slowStream = false;
  let observeAbort: () => void = () => undefined;
  let finalCalls = 0;
  const auth = () => ({ Authorization: `Bearer ${token}` });
  beforeAll(async () => {
    process.env.STORAGE_DRIVER = "memory";
    process.env.VECTOR_DRIVER = "memory";
    process.env.QUEUE_DRIVER = "memory";
    process.env.INDEX_RETENTION_MS = "0";
    process.env.JWT_SECRET = "test-secret-32-characters-or-longer";
    directory = await mkdtemp(join(tmpdir(), "rag-api-e2e-"));
    process.env.UPLOAD_TEMP_DIR = join(directory, "chunks");
    process.env.ORIGINALS_DIR = join(directory, "originals");
    process.env.PAGE_ASSETS_DIR = join(directory, "pages");
    const { AppModule } = await import("../src/app.module");
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(TaskQueueRuntime)
      .useValue({})
      .overrideProvider(EmbeddingsService)
      .useValue({
        embedDocuments: async (texts: string[]) => texts.map(() => [1, ...Array(1023).fill(0)]),
        embedQuery: async () => [1, ...Array(1023).fill(0)],
      })
      .overrideProvider(LlmService)
      .useValue(
        agentLlmFixture({
          complete: async (prompt: string) => {
            if (failLlm) throw new Error("upstream unavailable");
            if (prompt.startsWith("你是中文文档知识结构整理助手"))
              return '{"root":{"data":{"text":"测试"},"children":[]}}';
            if (prompt.includes("Flashcard")) {
              const previous = JSON.parse(prompt.match(/已有问题：([^\n]+)/)![1]);
              const [source] = JSON.parse(prompt.match(/<原文>\n([^\n]+)\n<\/原文>/)![1]);
              return JSON.stringify({
                cards: Array.from(
                  { length: Number(prompt.match(/生成 ([12]) 张/)![1]) },
                  (_, i) => ({
                    q: `问题 ${previous.length + i + 1}`,
                    a: "答案",
                    sourceId: source.sourceId,
                  }),
                ),
              });
            }
            finalCalls++;
            return "根据文档回答";
          },
          stream: async function* (_prompt: string, _key: string, signal: AbortSignal) {
            yield '中文\\路径\n"[1][99]';
            if (slowStream)
              await new Promise<void>((_resolve, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    observeAbort();
                    reject(new Error("cancelled"));
                  },
                  { once: true },
                );
              });
            if (failLlm) throw new Error("upstream unavailable");
            yield "答案";
          },
        }),
      )
      .compile();
    app = module.createNestApplication();
    configureApp(app);
    await app.listen(0, "127.0.0.1");
  });
  afterAll(async () => {
    await app?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  it("requires authentication and preserves the error envelope", async () => {
    const res = await request(app.getHttpServer()).get("/api/documents").expect(401);
    expect(res.body).toEqual({ code: 401, message: "未登录或登录已过期" });
  });
  it("registers and logs in real bcrypt users", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/auth/register")
      .send({ username: "alice", password: "secret123" })
      .expect(200);
    expect(res.body.code).toBe(200);
    token = res.body.data.token;
    expect(res.body.data.username).toBe("alice");
    const login = await request(app.getHttpServer())
      .post("/api/auth/login")
      .send({ username: "alice", password: "secret123" })
      .expect(200);
    expect(login.body.data.token).toBeTruthy();
    await request(app.getHttpServer())
      .post("/api/auth/login")
      .send({ username: "alice", password: "wrong" })
      .expect(401);
    const second = await request(app.getHttpServer())
      .post("/api/auth/register")
      .send({ username: "bob", password: "secret123" })
      .expect(200);
    other = second.body.data.token;
  });
  it("stores, replaces and isolates account avatars", async () => {
    const server = request(app.getHttpServer());
    const path = "/api/auth/avatar";
    const picture = (color: string) => {
      const canvas = createCanvas(24, 16);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 24, 16);
      return canvas.toBuffer("image/png");
    };
    await server.get(path).expect(401);
    await server.get(path).set(auth()).expect(204);
    await server
      .put(path)
      .set(auth())
      .attach("file", Buffer.from("not a picture"), "bad.png")
      .expect(400);
    const first = await server
      .put(path)
      .set(auth())
      .attach("file", Buffer.concat([picture("red")], 5 * 1024 * 1024), "red.png")
      .expect(200)
      .expect("Content-Type", /image\/webp/);
    await server
      .put(path)
      .set(auth())
      .attach("file", Buffer.alloc(5 * 1024 * 1024 + 1), "large.png")
      .expect(413);
    const unchanged = await server.get(path).set(auth()).expect(200);
    expect(unchanged.body).toEqual(first.body);
    await server.get(path).set("Authorization", `Bearer ${other}`).expect(204);
    const second = await server
      .put(path)
      .set(auth())
      .attach("file", picture("blue"), "blue.png")
      .expect(200);
    expect(second.body).not.toEqual(first.body);
    const saved = await server
      .get(path)
      .set(auth())
      .expect(200)
      .expect("Cache-Control", "private, no-store");
    expect(saved.body).toEqual(second.body);
  });
  it("uploads Markdown, lists only summaries and answers synchronously", async () => {
    const upload = await request(app.getHttpServer())
      .post("/api/upload")
      .set(auth())
      .attach("file", Buffer.from("# 知识\n\n中文文档内容"), "知识文档.md")
      .expect(202);
    expect(upload.body.data).toMatchObject({
      documentId: expect.any(Number),
      taskId: expect.any(Number),
    });
    await app.get(IndexingService).process(upload.body.data.taskId);
    const list = await request(app.getHttpServer()).get("/api/documents").set(auth()).expect(200);
    expect(list.body.data[0]).toMatchObject({
      id: expect.any(Number),
      filename: "知识文档.md",
      uploadTime: expect.any(String),
    });
    expect(list.body.data[0].content).toBeUndefined();
    doc = list.body.data[0].id;
    const answer = await request(app.getHttpServer())
      .post("/api/chat")
      .set(auth())
      .send({ question: "内容是什么" })
      .expect(200);
    expect(answer.body.data).toMatchObject({
      answer: "根据文档回答",
      citations: [],
      chatId: expect.any(Number),
      retrievalRunId: expect.any(Number),
    });
    await request(app.getHttpServer())
      .post("/api/documents/" + doc + "/activate")
      .set(auth())
      .expect(200);
  });
  it("deduplicates synchronous request IDs before any additional model generation", async () => {
    const body = { question: "内容是什么", requestId: randomUUID(), documentIds: [doc] };
    const before = finalCalls;
    const responses = await Promise.all(
      [0, 1].map(() => request(app.getHttpServer()).post("/api/chat").set(auth()).send(body)),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 202]);
    expect(finalCalls - before).toBe(1);
    const chatId = responses.find((r) => r.status === 200)!.body.data.chatId;
    const history = (
      await request(app.getHttpServer())
        .get("/api/chats/" + chatId)
        .set(auth())
        .expect(200)
    ).body.data;
    expect(history.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
    await request(app.getHttpServer()).post("/api/chat").set(auth()).send(body).expect(202);
    expect(finalCalls - before).toBe(1);
  });
  it("collects a wrong answer on submit and grades its review without altering the original attempt", async () => {
    const api = request(app.getHttpServer());
    const store = app.get(Store);
    const source = (await store.get("documents", doc))!;
    const { userId, knowledgeBaseId } = source;
    const quiz = await store.save("quizzes", {
      userId,
      knowledgeBaseId,
      documentId: doc,
      versionId: source.activeVersionId,
      indexRevisionId: source.activeIndexRevisionId,
      title: "复练接口测试",
      filename: source.filename,
      singleCount: 1,
      multipleCount: 0,
      questions: [
        {
          id: "q1",
          type: "SINGLE",
          stem: "以太网帧中包含什么？",
          knowledgePoint: "以太网帧",
          options: [
            { id: "A", text: "源地址" },
            { id: "B", text: "电影" },
          ],
          correctOptionIds: ["A"],
          explanation: "首部含源地址。",
          evidence: [],
          optionExplanations: {},
        },
      ],
    });
    const attempt = await api
      .post(`/api/quizzes/${quiz.id}/attempts`)
      .set(auth())
      .send({ requestId: randomUUID() })
      .expect(200);
    const path = `/api/quiz-attempts/${attempt.body.data.id}`;
    const wrong = { questionId: "q1", selectedOptionIds: ["B"], submit: true };
    await api.patch(`${path}/progress`).set(auth()).send(wrong).expect(200);
    await api.patch(`${path}/progress`).set(auth()).send(wrong).expect(200);
    const workspace = "/api/quiz-reviews/workspace";
    const report = await api.get(workspace).query({ knowledgeBaseId }).set(auth()).expect(200);
    expect(report.body.data.items).toMatchObject([
      { quizId: quiz.id, wrongCount: 1, status: "pending", topicKey: null },
    ]);
    const categories = "/api/quiz-reviews/categories";
    const category = await api
      .post(categories)
      .set(auth())
      .send({ knowledgeBaseId, label: "以太网帧" })
      .expect(200);
    const topic = category.body.data.key;
    const item = report.body.data.items[0].id;
    const assignment = `/api/quiz-reviews/items/${item}/category`;
    await api.patch(assignment).set(auth()).send({ knowledgeBaseId, topic }).expect(200);
    await api
      .get(workspace)
      .query({ knowledgeBaseId })
      .set({ Authorization: `Bearer ${other}` })
      .expect(404);
    const started = await api
      .post("/api/quiz-reviews/practices")
      .set(auth())
      .send({ knowledgeBaseId, topic, mode: "original", requestId: randomUUID() })
      .expect(200);
    const review = `/api/quiz-reviews/practices/${started.body.data.practiceId}`;
    const opened = await api.get(review).set(auth()).expect(200);
    expect(opened.body.data.questions[0].correctOptionIds).toBeUndefined();
    await api
      .patch(`${review}/progress`)
      .set(auth())
      .send({ ...wrong, selectedOptionIds: ["A"] })
      .expect(200);
    const mastered = await api
      .get(workspace)
      .query({ knowledgeBaseId, status: "mastered" })
      .set(auth())
      .expect(200);
    expect(mastered.body.data.items).toMatchObject([{ quizId: quiz.id, status: "mastered" }]);
    await api
      .delete(review)
      .set({ Authorization: `Bearer ${other}` })
      .expect(404);
    await api.delete(review).set(auth()).expect(200);
    await api.get(review).set(auth()).expect(404);
    const previous = await api.get(path).set(auth()).expect(200);
    expect(previous.body.data.answers.q1).toMatchObject({
      isCorrect: false,
      selectedOptionIds: ["B"],
    });
    await api
      .delete(`${categories}/${encodeURIComponent(topic)}`)
      .set(auth())
      .query({ knowledgeBaseId })
      .expect(200);
    const remaining = await api
      .get(workspace)
      .query({ knowledgeBaseId, status: "mastered" })
      .set(auth())
      .expect(200);
    expect(remaining.body.data).toMatchObject({
      topics: [],
      items: [{ id: item, topicKey: null }],
      practices: [],
    });
    await api.delete(`/api/quizzes/${quiz.id}`).set(auth()).expect(200);
  });
  it("rejects invalid, empty and oversized files and missing questions", async () => {
    await request(app.getHttpServer())
      .post("/api/upload")
      .set(auth())
      .attach("file", Buffer.from("bad"), "bad.exe")
      .expect(400);
    await request(app.getHttpServer())
      .post("/api/upload")
      .set(auth())
      .attach("file", Buffer.alloc(0), "empty.md")
      .expect(400);
    const corrupt = await request(app.getHttpServer())
      .post("/api/upload")
      .set(auth())
      .attach("file", Buffer.from("%PDF-invalid"), "bad.pdf")
      .expect(202);
    await expect(app.get(IndexingService).process(corrupt.body.data.taskId, 3)).rejects.toThrow();
    const failed = await request(app.getHttpServer())
      .get("/api/tasks/" + corrupt.body.data.taskId)
      .set(auth())
      .expect(200);
    expect(failed.body.data).toMatchObject({ status: "failed", retryable: 0 });
    await request(app.getHttpServer())
      .post("/api/upload")
      .set(auth())
      .attach("file", Buffer.alloc(10 * 1024 * 1024 + 1), "big.md")
      .expect(413);
    await request(app.getHttpServer())
      .post("/api/chat")
      .set(auth())
      .send({ question: " " })
      .expect(400);
  });
  it("supports resumable chunks, merge, quick upload and user isolation", async () => {
    const md5 = createHash("md5").update("hello 中文").digest("hex");
    const filename = "chunks.md";
    const check = () =>
      request(app.getHttpServer()).get("/api/upload/check").query({ md5, filename }).set(auth());
    expect((await check().expect(200)).body.data).toEqual({ uploaded: false, uploadedChunks: [] });
    await request(app.getHttpServer())
      .post("/api/upload/chunk")
      .set(auth())
      .field({ md5, filename, chunkIndex: "0", totalChunks: "2" })
      .attach("file", Buffer.from("hello "), "chunk_0")
      .expect(200);
    expect((await check().expect(200)).body.data.uploadedChunks).toEqual([0]);
    await request(app.getHttpServer())
      .post("/api/upload/merge")
      .set(auth())
      .send({ md5, filename, totalChunks: 2 })
      .expect(400);
    await request(app.getHttpServer())
      .post("/api/upload/chunk")
      .set(auth())
      .field({ md5, filename, chunkIndex: "1", totalChunks: "2" })
      .attach("file", Buffer.from("中文"), "chunk_1")
      .expect(200);
    const result = await request(app.getHttpServer())
      .post("/api/upload/merge")
      .set(auth())
      .send({ md5, filename, totalChunks: 2 })
      .expect(202);
    expect(result.body.data.filename).toBe(filename);
    expect((await check().expect(200)).body.data).toMatchObject({
      uploaded: true,
      documentId: result.body.data.documentId,
    });
    await app.get(IndexingService).process(result.body.data.taskId);
    const alien = await request(app.getHttpServer())
      .get("/api/upload/check")
      .query({ md5, filename })
      .set("Authorization", `Bearer ${other}`)
      .expect(200);
    expect(alien.body.data.uploaded).toBe(false);
  });
  it("streams original SSE frames and saves message history", async () => {
    const res = await request(app.getHttpServer())
      .post("/api/stream-chat")
      .set(auth())
      .send({ question: "问题", chatId: null })
      .expect(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.text).toMatch(/event: chatId\ndata: \d+\n\n/);
    const frames = res.text.split("\n\n").filter((s: string) => s.startsWith("data:"));
    expect(frames.map((s: string) => JSON.parse(s.slice(5)))).toEqual([
      '中文\\路径\n"[1][99]',
      "答案",
    ]);
    const id = Number(res.text.match(/event: chatId\ndata: (\d+)/)![1]);
    const chat = await request(app.getHttpServer()).get(`/api/chats/${id}`).set(auth()).expect(200);
    expect(chat.body.data.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
    expect(chat.body.data.messages[1].content).toBe('中文\\路径\n"[1]答案');
    expect(chat.body.data.messages[1].citations).toHaveLength(1);
    await request(app.getHttpServer())
      .get(`/api/chats/${id}`)
      .set("Authorization", `Bearer ${other}`)
      .expect(404);
    await request(app.getHttpServer()).delete(`/api/chats/${id}`).set(auth()).expect(200);
  });
  it("migrates analyses, flashcards and mind map CRUD", async () => {
    for (const type of ["SUMMARY", "FLASHCARD"]) {
      const res = await request(app.getHttpServer())
        .post("/api/analysis/generate")
        .set(auth())
        .send({ documentId: doc, type })
        .expect(200);
      expect(res.body.data.type).toBe(type);
      if (type === "FLASHCARD") expect(JSON.parse(res.body.data.content)).toHaveLength(10);
      const list = await request(app.getHttpServer())
        .get("/api/analysis")
        .query({ type })
        .set(auth())
        .expect(200);
      expect(list.body.data).toHaveLength(1);
      await request(app.getHttpServer())
        .delete(`/api/analysis/${res.body.data.id}`)
        .set(auth())
        .expect(200);
    }
    await request(app.getHttpServer())
      .post("/api/analysis/generate")
      .set(auth())
      .send({ documentId: doc, type: "OUTLINE" })
      .expect(400);
    await request(app.getHttpServer())
      .get("/api/analysis")
      .query({ type: "OUTLINE" })
      .set(auth())
      .expect(400);
    const map = await request(app.getHttpServer())
      .post("/api/mindmaps/generate")
      .set(auth())
      .send({ documentId: doc, requestId: randomUUID() })
      .expect(202);
    await app.get(MindMapsService).process(map.body.data.taskId);
    const task = await request(app.getHttpServer())
      .get(`/api/tasks/${map.body.data.taskId}`)
      .set(auth())
      .expect(200);
    const id = task.body.data.mindmapResult.mindMapId;
    const detail = await request(app.getHttpServer())
      .get(`/api/mindmaps/${id}`)
      .set(auth())
      .expect(200);
    expect(JSON.parse(detail.body.data.data).root.data.text).toBe("测试");
    await request(app.getHttpServer())
      .put(`/api/mindmaps/${id}`)
      .set(auth())
      .send({ data: '{"root":{"data":{"text":"修改"},"children":[]}}' })
      .expect(200);
    // Exercise the real HTTP parser above Nest's old 100KiB default.
    await request(app.getHttpServer())
      .put(`/api/mindmaps/${id}`)
      .set(auth())
      .send({
        data: JSON.stringify({
          root: { data: { text: "修改" } },
          theme: { note: "x".repeat(2 * 1024 * 1024 - 200) },
        }),
      })
      .expect(200);
    await request(app.getHttpServer())
      .put(`/api/mindmaps/${id}`)
      .set(auth())
      .send({
        data: JSON.stringify({
          root: { data: { text: "修改" } },
          theme: { note: "x".repeat(2 * 1024 * 1024) },
        }),
      })
      .expect(413);
    await request(app.getHttpServer()).get(`/api/mindmaps/${id}`).set(auth()).expect(200);
    await request(app.getHttpServer()).delete(`/api/mindmaps/${id}`).set(auth()).expect(200);
  });
  it("returns genuine model errors instead of fake successful results", async () => {
    failLlm = true;
    const res = await request(app.getHttpServer())
      .post("/api/chat")
      .set(auth())
      .send({ question: "失败" })
      .expect(500);
    expect(res.body.message).toContain("upstream unavailable");
    const stream = await request(app.getHttpServer())
      .post("/api/stream-chat")
      .set(auth())
      .send({ question: "失败" })
      .expect(200);
    expect(stream.text).toContain("event: error");
    expect(stream.text).toContain("upstream unavailable");
    const errorFrame = stream.text
      .split("\n\n")
      .find((frame: string) => frame.startsWith("event: error"))!;
    const interrupted = JSON.parse(errorFrame.split("\ndata: ")[1]);
    expect(interrupted.answer).toBe('中文\\路径\n"[1]');
    expect(interrupted.citations).toHaveLength(1);
    expect(interrupted.generationStatus).toBe("interrupted");
    const history = (
      await request(app.getHttpServer())
        .get("/api/chats/" + interrupted.chatId)
        .set(auth())
        .expect(200)
    ).body.data;
    expect(history.messages.find((m: any) => m.role === "assistant")).toMatchObject({
      content: interrupted.answer,
      citations: interrupted.citations,
      generationStatus: "interrupted",
    });
    failLlm = false;
  });
  it("cancels the upstream generation when the browser disconnects", async () => {
    slowStream = true;
    const aborted = new Promise<void>((resolve) => (observeAbort = resolve));
    const port = (app.getHttpServer().address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: "/api/stream-chat",
          method: "POST",
          headers: { ...auth(), "Content-Type": "application/json" },
        },
        (res) => {
          res.on("data", (chunk) => {
            if (chunk.toString().includes("中文")) {
              res.destroy();
              req.destroy();
              resolve();
            }
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ question: "断开测试" }));
    });
    await Promise.race([
      aborted,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("upstream was not cancelled")), 2000).unref(),
      ),
    ]);
    slowStream = false;
  });
  it("manages scoped categories and metadata and keeps a deleted-library chat read-only", async () => {
    const kb = (
      await request(app.getHttpServer())
        .post("/api/knowledge-bases")
        .set(auth())
        .send({ name: "私有新库" })
        .expect(200)
    ).body.data;
    const category = (
      await request(app.getHttpServer())
        .post("/api/knowledge-bases/" + kb.id + "/categories")
        .set(auth())
        .send({ name: "课程" })
        .expect(200)
    ).body.data;
    const accepted = (
      await request(app.getHttpServer())
        .post("/api/upload")
        .set(auth())
        .field("knowledgeBaseId", String(kb.id))
        .field("categoryId", String(category.id))
        .attach("file", Buffer.from("分类正文"), "course.md")
        .expect(202)
    ).body.data;
    await app.get(IndexingService).process(accepted.taskId);
    const before = (
      await request(app.getHttpServer())
        .get("/api/documents/" + accepted.documentId)
        .set(auth())
        .expect(200)
    ).body.data;
    await request(app.getHttpServer())
      .put("/api/documents/" + accepted.documentId)
      .set(auth())
      .send({ filename: "renamed.md" })
      .expect(200);
    const after = (
      await request(app.getHttpServer())
        .get("/api/documents/" + accepted.documentId)
        .set(auth())
        .expect(200)
    ).body.data;
    expect(after.activeIndexRevisionId).toBe(before.activeIndexRevisionId);
    await request(app.getHttpServer())
      .get("/api/knowledge-bases/" + kb.id + "/documents")
      .set("Authorization", "Bearer " + other)
      .expect(404);
    await request(app.getHttpServer())
      .get("/api/tasks/" + accepted.taskId)
      .set("Authorization", "Bearer " + other)
      .expect(404);
    await request(app.getHttpServer())
      .delete("/api/knowledge-bases/" + kb.id + "/categories/" + category.id)
      .set(auth())
      .expect(200);
    const docs = (
      await request(app.getHttpServer())
        .get("/api/knowledge-bases/" + kb.id + "/documents")
        .query({ categoryId: 0 })
        .set(auth())
        .expect(200)
    ).body.data;
    expect(docs.items[0]).toMatchObject({ filename: "renamed.md", categoryId: null });
    const chat = (
      await request(app.getHttpServer())
        .post("/api/chats")
        .set(auth())
        .send({ knowledgeBaseId: kb.id, title: "绑定库" })
        .expect(200)
    ).body.data;
    const otherKb = (
      await request(app.getHttpServer()).get("/api/knowledge-bases").set(auth()).expect(200)
    ).body.data.find((row: any) => row.id !== kb.id);
    await request(app.getHttpServer())
      .post("/api/stream-chat")
      .set(auth())
      .send({ chatId: chat.id, knowledgeBaseId: otherKb.id, question: "问题" })
      .expect(400);
    await request(app.getHttpServer())
      .delete("/api/knowledge-bases/" + kb.id)
      .set(auth())
      .expect(202);
    expect(
      (
        await request(app.getHttpServer())
          .get("/api/chats/" + chat.id)
          .set(auth())
          .expect(200)
      ).body.data.readOnly,
    ).toBe(true);
    await request(app.getHttpServer())
      .post("/api/stream-chat")
      .set(auth())
      .send({ chatId: chat.id, question: "问题" })
      .expect(409);
  });
  it("protects task history endpoints and retains internal records", async () => {
    const uploaded = (
      await request(app.getHttpServer())
        .post("/api/upload")
        .set(auth())
        .attach("file", Buffer.from("任务历史"), "history.md")
        .expect(202)
    ).body.data;
    await request(app.getHttpServer())
      .delete("/api/tasks/" + uploaded.taskId)
      .set({ Authorization: "Bearer " + other })
      .expect(404);
    await request(app.getHttpServer())
      .delete("/api/tasks/" + uploaded.taskId)
      .set(auth())
      .expect(409);
    await app.get(IndexingService).process(uploaded.taskId);
    await request(app.getHttpServer())
      .delete("/api/tasks/" + uploaded.taskId)
      .set(auth())
      .expect(200);
    await request(app.getHttpServer())
      .get("/api/tasks/" + uploaded.taskId)
      .set(auth())
      .expect(200);
    const list = await request(app.getHttpServer())
      .get("/api/tasks")
      .query({ knowledgeBaseId: uploaded.knowledgeBaseId })
      .set(auth())
      .expect(200);
    expect(list.body.data.some((t: any) => t.id === uploaded.taskId)).toBe(false);
    await request(app.getHttpServer())
      .delete("/api/tasks")
      .query({ knowledgeBaseId: uploaded.knowledgeBaseId })
      .set({ Authorization: "Bearer " + other })
      .expect(404);
    await request(app.getHttpServer())
      .delete("/api/tasks")
      .query({ knowledgeBaseId: uploaded.knowledgeBaseId })
      .set(auth())
      .expect(200);
  });

  it("queues long overviews once, restores pending history, and protects internal snapshots", async () => {
    const config = app.get(ConfigService),
      previousBudget = config.get("RAG_EVIDENCE_TOKENS");
    config.set("RAG_EVIDENCE_TOKENS", 300);
    const summary = app.get(SummaryService),
      original = summary.summarizeAgent.bind(summary);
    summary.summarizeAgent = async (sources: any[]) =>
      ({
        groups: [{ summary: "完整总结[1]", refs: { "1": sources[0].evidenceId } }],
        coverage: { complete: true },
      }) as any;
    try {
      const upload = await request(app.getHttpServer())
        .post("/api/upload")
        .set(auth())
        .attach(
          "file",
          Buffer.from("# 章节\n\n" + "知识库证据覆盖。".repeat(1600)),
          "long-overview.md",
        )
        .expect(202);
      await app.get(IndexingService).process(upload.body.data.taskId);
      const body = {
        question: "总结全文",
        mode: "overview",
        documentIds: [upload.body.data.documentId],
        knowledgeBaseId: upload.body.data.knowledgeBaseId,
        requestId: randomUUID(),
      };
      const first = await request(app.getHttpServer())
        .post("/api/chat")
        .set(auth())
        .send(body)
        .expect(202);
      const second = await request(app.getHttpServer())
        .post("/api/chat")
        .set(auth())
        .send(body)
        .expect(202);
      expect(second.body.data.taskId).toBe(first.body.data.taskId);
      const stream = await request(app.getHttpServer())
        .post("/api/stream-chat")
        .set(auth())
        .send(body)
        .expect(200);
      expect(stream.text).toContain("event: accepted");
      const taskId = first.body.data.taskId,
        chatId = first.body.data.chatId;
      const task = await request(app.getHttpServer())
        .get("/api/tasks/" + taskId)
        .set(auth())
        .expect(200);
      expect(task.body.data.payload.snapshot).toBeUndefined();
      expect(
        (
          await request(app.getHttpServer())
            .get("/api/chats/" + chatId)
            .set(auth())
            .expect(200)
        ).body.data.pendingTasks,
      ).toHaveLength(1);
      await app.get(QaTasksService).process(taskId);
      await app.get(QaTasksService).process(taskId);
      const history = (
        await request(app.getHttpServer())
          .get("/api/chats/" + chatId)
          .set(auth())
          .expect(200)
      ).body.data;
      expect(history.messages.filter((m: any) => m.role === "assistant")).toHaveLength(1);
      expect(history.pendingTasks).toHaveLength(0);
      const runId = history.messages.find((m: any) => m.role === "assistant").retrievalRunId;
      await request(app.getHttpServer())
        .get("/api/retrieval-runs/" + runId)
        .set(auth())
        .expect(200);
      await request(app.getHttpServer())
        .get("/api/retrieval-runs/" + runId)
        .set("Authorization", "Bearer " + other)
        .expect(404);
      await request(app.getHttpServer())
        .post("/api/chat")
        .set(auth())
        .send({ ...body, question: "different" })
        .expect(409);
    } finally {
      config.set("RAG_EVIDENCE_TOKENS", previousBudget);
      summary.summarizeAgent = original;
    }
  });

  it("cancels only the owning queued Agent task and makes canceled history dismissible", async () => {
    const config = app.get(ConfigService),
      previous = config.get("RAG_EVIDENCE_TOKENS");
    config.set("RAG_EVIDENCE_TOKENS", 300);
    try {
      const upload = (
        await request(app.getHttpServer())
          .post("/api/upload")
          .set(auth())
          .attach(
            "file",
            Buffer.from("# 取消\n" + "取消测试原文。".repeat(1600)),
            "cancel-agent.md",
          )
          .expect(202)
      ).body.data;
      await app.get(IndexingService).process(upload.taskId);
      const accepted = (
        await request(app.getHttpServer())
          .post("/api/chat")
          .set(auth())
          .send({
            question: "总结全文",
            mode: "overview",
            documentIds: [upload.documentId],
            requestId: randomUUID(),
          })
          .expect(202)
      ).body.data;
      await request(app.getHttpServer())
        .post("/api/tasks/" + accepted.taskId + "/cancel")
        .set("Authorization", "Bearer " + other)
        .expect(404);
      await request(app.getHttpServer())
        .post("/api/tasks/" + accepted.taskId + "/cancel")
        .set(auth())
        .expect(200);
      await app.get(QaTasksService).process(accepted.taskId);
      const task = (
        await request(app.getHttpServer())
          .get("/api/tasks/" + accepted.taskId)
          .set(auth())
          .expect(200)
      ).body.data;
      expect(task).toMatchObject({ status: "canceled", canDismiss: true });
      const history = (
        await request(app.getHttpServer())
          .get("/api/chats/" + accepted.chatId)
          .set(auth())
          .expect(200)
      ).body.data;
      expect(history.pendingTasks).toHaveLength(0);
      expect(history.messages.filter((m: any) => m.role === "assistant")).toEqual([
        expect.objectContaining({ generationStatus: "interrupted" }),
      ]);
    } finally {
      config.set("RAG_EVIDENCE_TOKENS", previous);
    }
  });

  it("keeps streamed retrieval diagnostics after history reload", async () => {
    const a = (
      await request(app.getHttpServer())
        .post("/api/upload")
        .set(auth())
        .attach("file", Buffer.from("诊断回归的原文证据"), "diagnostics.md")
        .expect(202)
    ).body.data;
    await app.get(IndexingService).process(a.taskId);
    const stream = await request(app.getHttpServer())
      .post("/api/stream-chat")
      .set(auth())
      .send({
        question: "原文证据",
        knowledgeBaseId: a.knowledgeBaseId,
        documentIds: [a.documentId],
      })
      .expect(200);
    const done = JSON.parse(stream.text.split("event: done\ndata: ")[1].split("\n\n")[0]);
    const history = (
      await request(app.getHttpServer())
        .get("/api/chats/" + done.chatId)
        .set(auth())
        .expect(200)
    ).body.data;
    const answer = history.messages.find((m: any) => m.role === "assistant");
    expect(answer.retrievalRunId).toBe(done.retrievalRunId);
    expect(answer.diagnostics.runId).toBe(done.retrievalRunId);
  });

  it("expands citation context for the original owner and rejects other revisions and users", async () => {
    const paragraph = "这是一句包含引用片段的完整原文。下一句补充了上下文。";
    const text = "前一段。\n\n" + paragraph + "\n\n后一段。";
    const uploaded = (
      await request(app.getHttpServer())
        .post("/api/upload")
        .set(auth())
        .attach("file", Buffer.from(text), "citation-context.md")
        .expect(202)
    ).body.data;
    await app.get(IndexingService).process(uploaded.taskId);
    const store = app.get(Store);
    const doc = (await store.get("documents", uploaded.documentId))!;
    const start = text.indexOf("引用片段");
    const url = `/api/documents/${doc.id}/versions/${doc.activeVersionId}/citation-context`;
    const query = { revisionId: doc.activeIndexRevisionId, start, end: start + 4 };
    const result = await request(app.getHttpServer()).get(url).query(query).set(auth()).expect(200);
    expect(result.body.data.text).toBe(paragraph);
    expect(result.headers["cache-control"]).toBe("private, no-store");
    await request(app.getHttpServer())
      .get(url)
      .query(query)
      .set("Authorization", "Bearer " + other)
      .expect(404);
    await request(app.getHttpServer())
      .get(url)
      .query({ ...query, revisionId: query.revisionId + 1 })
      .set(auth())
      .expect(404);
    await store.save("documents", { id: doc.id, deletedAt: "deleted" });
    await request(app.getHttpServer()).get(url).query(query).set(auth()).expect(404);
  });

  it.each([false, true])(
    "serves private images (region=%s) and rejects deleted or foreign sources",
    async (region) => {
      const uploaded = (
        await request(app.getHttpServer())
          .post("/api/upload")
          .set(auth())
          .attach("file", Buffer.from("页面测试正文"), "page.md")
          .expect(202)
      ).body.data;
      await app.get(IndexingService).process(uploaded.taskId);
      const store = app.get(Store),
        document = (await store.get("documents", uploaded.documentId))!;
      const owner = document.userId,
        versionId = document.activeVersionId,
        profile = "a".repeat(64);
      const dir = app
        .get(PageAssetsService)
        .directory({ userId: owner, documentId: document.id, versionId }, profile);
      await mkdir(dir, { recursive: true });
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvJkAAAAASUVORK5CYII=",
        "base64",
      );
      const regionId = "b".repeat(24);
      await writeFile(join(dir, region ? `1-${regionId}.png` : "1.png"), png);
      const url = `/api/documents/${document.id}/versions/${versionId}/pages/1${region ? "/regions/" + regionId : ""}/image?profile=${profile}`;
      const image = await request(app.getHttpServer())
        .get(url)
        .set(auth())
        .expect(200)
        .expect("Content-Type", /image\/png/);
      expect(image.body).toEqual(png);
      expect(image.headers["cache-control"]).toBe("private, no-store");
      await request(app.getHttpServer()).get(url).expect(401);
      await request(app.getHttpServer())
        .get(url)
        .set("Authorization", "Bearer " + other)
        .expect(404);
      await request(app.getHttpServer())
        .get(url.replace(profile, "..%2Foutside"))
        .set(auth())
        .expect(400);
      await store.save("documents", { id: document.id, deletedAt: "deleted" });
      await request(app.getHttpServer()).get(url).set(auth()).expect(404);
    },
  );
});
