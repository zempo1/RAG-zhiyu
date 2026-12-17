import { resolve } from "node:path";
import { validateConfig } from "../src/config/configuration";

const base = { STORAGE_DRIVER: "memory", JWT_SECRET: "x".repeat(32) };

it("provides vision fallback defaults", () => {
  const config = validateConfig(base);
  expect(config.VISION_FALLBACK_ENABLED).toBe(true);
  expect(config.VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT).toBe(50);
  expect(config.VISION_FALLBACK_MIN_PAGE_TEXT_CHARS).toBe(30);
  expect(config.VISION_FALLBACK_MIN_PAGE_INK_RATIO).toBe(0.005);
  expect(config.VISION_FALLBACK_MIN_PICTURE_TEXT_CHARS).toBe(4);
  expect(config.VISION_FALLBACK_MIN_PICTURE_AREA_RATIO).toBe(0.02);
  expect(config.VISION_FALLBACK_REPEATED_PICTURE_MIN_PAGES).toBe(2);
  expect(config.VISION_FALLBACK_REPEATED_TEXT_MIN_PAGES).toBe(3);
  expect(config.VISION_FALLBACK_REPEATED_TEXT_MAX_CHARS).toBe(100);
  expect(config.VISION_FALLBACK_MAX_IMAGE_SIDE).toBe(1600);
  expect(config.VISION_FALLBACK_MAX_OUTPUT_CHARS).toBe(4000);
  expect(config.VISION_FALLBACK_PROMPT_VERSION).toBe("vision-fallback-v1");
  expect(config.VISION_FALLBACK_CACHE_DIR).toBe(resolve(".data/vision-fallback"));
});

it("parses string false for VISION_FALLBACK_ENABLED and VISION_ENABLED", () => {
  const config = validateConfig({
    ...base,
    VISION_FALLBACK_ENABLED: "false",
    VISION_ENABLED: "false",
  });
  expect(config.VISION_FALLBACK_ENABLED).toBe(false);
  expect(config.VISION_ENABLED).toBe(false);
});

it("rejects invalid vision fallback ratios and limits", () => {
  for (const value of [
    { VISION_FALLBACK_MAX_CALLS_PER_DOCUMENT: -1 },
    { VISION_FALLBACK_MIN_PAGE_INK_RATIO: 1.1 },
    { VISION_FALLBACK_MIN_PAGE_INK_RATIO: "" },
    { VISION_FALLBACK_MIN_PAGE_INK_RATIO: true },
    { VISION_FALLBACK_MIN_PICTURE_AREA_RATIO: -0.1 },
    { VISION_FALLBACK_MIN_PICTURE_AREA_RATIO: " " },
    { VISION_FALLBACK_REPEATED_PICTURE_MIN_PAGES: 0 },
    { VISION_FALLBACK_MAX_IMAGE_SIDE: 32 },
    { VISION_FALLBACK_MAX_OUTPUT_CHARS: 0 },
    { VISION_FALLBACK_ENABLED: "maybe" },
  ])
    expect(() => validateConfig({ ...base, ...value })).toThrow();
});

it("resolves VISION_FALLBACK_CACHE_DIR", () => {
  const config = validateConfig({ ...base, VISION_FALLBACK_CACHE_DIR: "custom/vision" });
  expect(config.VISION_FALLBACK_CACHE_DIR).toBe(resolve("custom/vision"));
});
