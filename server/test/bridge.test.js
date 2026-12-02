import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { Bridge } from "../src/bridge.js";
import { fakeExtension, freePort, sleep } from "./helpers.js";

test("hub relays requests and progress to the extension", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  t.after(() => hub.close());
  assert.equal(await hub.start(), "hub");

  const ext = await fakeExtension(port, {
    generate: async (params, { progress }) => { progress("working"); return { echo: params.text }; },
  });
  t.after(() => ext.close());

  const stages = [];
  const res = await hub.call("generate", { text: "hi" }, { onProgress: (s) => stages.push(s) });
  assert.deepEqual(res, { echo: "hi" });
  assert.deepEqual(stages, ["working"]);
});

test("reports a clear error when no extension is connected", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  t.after(() => hub.close());
  await hub.start();
  await assert.rejects(hub.call("generate", {}), (e) => e.code === "EXT_NOT_CONNECTED");
  const status = await hub.call("status");
  assert.equal(status.extensionConnected, false);
});

test("rejects web pages and non-allowlisted extension origins", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port, extensionId: "allowed" });
  t.after(() => hub.close());
  await hub.start();
  for (const origin of ["https://evil.example", "chrome-extension://other"]) {
    const ok = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
      ws.on("open", () => { ws.close(); resolve(true); });
      ws.on("error", () => resolve(false));
    });
    assert.equal(ok, false, `${origin} should be refused`);
  }
  const ext = await fakeExtension(port, {}, { origin: "chrome-extension://allowed" });
  ext.close();
});

test("second instance becomes a peer and relays through the hub", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  const peer = new Bridge({ port });
  t.after(() => Promise.all([hub.close(), peer.close()]));
  assert.equal(await hub.start(), "hub");
  assert.equal(await peer.start(), "peer");

  const ext = await fakeExtension(port, {
    generate: async (_p, { progress }) => { progress("from extension"); return { ok: 1 }; },
    status: async () => ({ geminiTab: "https://gemini.google.com/app" }),
  });
  t.after(() => ext.close());

  const stages = [];
  assert.deepEqual(await peer.call("generate", {}, { onProgress: (s) => stages.push(s) }), { ok: 1 });
  assert.deepEqual(stages, ["from extension"]);
  const status = await peer.call("status");
  assert.equal(status.extensionConnected, true);
  assert.equal(status.extension.browser, "TestBrowser");
  assert.equal(status.peers, 1);
});

test("generate jobs are serialized across instances", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  const peer = new Bridge({ port });
  t.after(() => Promise.all([hub.close(), peer.close()]));
  await hub.start();
  await peer.start();

  let running = 0, maxRunning = 0;
  const ext = await fakeExtension(port, {
    generate: async () => { running++; maxRunning = Math.max(maxRunning, running); await sleep(80); running--; return {}; },
  });
  t.after(() => ext.close());

  await Promise.all([hub.call("generate"), peer.call("generate"), hub.call("generate")]);
  assert.equal(maxRunning, 1);
});

test("peer takes over the port when the hub exits", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  const peer = new Bridge({ port });
  t.after(() => peer.close());
  await hub.start();
  await peer.start();

  const tookOver = new Promise((r) => peer.once("role", r));
  await hub.close();
  assert.equal(await tookOver, "hub");

  const ext = await fakeExtension(port, { generate: async () => ({ via: "new hub" }) });
  t.after(() => ext.close());
  assert.deepEqual(await peer.call("generate"), { via: "new hub" });
});

test("in-flight requests fail fast if the extension disconnects", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  t.after(() => hub.close());
  await hub.start();
  const ext = await fakeExtension(port, { generate: () => new Promise(() => {}) });
  const call = hub.call("generate", {}, { timeout: 10_000 });
  await sleep(50);
  ext.close();
  await assert.rejects(call, (e) => e.code === "EXT_DISCONNECTED");
});

test("times out with a clear error", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  t.after(() => hub.close());
  await hub.start();
  const ext = await fakeExtension(port, { generate: () => new Promise(() => {}) });
  t.after(() => ext.close());
  await assert.rejects(hub.call("generate", {}, { timeout: 100 }), (e) => e.code === "TIMEOUT");
});

test("jobs for different providers run in parallel, same provider in order", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  t.after(() => hub.close());
  await hub.start();

  const running = new Map();
  let maxSameProvider = 0, maxTotal = 0;
  const ext = await fakeExtension(port, {
    generate: async ({ provider }) => {
      running.set(provider, (running.get(provider) || 0) + 1);
      maxSameProvider = Math.max(maxSameProvider, running.get(provider));
      maxTotal = Math.max(maxTotal, [...running.values()].reduce((a, b) => a + b, 0));
      await sleep(80);
      running.set(provider, running.get(provider) - 1);
      return { provider };
    },
  });
  t.after(() => ext.close());

  const stages = [];
  const results = await Promise.all([
    hub.call("generate", { provider: "gemini" }),
    hub.call("generate", { provider: "chatgpt" }),
    hub.call("generate", { provider: "gemini" }, { onProgress: (s) => stages.push(s) }),
  ]);
  assert.deepEqual(results.map((r) => r.provider), ["gemini", "chatgpt", "gemini"]);
  assert.equal(maxSameProvider, 1);
  assert.equal(maxTotal, 2);
  assert.deepEqual(stages, ["Queued behind 1 job(s)"]);
  assert.equal(hub.queued, 0);
});

test("cancelling a running job tells the extension to stop and reports CANCELLED", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  t.after(() => hub.close());
  await hub.start();
  let stopped = false;
  const ext = await fakeExtension(port, {
    generate: (_p, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => { stopped = true; reject(Object.assign(new Error("Cancelled."), { code: "CANCELLED" })); });
    }),
  });
  t.after(() => ext.close());

  const ctrl = new AbortController();
  const job = hub.call("generate", { provider: "gemini" }, { signal: ctrl.signal });
  await sleep(100);
  assert.equal(hub.jobSnapshot().active[0].state, "running");
  ctrl.abort();
  await assert.rejects(job, (e) => e.code === "CANCELLED");
  assert.equal(stopped, true);
  const status = await hub.call("status");
  assert.equal(status.jobs.active.length, 0);
  assert.equal(status.jobs.recent[0].state, "cancelled");
});

test("a queued job that is cancelled never reaches the extension", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  t.after(() => hub.close());
  await hub.start();
  const seen = [];
  let release;
  const ext = await fakeExtension(port, {
    generate: async (p) => { seen.push(p.text); if (p.text === "first") await new Promise((r) => (release = r)); return { ok: p.text }; },
  });
  t.after(() => ext.close());

  const first = hub.call("generate", { provider: "gemini", text: "first" });
  const ctrl = new AbortController();
  const second = hub.call("generate", { provider: "gemini", text: "second" }, { signal: ctrl.signal });
  await sleep(100);
  assert.deepEqual(hub.jobSnapshot().active.map((j) => j.state), ["running", "queued"]);
  ctrl.abort();
  await assert.rejects(second, (e) => e.code === "CANCELLED");
  release();
  assert.deepEqual(await first, { ok: "first" });
  const third = await hub.call("generate", { provider: "gemini", text: "third" });
  assert.deepEqual(third, { ok: "third" });
  assert.deepEqual(seen, ["first", "third"]);
});

test("a peer can cancel its job through the hub", async (t) => {
  const port = await freePort();
  const hub = new Bridge({ port });
  const peer = new Bridge({ port });
  t.after(() => Promise.all([hub.close(), peer.close()]));
  await hub.start();
  await peer.start();
  const ext = await fakeExtension(port, {
    generate: (_p, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("Cancelled."), { code: "CANCELLED" })))),
  });
  t.after(() => ext.close());
  const ctrl = new AbortController();
  const job = peer.call("generate", { provider: "gemini" }, { signal: ctrl.signal });
  await sleep(150);
  ctrl.abort();
  await assert.rejects(job, (e) => e.code === "CANCELLED");
});
