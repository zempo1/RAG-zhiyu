import { ConfigService } from "@nestjs/config";
import { jest } from "@jest/globals";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PdfVisualService } from "../src/modules/documents/parsers/pdf/vision/pdf-visual.service";
import { parseVisualBlocks } from "../src/modules/documents/parsers/pdf/vision/vision-output";
import { decodeVisualBlocks } from "../src/modules/documents/parsers/pdf/vision/vision-output";
import { verifiedFormula } from "../src/modules/documents/parsers/pdf/vision/vision-output";
import { ModelOutputError } from "../src/modules/llm/llm.types";

const formulaBlock = (latex: string, transcription: string) => ({
  type: "formula" as const,
  text: "",
  formula: { status: "uncertain" as const, latex, transcription },
});

it("verifies a formula when both reads agree on LaTeX even if the transcription is worded differently", () => {
  const first = formulaBlock(
    "2\\mathrm{H_2O} \\xrightarrow{\\text{光子}} 4\\mathrm{e^-} + \\mathrm{O_2} + 4\\mathrm{H^+}",
    "2H2O 光子箭头 4e- 加 O2 加 4H+",
  );
  const second = formulaBlock(
    "2H_2O \\xrightarrow{\\text{光子}} 4e^- + O_2 + 4H^+",
    "2H2O 光子→ 4e- + O2 + 4H+",
  );
  expect(verifiedFormula(first as any, second as any).formula).toMatchObject({
    status: "verified",
    latex: first.formula.latex,
  });
});

it("rejects a formula when the two reads disagree on LaTeX", () => {
  const first = formulaBlock("2H_2O \\rightarrow 4e^- + O_2 + 4H^+", "2H2O → 4e- + O2 + 4H+");
  const second = formulaBlock("2H_2O \\rightarrow 4e^- + O_2 + 2H^+", "2H2O → 4e- + O2 + 2H+");
  expect(verifiedFormula(first as any, second as any).formula?.status).toBe("uncertain");
});

it("retries a length-capped region once with a terse instruction", async () => {
  const prompts: string[] = [];
  const service = new PdfVisualService(
    new ConfigService({ VISION_CONCURRENCY: 1 }),
    {
      complete: async (prompt: string) => {
        prompts.push(prompt);
        if (prompts.length === 1)
          throw new ModelOutputError("回答达到输出长度上限，请缩小问题范围或分次提问", "length");
        return '{"blocks":[{"type":"figure","text":"流程图：术前→放疗"}]}';
      },
    } as any,
    {} as any,
  ) as any;
  await expect(
    service.vision(Buffer.from("image"), { context: "" }, 26, 1, {
      userId: 1,
      documentId: 45,
      versionId: 44,
    }),
  ).resolves.toEqual([{ type: "figure", text: "流程图：术前→放疗" }]);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).not.toContain("超过长度上限");
  expect(prompts[1]).toContain("超过长度上限");
});

it("does not retry forever when the terse retry is also length-capped", async () => {
  let calls = 0;
  const service = new PdfVisualService(
    new ConfigService({ VISION_CONCURRENCY: 1 }),
    {
      complete: async () => {
        calls++;
        throw new ModelOutputError("回答达到输出长度上限", "length");
      },
    } as any,
    {} as any,
  ) as any;
  await expect(
    service.vision(Buffer.from("image"), { context: "" }, 26, 1, {
      userId: 1,
      documentId: 45,
      versionId: 44,
    }),
  ).rejects.toThrow("输出长度上限");
  expect(calls).toBe(2);
});

it("accepts complete Markdown table lines and structured cells without another vision read", () => {
  const lines = ["| Item | Quantity |", "| --- | --- |", "| A | 1 |"];
  expect(decodeVisualBlocks({ blocks: [{ type: "table", text: lines }] })).toEqual([
    { type: "table", text: lines.join("\n") },
  ]);
  expect(
    decodeVisualBlocks({
      blocks: [{ type: "table", text: { headers: ["Item", "Quantity"], rows: [["A", "1"]] } }],
    }),
  ).toEqual([{ type: "table", text: lines.join("\n") }]);
  expect(() =>
    decodeVisualBlocks({
      blocks: [{ type: "table", text: { headers: ["Item", "Quantity"], rows: [["A"]] } }],
    }),
  ).toThrow("text 必须为字符串");
});

it("correlates invalid output and its repair without logging the returned document text", async () => {
  const service = new PdfVisualService(
    new ConfigService(),
    {
      complete: async () => '{"blocks":[{"type":"figure","text":{"secret":"private sentence"}}]}',
    } as any,
    {} as any,
  ) as any;
  const warnings = jest.spyOn(service.logger, "warn").mockImplementation(() => {});
  await expect(
    service.vision(Buffer.from("image"), { context: "" }, 6, 2, {
      userId: 1,
      documentId: 38,
      versionId: 37,
      taskId: 204,
      attempt: 1,
    }),
  ).rejects.toThrow("text 必须为字符串");
  const events = warnings.mock.calls.map(([value]) => JSON.parse(String(value)));
  expect(events).toHaveLength(2);
  expect(events.map((x) => x.repair)).toEqual([false, true]);
  expect(events[0]).toMatchObject({
    taskId: 204,
    page: 6,
    region: 2,
    field: "blocks[0].text",
    received: "object",
  });
  expect(events[0].requestId).not.toBe(events[1].requestId);
  expect(JSON.stringify(events)).not.toContain("private sentence");
});

it("reuses a validated regional result when just the formula rules change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vision-cache-version-"));
  const previous = join(dir, "previous.json");
  const next = join(dir, "next.json");
  const service = new PdfVisualService(new ConfigService(), {} as any, {} as any) as any;
  const scope = { userId: 1, documentId: 1, versionId: 1 };
  const result = [{ type: "figure", text: "system flow" }];
  const validate = (blocks: unknown) => parseVisualBlocks({ blocks }, false, true);
  try {
    await writeFile(previous, JSON.stringify(result));
    const produce = () => {
      throw new Error("unexpected visual request");
    };
    expect(await service.sharedRecognition(next, scope, produce, validate, previous)).toEqual(
      result,
    );
    expect(await service.sharedRecognition(next, scope, produce, validate)).toEqual(result);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([
  { type: "ocr", text: "literal text" },
  { result: { blocks: [{ type: "ocr", text: "literal text" }] } },
  { blocks: { type: "ocr", content: "literal text" } },
  { blocks: [{ type: "text", text: ["literal", "text"] }] },
  { blocks: [{ type: "ocr", text: { lines: ["literal", "text"] } }] },
])("normalizes supported JSON envelopes locally without another image request", async (body) => {
  let calls = 0;
  const service = new PdfVisualService(
    new ConfigService(),
    {
      complete: async () => {
        calls++;
        return JSON.stringify(body);
      },
    } as any,
    {} as any,
  ) as any;
  await expect(
    service.vision(Buffer.from("image"), { context: "" }, 1, 1, {
      userId: 1,
      documentId: 1,
      versionId: 1,
    }),
  ).resolves.toEqual([
    {
      type: "ocr",
      text: JSON.stringify(body).includes('["literal","text"]') ? "literal\ntext" : "literal text",
    },
  ]);
  expect(calls).toBe(1);
});

it("retries a single timed-out request inside the regional budget and frees its slot", async () => {
  let calls = 0;
  const model = {
    complete: async (_p: string, _k: unknown, _i: unknown, signal: AbortSignal) => {
      calls++;
      if (calls > 1) return '{"blocks":[]}';
      return new Promise<string>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    },
  };
  const service = new PdfVisualService(
    new ConfigService({
      VISION_CONCURRENCY: 1,
      VISION_TIMEOUT_MS: 1200,
      VISION_REQUEST_TIMEOUT_MS: 30,
    }),
    model as any,
    {} as any,
  ) as any;
  await expect(
    service.vision(Buffer.from("image"), { context: "" }, 1, 1, {
      userId: 1,
      documentId: 1,
      versionId: 1,
    }),
  ).resolves.toEqual([]);
  expect(calls).toBe(2);
});

it("keeps the original total-deadline reason instead of a provider AbortError", async () => {
  const service = new PdfVisualService(
    new ConfigService({ VISION_CONCURRENCY: 1, VISION_TIMEOUT_MS: 30 }),
    {
      complete: async (_p: string, _k: unknown, _i: unknown, signal: AbortSignal) =>
        new Promise((_r, reject) =>
          signal.addEventListener("abort", () => reject(new Error("Request was aborted.")), {
            once: true,
          }),
        ),
    } as any,
    {} as any,
  ) as any;
  await expect(
    service.vision(Buffer.from("image"), { context: "" }, 1, 1, {
      userId: 1,
      documentId: 1,
      versionId: 1,
    }),
  ).rejects.toThrow("总时限");
});
