import { jest } from "@jest/globals";
import { ConfigService } from "@nestjs/config";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { VisionFallbackService } from "../src/modules/documents/parsers/vision-fallback.service";
import { visionPrompt } from "../src/modules/documents/parsers/vision-fallback.prompt";
import { visionPool } from "../src/modules/documents/parsers/pdf/vision/vision-scheduler";

const longText =
  "这一页有足够长的正文内容，用于说明页面文字已经足够完整，不会触发整页视觉兜底逻辑。";

const pageInfo = (page: number) => ({ page, width: 100, height: 100 });

const prov = (page: number, box: [number, number, number, number]) => [
  {
    page_no: page,
    bbox: { l: box[0], t: box[1], r: box[2], b: box[3], coord_origin: "TOPLEFT" },
  },
];

const textNode = (ref: string, page: number, value: string) => ({
  self_ref: ref,
  label: "paragraph",
  text: value,
  prov: prov(page, [10, 10, 90, 20]),
  content_layer: "body",
});

const pictureNode = (ref: string, page: number, box: [number, number, number, number]) => ({
  self_ref: ref,
  label: "picture",
  prov: prov(page, box),
  content_layer: "body",
  children: [],
  captions: [],
});

function docWithPicture() {
  return {
    pages: { "1": { page_no: 1, size: { width: 100, height: 100 } } },
    body: { children: [{ $ref: "#/texts/0" }, { $ref: "#/pictures/0" }] },
    texts: [textNode("#/texts/0", 1, longText)],
    pictures: [pictureNode("#/pictures/0", 1, [10, 10, 60, 60])],
    tables: [],
    groups: [],
  };
}

function docLowText() {
  return {
    pages: { "1": { page_no: 1, size: { width: 100, height: 100 } } },
    body: { children: [{ $ref: "#/texts/0" }] },
    texts: [textNode("#/texts/0", 1, "短")],
    pictures: [],
    tables: [],
    groups: [],
  };
}

function docWithTwoPictures() {
  return {
    pages: {
      "1": { page_no: 1, size: { width: 100, height: 100 } },
      "2": { page_no: 2, size: { width: 100, height: 100 } },
    },
    body: {
      children: [
        { $ref: "#/texts/0" },
        { $ref: "#/pictures/0" },
        { $ref: "#/texts/1" },
        { $ref: "#/pictures/1" },
      ],
    },
    texts: [
      textNode("#/texts/0", 1, longText),
      textNode("#/texts/1", 2, longText + "第二页"),
    ],
    pictures: [
      pictureNode("#/pictures/0", 1, [10, 10, 60, 60]),
      pictureNode("#/pictures/1", 2, [20, 20, 70, 70]),
    ],
    tables: [],
    groups: [],
  };
}

function docPageAndPicture() {
  return {
    pages: {
      "1": { page_no: 1, size: { width: 100, height: 100 } },
      "2": { page_no: 2, size: { width: 100, height: 100 } },
    },
    body: {
      children: [
        { $ref: "#/texts/0" },
        { $ref: "#/texts/1" },
        { $ref: "#/pictures/0" },
      ],
    },
    texts: [textNode("#/texts/0", 1, "短"), textNode("#/texts/1", 2, longText)],
    pictures: [pictureNode("#/pictures/0", 2, [10, 10, 60, 60])],
    tables: [],
    groups: [],
  };
}

const result = (document: any, pageNumbers: number[]) => ({
  manifest: "manifest",
  parserVersion: "docling-standard-v1",
  pages: pageNumbers.map(pageInfo),
  document,
});

async function solidPng(color: string) {
  return sharp({ create: { width: 20, height: 20, channels: 3, background: color } })
    .png()
    .toBuffer();
}

function context() {
  return {
    userId: 1,
    documentId: 1,
    versionId: 1,
    signal: new AbortController().signal,
    guard: jest.fn().mockResolvedValue(undefined),
    beforeRequest: jest.fn(),
    stage: jest.fn().mockResolvedValue(undefined),
    modelAttempt: jest.fn().mockResolvedValue(undefined),
  } as any;
}

function config(directory: string, overrides: Record<string, unknown> = {}) {
  return new ConfigService({
    VISION_ENABLED: true,
    VISION_FALLBACK_ENABLED: true,
    VISION_API_KEY: "test",
    VISION_BASE_URL: "https://api.siliconflow.cn/v1",
    VISION_MODEL: "test-vision",
    VISION_CONCURRENCY: 2,
    VISION_FALLBACK_CACHE_DIR: directory,
    VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT: 5,
    VISION_FALLBACK_MIN_PAGE_TEXT_CHARS: 30,
    VISION_FALLBACK_MIN_PAGE_INK_RATIO: 0.005,
    VISION_FALLBACK_MIN_PICTURE_TEXT_CHARS: 4,
    VISION_FALLBACK_MIN_PICTURE_AREA_RATIO: 0.02,
    VISION_FALLBACK_REPEATED_PICTURE_MIN_PAGES: 2,
    VISION_FALLBACK_REPEATED_TEXT_MIN_PAGES: 3,
    VISION_FALLBACK_REPEATED_TEXT_MAX_CHARS: 100,
    VISION_FALLBACK_MAX_IMAGE_SIDE: 1600,
    VISION_FALLBACK_MAX_OUTPUT_CHARS: 4000,
    VISION_FALLBACK_PROMPT_VERSION: "vision-fallback-v1",
    ...overrides,
  });
}

function fakeRenderer(image: Buffer) {
  const render = jest.fn().mockResolvedValue(image);
  const destroy = jest.fn().mockResolvedValue(undefined);
  const open = jest.fn().mockResolvedValue({ render, destroy });
  return { renderer: { open } as any, open, render, destroy };
}

function fakeLlm(text = "视觉结果") {
  const complete = jest.fn(
    async (
      _prompt: string,
      _apiKey: string | undefined,
      _images: any[],
      _signal: AbortSignal | undefined,
      execution: any,
    ) => {
      await execution?.onAttempt?.({ phase: "start" });
      await execution?.onAttempt?.({
        phase: "end",
        status: "success",
        elapsedMs: 1,
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      });
      return text;
    },
  );
  return { llm: { complete } as any, complete };
}

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "vision-fallback-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it("returns no candidates when fallback is disabled or vision has no API key", async () => {
  const disabled = fakeRenderer(await solidPng("#000000"));
  const disabledLlm = fakeLlm();
  const service = new VisionFallbackService(
    config(directory, { VISION_FALLBACK_ENABLED: false }),
    disabledLlm.llm,
    disabled.renderer,
  );
  await expect(
    service.enrich(result(docWithPicture(), [1]), {
      bytes: new Uint8Array([1]),
      context: context(),
    }),
  ).resolves.toEqual([]);
  expect(disabled.open).not.toHaveBeenCalled();
  expect(disabledLlm.complete).not.toHaveBeenCalled();

  const noKey = fakeRenderer(await solidPng("#000000"));
  const noKeyLlm = fakeLlm();
  const service2 = new VisionFallbackService(
    config(directory, { VISION_API_KEY: undefined }),
    noKeyLlm.llm,
    noKey.renderer,
  );
  await expect(
    service2.enrich(result(docWithPicture(), [1]), {
      bytes: new Uint8Array([1]),
      context: context(),
    }),
  ).resolves.toEqual([]);
  expect(noKey.open).not.toHaveBeenCalled();
  expect(noKeyLlm.complete).not.toHaveBeenCalled();

  const globallyDisabled = fakeRenderer(await solidPng("#000000"));
  const globallyDisabledLlm = fakeLlm();
  const service3 = new VisionFallbackService(
    config(directory, { VISION_ENABLED: false }),
    globallyDisabledLlm.llm,
    globallyDisabled.renderer,
  );
  await expect(
    service3.enrich(result(docWithPicture(), [1]), {
      bytes: new Uint8Array([1]),
      context: context(),
    }),
  ).resolves.toEqual([]);
  expect(globallyDisabled.open).not.toHaveBeenCalled();
  expect(globallyDisabledLlm.complete).not.toHaveBeenCalled();
});

it("calls the vision model for a picture candidate and returns enrichment", async () => {
  const renderer = fakeRenderer(await solidPng("#000000"));
  const llm = fakeLlm("图中文字");
  const service = new VisionFallbackService(config(directory), llm.llm, renderer.renderer);
  const ctx = context();
  const enrichments = await service.enrich(result(docWithPicture(), [1]), {
    bytes: new Uint8Array([1]),
    context: ctx,
    filename: "a.pdf",
  });
  expect(enrichments).toEqual([
    {
      page: 1,
      bbox: [0.1, 0.1, 0.6, 0.6],
      kind: "picture",
      targetRef: "#/pictures/0",
      text: "图中文字",
    },
  ]);
  expect(renderer.open).toHaveBeenCalledTimes(1);
  expect(renderer.destroy).toHaveBeenCalledTimes(1);
  expect(llm.complete).toHaveBeenCalledTimes(1);
  const [prompt, apiKey, images, , execution] = llm.complete.mock.calls[0] as any[];
  expect(prompt).toBe(visionPrompt("picture"));
  expect(apiKey).toBeUndefined();
  expect(images).toHaveLength(1);
  expect(images[0].dataUrl).toMatch(/^data:image\/png;base64,/);
  expect(typeof execution.onAttempt).toBe("function");
  expect(ctx.stage).toHaveBeenCalledWith("vision", 1, 1);
  expect(ctx.modelAttempt).toHaveBeenCalled();
});

it("announces the initial vision stage before opening the renderer", async () => {
  const base = fakeRenderer(await solidPng("#000000"));
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const open = jest.fn(async () => {
    entered();
    await gate;
    return { render: base.render, destroy: base.destroy };
  });
  const llm = fakeLlm("图中文字");
  const service = new VisionFallbackService(config(directory), llm.llm, { open } as any);
  const ctx = context();
  const running = service.enrich(result(docWithPicture(), [1]), {
    bytes: new Uint8Array([1]),
    context: ctx,
    filename: "a.pdf",
  });
  await started;
  expect(ctx.stage).toHaveBeenCalledWith("vision", 0, 1);
  expect(llm.complete).not.toHaveBeenCalled();
  release();
  await running;
  expect(ctx.stage).toHaveBeenLastCalledWith("vision", 1, 1);
});

it("skips a blank page candidate without calling the model", async () => {
  const renderer = fakeRenderer(await solidPng("#ffffff"));
  const llm = fakeLlm();
  const service = new VisionFallbackService(config(directory), llm.llm, renderer.renderer);
  const enrichments = await service.enrich(result(docLowText(), [1]), {
    bytes: new Uint8Array([1]),
    context: context(),
  });
  expect(enrichments).toEqual([]);
  expect(llm.complete).not.toHaveBeenCalled();
});

it("calls the model for a non-blank page candidate", async () => {
  const renderer = fakeRenderer(await solidPng("#000000"));
  const llm = fakeLlm("整页文字");
  const service = new VisionFallbackService(config(directory), llm.llm, renderer.renderer);
  const enrichments = await service.enrich(result(docLowText(), [1]), {
    bytes: new Uint8Array([1]),
    context: context(),
  });
  expect(enrichments).toEqual([
    {
      page: 1,
      bbox: [0, 0, 1, 1],
      kind: "page",
      targetRef: undefined,
      text: "整页文字",
    },
  ]);
  expect(llm.complete).toHaveBeenCalledTimes(1);
});

it("reuses cached vision text and does not count a cache hit", async () => {
  const renderer = fakeRenderer(await solidPng("#000000"));
  const llm = fakeLlm("缓存文本");
  const service = new VisionFallbackService(config(directory), llm.llm, renderer.renderer);
  const input = {
    bytes: new Uint8Array([1]),
    context: context(),
  };
  const first = await service.enrich(result(docWithPicture(), [1]), input);
  const second = await service.enrich(result(docWithPicture(), [1]), input);
  expect(first).toEqual(second);
  expect(llm.complete).toHaveBeenCalledTimes(1);
});

it("stops actual calls at the per-document limit", async () => {
  const firstImage = await solidPng("#000000");
  const secondImage = await solidPng("#333333");
  const renderer = {
    open: jest.fn().mockResolvedValue({
      render: jest.fn(async (page: number) => (page === 1 ? firstImage : secondImage)),
      destroy: jest.fn().mockResolvedValue(undefined),
    }),
  } as any;
  const llm = fakeLlm("限流文本");
  const service = new VisionFallbackService(
    config(directory, { VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT: 1 }),
    llm.llm,
    renderer,
  );
  const enrichments = await service.enrich(result(docWithTwoPictures(), [1, 2]), {
    bytes: new Uint8Array([1]),
    context: context(),
  });
  expect(llm.complete).toHaveBeenCalledTimes(1);
  expect(enrichments).toHaveLength(1);
});

it("keeps the per-document call limit across parse batches", async () => {
  const firstImage = await solidPng("#000000");
  const secondImage = await solidPng("#333333");
  const renderer = {
    open: jest.fn().mockResolvedValue({
      render: jest.fn(async (page: number) => (page === 1 ? firstImage : secondImage)),
      destroy: jest.fn().mockResolvedValue(undefined),
    }),
  } as any;
  const llm = fakeLlm("限流文本");
  const service = new VisionFallbackService(
    config(directory, { VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT: 1 }),
    llm.llm,
    renderer,
  );
  const budget = { calls: 0 };
  const first = await service.enrich(result(docWithTwoPictures(), [1]), {
    bytes: new Uint8Array([1]),
    context: context(),
    budget,
  });
  const second = await service.enrich(result(docWithTwoPictures(), [2]), {
    bytes: new Uint8Array([1]),
    context: context(),
    budget,
  });
  expect(first).toHaveLength(1);
  expect(second).toHaveLength(0);
  expect(budget.calls).toBe(1);
  expect(llm.complete).toHaveBeenCalledTimes(1);
});

it("fail-opens on model failure", async () => {
  const renderer = fakeRenderer(await solidPng("#000000"));
  const complete = jest.fn().mockRejectedValue(new Error("network unavailable"));
  const service = new VisionFallbackService(
    config(directory),
    { complete } as any,
    renderer.renderer,
  );
  await expect(
    service.enrich(result(docWithPicture(), [1]), {
      bytes: new Uint8Array([1]),
      context: context(),
    }),
  ).resolves.toEqual([]);
});

it("fail-opens when the PDF renderer cannot open", async () => {
  const renderer = {
    open: jest.fn().mockRejectedValue(new Error("renderer unavailable")),
  } as any;
  const llm = fakeLlm();
  const service = new VisionFallbackService(config(directory), llm.llm, renderer);
  await expect(
    service.enrich(result(docWithPicture(), [1]), {
      bytes: new Uint8Array([1]),
      context: context(),
    }),
  ).resolves.toEqual([]);
  expect(llm.complete).not.toHaveBeenCalled();
});

it("stops after an auth failure", async () => {
  const black = await solidPng("#000000");
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => (releaseSecond = resolve));
  const render = jest.fn(async (page: number) => {
    if (page === 2) await secondGate;
    return black;
  });
  const renderer = {
    open: jest.fn().mockResolvedValue({ render, destroy: jest.fn().mockResolvedValue(undefined) }),
  } as any;
  const complete = jest.fn(async () => {
    const error: any = new Error("unauthorized");
    error.status = 401;
    releaseSecond();
    throw error;
  });
  const service = new VisionFallbackService(
    config(directory),
    { complete } as any,
    renderer,
  );
  const enrichments = await service.enrich(result(docWithTwoPictures(), [1, 2]), {
    bytes: new Uint8Array([1]),
    context: context(),
  });
  expect(complete).toHaveBeenCalledTimes(1);
  expect(enrichments).toEqual([]);
});

it("stops queued candidates after an auth failure", async () => {
  const renderer = fakeRenderer(await solidPng("#000000"));
  const complete = jest.fn().mockRejectedValue(
    Object.assign(new Error("unauthorized"), { status: 401 }),
  );
  const service = new VisionFallbackService(
    config(directory, { VISION_CONCURRENCY: 1 }),
    { complete } as any,
    renderer.renderer,
  );
  const enrichments = await service.enrich(result(docWithTwoPictures(), [1, 2]), {
    bytes: new Uint8Array([1]),
    context: context(),
  });
  expect(complete).toHaveBeenCalledTimes(1);
  expect(enrichments).toEqual([]);
});

it("reserves the call limit in candidate priority order", async () => {
  const black = await solidPng("#000000");
  let releasePageOne!: () => void;
  const pageOneGate = new Promise<void>((resolve) => (releasePageOne = resolve));
  const render = jest.fn(async (page: number) => {
    if (page === 1) await pageOneGate;
    return black;
  });
  const renderer = {
    open: jest.fn().mockResolvedValue({
      render,
      destroy: jest.fn().mockResolvedValue(undefined),
    }),
  } as any;
  const llm = fakeLlm("页结果");
  const service = new VisionFallbackService(
    config(directory, { VISION_CONCURRENCY: 1, VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT: 1 }),
    llm.llm,
    renderer,
  );
  const running = service.enrich(result(docPageAndPicture(), [1, 2]), {
    bytes: new Uint8Array([1]),
    context: context(),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  releasePageOne();
  const enrichments = await running;
  expect(enrichments).toHaveLength(1);
  expect(enrichments[0].kind).toBe("page");
});

it("does not render more candidates than the concurrency slot allows", async () => {
  const black = await solidPng("#000000");
  const render = jest.fn(async () => black);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let called!: () => void;
  const completeCalled = new Promise<void>((resolve) => (called = resolve));
  const complete = jest.fn(async () => {
    called();
    await gate;
    return "视觉结果";
  });
  const renderer = {
    open: jest.fn().mockResolvedValue({
      render,
      destroy: jest.fn().mockResolvedValue(undefined),
    }),
  } as any;
  const service = new VisionFallbackService(
    config(directory, { VISION_CONCURRENCY: 1 }),
    { complete } as any,
    renderer,
  );
  const running = service.enrich(result(docWithTwoPictures(), [1, 2]), {
    bytes: new Uint8Array([1]),
    context: context(),
  });
  await completeCalled;
  expect(render).toHaveBeenCalledTimes(1);
  release();
  await running;
});

it("engages scheduler cooldown on a 429 response", async () => {
  const scheduler = visionPool(8);
  const before = scheduler.rateLimits;
  const renderer = fakeRenderer(await solidPng("#000000"));
  const complete = jest.fn().mockRejectedValue(
    Object.assign(new Error("rate limited"), { status: 429 }),
  );
  const service = new VisionFallbackService(
    config(directory, { VISION_CONCURRENCY: 8 }),
    { complete } as any,
    renderer.renderer,
  );
  await service.enrich(result(docWithPicture(), [1]), {
    bytes: new Uint8Array([1]),
    context: context(),
  });
  expect(scheduler.rateLimits).toBeGreaterThan(before);
});

it("does not fail when progress reporting fails", async () => {
  const renderer = fakeRenderer(await solidPng("#000000"));
  const llm = fakeLlm("视觉结果");
  const service = new VisionFallbackService(config(directory), llm.llm, renderer.renderer);
  const ctx = context();
  ctx.stage.mockRejectedValue(new Error("progress failed"));
  await expect(
    service.enrich(result(docWithPicture(), [1]), {
      bytes: new Uint8Array([1]),
      context: ctx,
    }),
  ).resolves.toHaveLength(1);
});

it("uses a short cache filename and records createdAt", async () => {
  const renderer = fakeRenderer(await solidPng("#000000"));
  const llm = fakeLlm("缓存文本");
  const service = new VisionFallbackService(config(directory), llm.llm, renderer.renderer);
  await service.enrich(result(docWithPicture(), [1]), {
    bytes: new Uint8Array([1]),
    context: context(),
  });
  const files = await readdir(directory);
  expect(files).toHaveLength(1);
  expect(files[0].length).toBeLessThan(100);
  const record = JSON.parse(await readFile(join(directory, files[0]), "utf8"));
  expect(typeof record.createdAt).toBe("string");
});

it("asks the vision model for complete formula transcription", () => {
  expect(visionPrompt("picture")).toContain("完整转写");
  expect(visionPrompt("picture")).toContain("箭头");
  expect(visionPrompt("picture")).toContain("不要只列名词");
  expect(visionPrompt("formula")).toContain("完整转写");
  expect(visionPrompt("formula")).toContain("箭头");
});

it("rethrows cancellation and guard failures", async () => {
  const renderer = fakeRenderer(await solidPng("#000000"));
  const llm = fakeLlm();
  const service = new VisionFallbackService(config(directory), llm.llm, renderer.renderer);
  const ctx = context();
  ctx.guard.mockRejectedValue(new Error("superseded"));
  await expect(
    service.enrich(result(docWithPicture(), [1]), {
      bytes: new Uint8Array([1]),
      context: ctx,
    }),
  ).rejects.toThrow("superseded");

  const aborted = context();
  const controller = new AbortController();
  controller.abort(new Error("canceled"));
  aborted.signal = controller.signal;
  await expect(
    service.enrich(result(docWithPicture(), [1]), {
      bytes: new Uint8Array([1]),
      context: aborted,
    }),
  ).rejects.toThrow("canceled");
});
