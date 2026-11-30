// End-to-end: real MCP client -> server process over stdio -> fake extension over WebSocket.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fakeExtension, freePort, sleep, TINY_PNG } from "./helpers.js";

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js");

async function startServer(env) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, LOG_LEVEL: "silent", PAB_CONFIG: path.join(os.tmpdir(), "pab-e2e-no-config.json"), ...env },
    stderr: "ignore",
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

test("generate_image saves the image and returns size info and a preview", async (t) => {
  const port = await freePort();
  const out = await fs.mkdtemp(path.join(os.tmpdir(), "gb-out-"));
  const client = await startServer({ PAB_PORT: String(port), PAB_OUTPUT_DIR: out });
  t.after(() => client.close());
  await sleep(200);

  let seen;
  const ext = await fakeExtension(port, {
    generate: async (params, { progress }) => {
      seen = params;
      progress("Gemini is generating");
      return { images: [{ base64: TINY_PNG, mimeType: "image/png", method: "download" }], text: "Here it is" };
    },
  });
  t.after(() => ext.close());

  const tools = (await client.listTools()).tools.map((x) => x.name).sort();
  assert.deepEqual(tools, ["bridge_status", "diagnose_page", "generate_image"]);

  const progress = [];
  const res = await client.callTool(
    { name: "generate_image", arguments: { prompt: "terracotta blanket", aspect_ratio: "1:1", filename_prefix: "e2e" } },
    undefined,
    { onprogress: (p) => progress.push(p.message) }
  );
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /1x1 png/);
  assert.match(res.content[0].text, /via download/);
  assert.equal(res.content[1].type, "image");
  assert.ok(progress.includes("Gemini is generating"));

  assert.equal(seen.provider, "gemini", "defaults to gemini");
  assert.equal(seen.text, "Generate an image: terracotta blanket\nAspect ratio: 1:1.");
  assert.equal(seen.fullSize, "download");
  assert.ok(Array.isArray(seen.selectors.input), "selectors/gemini.json is forwarded");
  assert.ok(seen.selectors.input.some((sel) => sel.includes("ql-editor")));

  const files = await fs.readdir(out);
  assert.equal(files.length, 1);
  assert.match(files[0], /^e2e-.*\.png$/);
});

test("generate_image routes to the requested provider with its selectors", async (t) => {
  const port = await freePort();
  const out = await fs.mkdtemp(path.join(os.tmpdir(), "pab-out-"));
  const client = await startServer({ PAB_PORT: String(port), PAB_OUTPUT_DIR: out });
  t.after(() => client.close());
  await sleep(200);

  let seen;
  const ext = await fakeExtension(port, {
    generate: async (params) => {
      seen = params;
      return { images: [{ base64: TINY_PNG, mimeType: "image/png", method: "original" }, { base64: TINY_PNG, mimeType: "image/png", method: "original" }] };
    },
  });
  t.after(() => ext.close());

  const res = await client.callTool({ name: "generate_image", arguments: { prompt: "a lighthouse at dusk", provider: "chatgpt" } });
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /from ChatGPT/);
  assert.match(res.content[0].text, /via original/);
  assert.equal(seen.provider, "chatgpt");
  assert.ok(seen.selectors.input.some((sel) => sel.includes("prompt-textarea")), "selectors/chatgpt.json is forwarded");
  assert.equal((await fs.readdir(out)).length, 2);
});

test("generate_image rejects an unknown provider", async (t) => {
  const port = await freePort();
  const client = await startServer({ PAB_PORT: String(port) });
  t.after(() => client.close());
  const res = await client.callTool({ name: "generate_image", arguments: { prompt: "x", provider: "midjourney" } });
  assert.equal(res.isError, true);
});

test("generate_image surfaces the site's text when no image comes back", async (t) => {
  const port = await freePort();
  const client = await startServer({ PAB_PORT: String(port) });
  t.after(() => client.close());
  await sleep(200);
  const ext = await fakeExtension(port, { generate: async () => ({ images: [], text: "I can't create that image." }) });
  t.after(() => ext.close());

  const res = await client.callTool({ name: "generate_image", arguments: { prompt: "x" } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /I can't create that image/);
});

test("status reports a missing extension", async (t) => {
  const port = await freePort();
  const client = await startServer({ PAB_PORT: String(port) });
  t.after(() => client.close());
  await sleep(200);
  const res = await client.callTool({ name: "bridge_status", arguments: {} });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /NOT connected/);
  assert.match(res.content[0].text, /chatgpt: ChatGPT/);
});
