import { ConfigService } from "@nestjs/config";
import { RecursiveChunker } from "../src/modules/documents/chunkers/recursive.chunker";
import { paragraphBlocks, ParsedDocument } from "../src/modules/documents/parsers/parsed-document";
import { TokenizerService } from "../src/modules/embeddings/tokenizer.service";
import {
  currentModelProfile,
  assertEmbeddingCompatible,
} from "../src/modules/embeddings/model-profile";

const config = new ConfigService({ STORAGE_DRIVER: "memory", EMBEDDING_PROVIDER: "local" });
const tokenizer = new TokenizerService(config);
const profile = currentModelProfile(config);
const split = (text: string, offset = 0) =>
  new RecursiveChunker().splitTokenStructured(
    { text, blocks: paragraphBlocks(text, null) },
    tokenizer,
    profile,
    offset,
  );

it("packs whole paragraphs before splitting sentences and repeats only complete short sentences", async () => {
  const first = "好".repeat(190) + "。";
  const overlap = "最后一句。";
  const second = "对".repeat(207) + "。";
  const text = first + overlap + "\n\n" + second;
  const chunks = await split(text, 23);
  expect(chunks.map((c) => c.text.trim())).toEqual([first + overlap, overlap + "\n\n" + second]);
  for (const c of chunks)
    expect(text.slice(c.location.start - 23, c.location.end - 23)).toBe(c.text);
});

it("cuts oversized parents at actual sentence boundaries and never overlaps a partial long sentence", async () => {
  const sentence = "甲".repeat(180) + "。";
  const text = sentence.repeat(20);
  const chunks = await split(text);
  const parents = [...new Set(chunks.map((c) => c.retrievalMetadata.parentText as string))];
  expect(parents.every((p) => p.length <= 1536 && p.length % sentence.length === 0)).toBe(true);
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    expect(c.text.length % sentence.length).toBe(0);
    expect(c.retrievalMetadata.tokenCount).toBeLessThanOrEqual(384);
    if (i) expect(c.location.start).toBe(chunks[i - 1].location.end);
  }
  expect(chunks.at(-1)?.location.end).toBe(text.length);
});

it("uses clauses and words before graphemes when one sentence is too long", async () => {
  const clause = "词".repeat(190) + "，";
  const clauses = await split(clause.repeat(4) + "结论。");
  expect(clauses[0].text).toBe(clause.repeat(2));
  const words = await split("abcdef ".repeat(100).trimEnd());
  for (const c of words)
    expect(
      c.text
        .trim()
        .split(/\s+/)
        .every((w) => w === "abcdef"),
    ).toBe(true);
  const glyph = "👩🏽‍💻";
  const clusters = await split(glyph.repeat(121) + "\u0300");
  for (const c of clusters) expect(c.text.replace(/\u0300$/, "")).toMatch(/^(?:👩🏽‍💻)+$/u);
});

it("keeps fenced code, formulas, table rows, list items and repeating headings attached to their own ranges", async () => {
  const fence = ["```md", "# code only", "", "some code", "```"].join("\n");
  const formula = ["$$", "x = a + b", "$$"].join("\n");
  const table = "| 键 | 值 |\n|---|---|\n| A | 7 |";
  const items = ["- 第一个", "- 第二个"];
  const text = ["# 章节", "开头。", fence, formula, table, ...items, "# 章节", "结尾。"].join("\n");
  const chunks = await split(text);
  const parents = chunks.map((c) => c.retrievalMetadata.parentText);
  expect(parents).toEqual(["# 章节\n开头。", fence, formula, table, ...items, "# 章节\n结尾。"]);
  expect(chunks.every((c) => c.location.heading === "章节")).toBe(true);
});

it("preserves independent formula regions, verified metadata and exact source anchors", async () => {
  const text = "E=mc²\n\nP=UI";
  const doc: ParsedDocument = { text, blocks: paragraphBlocks(text, 2) };
  for (const b of doc.blocks)
    Object.assign(b.location, {
      contentType: "formula",
      formula: { status: "verified", latex: b.text, transcription: b.text },
      anchors: [
        {
          page: 2,
          start: b.location.start,
          end: b.location.end,
          kind: "region",
          rects: [[0, 0, 1, 1]],
        },
      ],
    });
  const chunks = await new RecursiveChunker().splitTokenStructured(doc, tokenizer, profile, 300);
  expect(chunks.map((c) => c.text)).toEqual(["E=mc²", "P=UI"]);
  expect(chunks[1].location.anchors?.[0]).toMatchObject({ start: 307, end: 311 });
  expect(chunks[1].retrievalMetadata.parentLocation).toMatchObject({ formula: { latex: "P=UI" } });
});

it("marks new chunking revisions while keeping existing API indexes queryable", () => {
  const remote = new ConfigService({ STORAGE_DRIVER: "memory", EMBEDDING_PROVIDER: "siliconflow" });
  const next = currentModelProfile(remote);
  expect(next.chunkingVersion).toBe("semantic-v2");
  expect(() =>
    assertEmbeddingCompatible({ ...next, chunkingVersion: "tokens-v1" }, remote),
  ).not.toThrow();
});

it("never treats titles of address or decimal points as English sentence breaks", async () => {
  const intro = "A".repeat(376) + ". ";
  const sentence = "Dr. Smith measured 3.14 kelvin. ";
  const chunks = await split(intro + sentence.repeat(5));
  expect(chunks[0].text).toBe(intro);
  for (const c of chunks) expect(c.text.trim()).not.toMatch(/(?:Dr\.|3\.)$/);
});

it("includes complete nearby sentences fitting the visual context budget", async () => {
  const body = "示意图";
  const long = "离".repeat(120) + "。";
  const nearest = "近".repeat(64) + "。";
  const next = "次".repeat(37) + "。";
  const doc = { text: body, blocks: paragraphBlocks(body, 1) };
  doc.blocks[0].contextText = [long, nearest, next, "相关标题"].join("\n");
  const [chunk] = await new RecursiveChunker().splitTokenStructured(doc, tokenizer, profile);
  expect(chunk.retrievalMetadata.embeddingText).toBe(
    body + "\n\n相关正文：\n" + nearest + "\n相关标题",
  );
});

it("associates list introductions and table headers with evidence without changing source offsets", async () => {
  const header = "| Key | Amount |";
  const text = [
    "# 支付",
    "审核条件：",
    "- 年满十八岁",
    "- 账户可用",
    "",
    header,
    "|---|---|",
    ...Array.from({ length: 100 }, (_, i) => "| ITEM" + i + " | 3 |"),
  ].join("\n");
  const chunks = await split(text);
  const item = chunks.find((c) => c.text === "- 账户可用")!;
  expect(item.retrievalMetadata.embeddingText).toEqual(expect.stringContaining("审核条件"));
  expect(item.retrievalMetadata.embeddingText).toEqual(expect.stringContaining("支付"));
  const tail = chunks.at(-1)!;
  expect(tail.text).not.toContain(header);
  expect(tail.retrievalMetadata.embeddingText).toEqual(expect.stringContaining(header));
  for (const c of chunks) expect(text.slice(c.location.start, c.location.end)).toBe(c.text);
});

it("keeps a short heading with the beginning of an oversized first paragraph", async () => {
  const text = "# 主题\n\n" + ("第一段".repeat(30) + "。").repeat(26);
  const chunks = await split(text);
  expect(chunks[0].text).toContain("第一段");
  expect(chunks[0].retrievalMetadata.parentText).toEqual(expect.stringContaining("第一段"));
});
