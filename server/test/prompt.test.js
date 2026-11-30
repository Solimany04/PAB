import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPrompt, slug } from "../src/prompt.js";
import { loadConfig } from "../src/config.js";

test("adds an image instruction only when needed", () => {
  assert.equal(buildPrompt({ prompt: "a red blanket on a sofa" }), "Generate an image: a red blanket on a sofa");
  assert.equal(buildPrompt({ prompt: "A photo of a red blanket" }), "A photo of a red blanket");
  assert.equal(buildPrompt({ prompt: "make it blue", hasReferences: true }), "make it blue");
  assert.equal(buildPrompt({ prompt: "  exact text  ", raw_prompt: true }), "exact text");
});

test("appends aspect ratio", () => {
  assert.equal(buildPrompt({ prompt: "poster of a shoe", aspect_ratio: "4:5" }), "poster of a shoe\nAspect ratio: 4:5.");
});

test("slug is filesystem safe and bounded", () => {
  assert.equal(slug("Red Winter Blanket / Sofa!"), "red-winter-blanket-sofa");
  assert.equal(slug("بطانية"), "image");
  assert.ok(slug("x".repeat(100)).length <= 40);
});

test("config reads env with safe fallbacks", () => {
  const file = "/nonexistent/pab-config.json";
  const c = loadConfig({ GEMINI_BRIDGE_PORT: "9000", GEMINI_FULL_SIZE: "url", GEMINI_TIMEOUT_MS: "-5" }, { file });
  assert.equal(c.port, 9000);
  assert.equal(c.fullSize, "url");
  assert.equal(c.timeoutMs, 300000);
  assert.equal(loadConfig({ GEMINI_FULL_SIZE: "nonsense" }, { file }).fullSize, "download");
});
