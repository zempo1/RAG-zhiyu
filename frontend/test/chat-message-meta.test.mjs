import test from "node:test";
import assert from "node:assert/strict";
import {
  formatMessageDateTime,
  formatMessageTime,
} from "../src/utils/message-time.ts";
import { copyText } from "../src/utils/clipboard.ts";

test("message time shows HH:mm for today and adds the date for older messages", () => {
  const now = new Date(2026, 11, 19, 18, 0, 0);
  assert.equal(formatMessageTime(new Date(2026, 11, 19, 13, 7, 0), now), "13:07");
  assert.equal(formatMessageTime(new Date(2026, 11, 19, 9, 5, 0), now), "09:05");
  assert.equal(formatMessageTime(new Date(2026, 11, 18, 9, 5, 0), now), "12-18 09:05");
  assert.equal(formatMessageTime(new Date(2026, 0, 2, 23, 59, 0), now), "01-02 23:59");
  assert.equal(formatMessageTime(new Date(2025, 11, 31, 23, 59, 0), now), "2025-12-31 23:59");
});

test("message time accepts backend strings, full timestamp titles, and rejects invalid input", () => {
  const now = new Date(2026, 11, 19, 18, 0, 0);
  const today = new Date(2026, 11, 19, 13, 7, 8);
  assert.equal(formatMessageTime(today.toISOString(), now), "13:07");
  assert.equal(formatMessageTime("2026-12-19T13:07:08.000", now), "13:07");
  assert.equal(formatMessageDateTime(today.toISOString()), "2026-12-19 13:07:08");
  assert.equal(formatMessageTime(null, now), "");
  assert.equal(formatMessageTime("not-a-date", now), "");
  assert.equal(formatMessageDateTime(undefined), "");
});

test("copyText prefers the async clipboard API and falls back when it is unavailable or rejected", async () => {
  const copied = [];
  assert.equal(
    await copyText("第一行\n第二行", {
      writeText: async (text) => {
        copied.push(text);
      },
    }),
    true,
  );
  assert.deepEqual(copied, ["第一行\n第二行"]);

  const legacy = [];
  const fallback = (text) => {
    legacy.push(text);
    return true;
  };
  assert.equal(
    await copyText("fallback after rejection", {
      writeText: async () => {
        throw new Error("permission denied");
      },
      legacyCopy: fallback,
    }),
    true,
  );
  assert.equal(await copyText("no async api", { legacyCopy: fallback }), true);
  assert.deepEqual(legacy, ["fallback after rejection", "no async api"]);
  assert.equal(
    await copyText("both fail", {
      writeText: async () => {
        throw new Error("denied");
      },
      legacyCopy: () => false,
    }),
    false,
  );
});
