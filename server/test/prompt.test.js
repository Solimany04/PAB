import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPrompt, slug } from "../src/prompt.js";
import path from "node:path";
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

test("config reads PAB_ env vars with safe fallbacks", () => {
  const c = loadConfig({ PAB_PORT: "9000", PAB_FULL_SIZE: "url", PAB_TIMEOUT_MS: "-5", PAB_DEFAULT_PROVIDER: "chatgpt" });
  assert.equal(c.port, 9000);
  assert.equal(c.fullSize, "url");
  assert.equal(c.timeoutMs, 300000);
  assert.equal(c.defaultProvider, "chatgpt");
  assert.equal(c.providers.grok.fullSize, "url");
  assert.match(c.providers.copilot.selectorsFile, /selectors[\\/]copilot\.json$/);
  assert.equal(loadConfig({ PAB_FULL_SIZE: "nonsense" }).fullSize, "download");
  assert.equal(loadConfig({ PAB_DEFAULT_PROVIDER: "nope" }).defaultProvider, "gemini");
});

test("config still honours v1 GEMINI_* env vars", () => {
  const c = loadConfig({ GEMINI_BRIDGE_PORT: "9100", GEMINI_FULL_SIZE: "off", GEMINI_SELECTORS_FILE: "/tmp/g.json" });
  assert.equal(c.port, 9100);
  assert.equal(c.fullSize, "off");
  assert.equal(c.providers.gemini.selectorsFile, path.resolve("/tmp/g.json"));
  assert.equal(loadConfig({ PAB_PORT: "1", GEMINI_BRIDGE_PORT: "2" }).port, 1, "PAB_ wins");
});
