import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Bridge } from "../src/bridge.js";
import { CloudLink, backoffDelay, dashboardUrls, providerStates } from "../src/cloud-link.js";
import { loadConfig } from "../src/config.js";
import { resolveSettings, applyUpdate, schema } from "../src/settings.js";
import { describeCloud } from "../src/tools.js";
import { fakeExtension, freePort, sleep, TINY_PNG } from "./helpers.js";
import { fakeDashboard } from "./fake-dashboard.js";

const FAST = { backoffBaseMs: 20, backoffMaxMs: 100, settingsPollMs: 50, statusRefreshMs: 60_000, statusDebounceMs: 10, deadMs: 60_000 };

/** A hub, a fake extension, a fake dashboard and a CloudLink between them. */
async function setup(t, { cloud = {}, handlers = {}, dash: dashOpts = {}, options = {} } = {}) {
  const port = await freePort();
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "pab-cloud-"));
  t.after(() => fs.rmSync(outputDir, { recursive: true, force: true }));
  const dash = await fakeDashboard(dashOpts);
  t.after(() => dash.close());
  const hub = new Bridge({ port });
  t.after(() => hub.close());
  await hub.start();
  const ext = await fakeExtension(port, {
    status: async () => ({ tabs: { gemini: "https://gemini.google.com/app/1", chatgpt: null } }),
    generate: async () => ({ images: [{ base64: TINY_PNG, mimeType: "image/png", method: "download" }], text: "here you go" }),
    ...handlers,
  });
  t.after(() => ext.close());

  const base = loadConfig({}, { file: path.join(outputDir, "none.json") });
  const settings = { enabled: true, url: dash.url, deviceToken: "pabd_test", uploadLocalJobs: true, ...cloud };
  const getConfig = () => ({ ...base, outputDir, cloud: settings });
  const link = new CloudLink({ bridge: hub, getConfig, version: "9.9.9", options: { ...FAST, ...options } });
  hub.statusExtras = () => link.state();
  t.after(() => link.stop());
  return { hub, ext, dash, link, settings, outputDir };
}

// ---------------- pure helpers ----------------

test("dashboardUrls builds REST and WebSocket URLs and refuses plain http off localhost", () => {
  assert.deepEqual(dashboardUrls("https://pab.example.com/"), { api: "https://pab.example.com/api/v1", ws: "wss://pab.example.com/ws/device/", host: "pab.example.com" });
  assert.equal(dashboardUrls("http://127.0.0.1:8000").ws, "ws://127.0.0.1:8000/ws/device/");
  assert.match(dashboardUrls("http://pab.example.com").error, /https/);
  assert.match(dashboardUrls("not a url").error, /valid/);
});

test("backoff doubles from 1 s to a 60 s cap with jitter", () => {
  const mid = { random: () => 0.5 };
  assert.deepEqual([0, 1, 2, 3, 6, 7, 20].map((n) => backoffDelay(n, mid)), [1000, 2000, 4000, 8000, 60000, 60000, 60000]);
  assert.equal(backoffDelay(0, { random: () => 0 }), 800);
  assert.equal(backoffDelay(0, { random: () => 1 }), 1200);
  assert.equal(backoffDelay(10, { random: () => 1 }), 60000);
});

test("providerStates maps the hub status to dashboard states", () => {
  const byId = (list) => Object.fromEntries(list.map((p) => [p.provider, p.state]));
  assert.deepEqual(byId(providerStates(null)), { gemini: "unknown", chatgpt: "unknown", copilot: "unknown", grok: "unknown" });
  const status = {
    extensionConnected: true,
    browser: { tabs: { gemini: "https://gemini.google.com/app", chatgpt: "https://chatgpt.com/", copilot: null } },
    jobs: { active: [{ provider: "chatgpt", state: "running", stage: "Waiting" }] },
  };
  const errors = new Map([["grok", { code: "SIGNED_OUT", message: "x" }]]);
  assert.deepEqual(byId(providerStates(status, errors)), { gemini: "ready", chatgpt: "busy", copilot: "no_tab", grok: "signed_out" });
  errors.set("gemini", { code: "EXT_ERROR", message: "No prompt box\nmore" });
  const gemini = providerStates(status, errors).find((p) => p.provider === "gemini");
  assert.deepEqual(gemini, { provider: "gemini", state: "error", detail: "No prompt box" });
});

test("cloud settings are off by default and read PAB_CLOUD_* env vars", () => {
  const { values } = resolveSettings({ env: {} });
  assert.deepEqual(values.cloud, { enabled: false, url: null, deviceToken: null, uploadLocalJobs: true });
  const env = { PAB_CLOUD_ENABLED: "true", PAB_CLOUD_URL: "https://pab.example.com", PAB_CLOUD_TOKEN: "pabd_x" };
  const r = resolveSettings({ env });
  assert.equal(r.values.cloud.enabled, true);
  assert.equal(r.values.cloud.url, "https://pab.example.com");
  assert.equal(r.sources["cloud.deviceToken"], "env:PAB_CLOUD_TOKEN");
  assert.equal(schema().cloud.fields.find((f) => f.key === "deviceToken").secret, true);
  const { data } = applyUpdate({}, { cloud: { enabled: true, url: "https://pab.example.com", uploadLocalJobs: true } });
  assert.deepEqual(data.cloud, { enabled: true, url: "https://pab.example.com" }, "defaults are not written");
});

test("describeCloud summarizes the link for bridge_status", () => {
  assert.equal(describeCloud({ enabled: false }), "Dashboard link: off (local only)");
  assert.equal(describeCloud({ enabled: true, state: "connected", host: "pab.example.com", device: 7, webJobs: 0 }), "Dashboard link: connected to pab.example.com (device 7)");
  assert.match(describeCloud({ enabled: true, state: "stopped", detail: "token rejected" }), /stopped - token rejected/);
});

// ---------------- link against a fake dashboard ----------------

test("stays off and never dials out unless enabled with a URL and token", async (t) => {
  const { link, dash, settings } = await setup(t, { cloud: { enabled: false } });
  link.start();
  await sleep(150);
  assert.equal(dash.connections.length, 0);
  assert.equal(link.state().cloud.state, "off");

  settings.enabled = true;
  settings.deviceToken = null;
  await sleep(150);
  assert.equal(dash.connections.length, 0);
  assert.match(link.state().cloud.detail, /token/);
});

test("connects with the device token, says hello, answers pings and reports status", async (t) => {
  const { link, dash, hub } = await setup(t);
  link.start();
  const conn = await dash.connection(1);
  assert.equal(conn.auth, "Device pabd_test");
  const hello = await dash.frame("hello");
  assert.equal(hello.version, "9.9.9");
  assert.equal(hello.protocol, 1);
  const states = Object.fromEntries(hello.providers.map((p) => [p.provider, p.state]));
  assert.deepEqual(states, { gemini: "ready", chatgpt: "no_tab", copilot: "no_tab", grok: "no_tab" });

  await sleep(50);
  assert.equal(link.state().cloud.state, "connected");
  assert.equal(link.state().cloud.device, 7);
  dash.send({ type: "ping" });
  await dash.frame("pong");

  // the hub's status (and so bridge_status) carries the link state
  const status = await hub.call("status");
  assert.equal(status.cloud.state, "connected");
});

test("runs a dashboard job through the provider queue, uploads its image and reports done", async (t) => {
  let seen = null;
  const { link, dash, outputDir } = await setup(t, {
    handlers: {
      generate: async (params, { progress }) => {
        seen = params;
        progress("Gemini is generating");
        return { images: [{ base64: TINY_PNG, mimeType: "image/png", method: "download" }], text: "done!" };
      },
    },
  });
  link.start();
  await dash.frame("hello");
  await sleep(30);
  dash.send({ type: "job.submit", job: 42, provider: "gemini", prompt: "a red fox", aspect_ratio: "4:5" });

  await dash.frame("job.accepted", (f) => f.job === 42);
  const progress = await dash.frame("job.progress", (f) => f.job === 42);
  assert.equal(progress.stage, "Gemini is generating");
  const upload = await dash.request((r) => r.job === 42);
  assert.equal(upload.auth, "Device pabd_test");
  assert.equal(upload.method, "download");
  assert.equal(upload.file.type, "image/png");
  assert.deepEqual(upload.file.bytes, Buffer.from(TINY_PNG, "base64"));
  const done = await dash.frame("job.done", (f) => f.job === 42);
  assert.equal(done.reply_text, "done!");

  assert.match(seen.text, /a red fox/);
  assert.match(seen.text, /Aspect ratio: 4:5/);
  assert.equal(seen.meta, undefined, "meta is not sent to the extension");
  assert.equal(fs.readdirSync(outputDir).filter((f) => f.endsWith(".png")).length, 1, "a local copy is saved");
  // web jobs are not reported again as local jobs
  await sleep(50);
  assert.equal(dash.rest.filter((r) => r.url === "/api/v1/device/generations/").length, 0);
});

test("rejects a job for an unknown provider and answers a repeated submit with the same result", async (t) => {
  const { link, dash } = await setup(t);
  link.start();
  await dash.frame("hello");
  await sleep(30);
  dash.send({ type: "job.submit", job: 5, provider: "midjourney", prompt: "x" });
  const failed = await dash.frame("job.failed", (f) => f.job === 5);
  assert.equal(failed.code, "BAD_PROVIDER");
  dash.send({ type: "job.submit", job: 5, provider: "midjourney", prompt: "x" });
  await sleep(100);
  assert.equal(dash.frames.filter((f) => f.type === "job.failed" && f.job === 5).length, 2);
  dash.send({ type: "job.submit", job: 6, provider: "gemini", prompt: "" });
  assert.equal((await dash.frame("job.failed", (f) => f.job === 6)).code, "BAD_REQUEST");
});

test("job.cancel stops a running dashboard job", async (t) => {
  const { link, dash } = await setup(t, {
    handlers: {
      generate: (_p, { signal }) => new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(Object.assign(new Error("Cancelled."), { code: "CANCELLED" })));
      }),
    },
  });
  link.start();
  await dash.frame("hello");
  await sleep(30);
  dash.send({ type: "job.submit", job: 9, provider: "gemini", prompt: "slow" });
  await dash.frame("job.accepted", (f) => f.job === 9);
  await sleep(50);
  dash.send({ type: "job.cancel", job: 9 });
  const failed = await dash.frame("job.failed", (f) => f.job === 9);
  assert.equal(failed.code, "CANCELLED");
});

test("a failed upload is reported as UPLOAD_FAILED", async (t) => {
  const { link, dash } = await setup(t);
  dash.state.uploadStatus = 400;
  link.start();
  await dash.frame("hello");
  await sleep(30);
  dash.send({ type: "job.submit", job: 11, provider: "gemini", prompt: "a cat" });
  const failed = await dash.frame("job.failed", (f) => f.job === 11);
  assert.equal(failed.code, "UPLOAD_FAILED");
});

test("reconnects after the link drops and delivers a job result that finished meanwhile", async (t) => {
  let finish;
  const { link, dash } = await setup(t, {
    handlers: {
      generate: () => new Promise((resolve) => { finish = () => resolve({ images: [{ base64: TINY_PNG, mimeType: "image/png", method: "original" }] }); }),
    },
    options: { backoffBaseMs: 300, backoffMaxMs: 300 },
  });
  link.start();
  await dash.frame("hello");
  await sleep(30);
  dash.send({ type: "job.submit", job: 21, provider: "chatgpt", prompt: "a boat" });
  await dash.frame("job.accepted", (f) => f.job === 21);
  dash.drop(1012);
  await sleep(50);
  assert.equal(link.state().cloud.state, "waiting");
  finish();
  await dash.request((r) => r.job === 21);
  const done = await dash.frame("job.done", (f) => f.job === 21, 5000);
  assert.equal(done.job, 21);
  assert.equal(dash.connections.length, 2);
});

test("stops retrying after close code 4401 until the token changes", async (t) => {
  const { link, dash, settings } = await setup(t, { cloud: { deviceToken: "pabd_wrong" } });
  link.start();
  await dash.connection(1);
  await sleep(250);
  assert.equal(dash.connections.length, 1, "no retry with a rejected token");
  assert.equal(link.state().cloud.state, "stopped");
  assert.match(link.state().cloud.detail, /token/);

  settings.deviceToken = "pabd_test";
  const conn = await dash.connection(2);
  assert.equal(conn.auth, "Device pabd_test");
  await dash.frame("hello");
});

test("close code 4409 (replaced by another connection) stops without a reconnect loop", async (t) => {
  const { link, dash } = await setup(t);
  link.start();
  await dash.frame("hello");
  await sleep(30);
  dash.drop(4409);
  await sleep(250);
  assert.equal(dash.connections.length, 1);
  assert.equal(link.state().cloud.state, "stopped");
  assert.match(link.state().cloud.detail, /same device token/);
});

test("tolerates error frames (UNSUPPORTED) from a dashboard without job dispatch", async (t) => {
  const { link, dash } = await setup(t);
  link.start();
  await dash.frame("hello");
  await sleep(30);
  dash.send({ type: "error", code: "UNSUPPORTED", message: "job frames are not supported yet" });
  dash.send({ type: "ping" });
  await dash.frame("pong");
  assert.equal(link.state().cloud.state, "connected");
});

test("an HTTP 403 answer to the upgrade counts as a revoked device", async (t) => {
  const { link, dash } = await setup(t, { dash: { httpReject: 403 } });
  link.start();
  await dash.connection(1);
  await sleep(250);
  assert.equal(dash.connections.length, 1);
  assert.equal(link.state().cloud.state, "stopped");
  assert.match(link.state().cloud.detail, /revoked/);
});

test("adds local jobs (from Claude) to the dashboard history with their images", async (t) => {
  const { link, dash, hub } = await setup(t);
  link.start();
  await dash.frame("hello");
  await hub.call("generate", { provider: "gemini", text: "Generate an image: a tree", meta: { prompt: "a tree", aspectRatio: "1:1", source: "local" } });
  const created = await dash.request((r) => r.url === "/api/v1/device/generations/");
  assert.deepEqual(created.json, { provider: "gemini", prompt: "a tree", aspect_ratio: "1:1", status: "succeeded", reply_text: "here you go" });
  const upload = await dash.request((r) => r.job === created.id);
  assert.equal(upload.method, "download");
});

test("does not upload local jobs when uploadLocalJobs is off", async (t) => {
  const { link, dash, hub } = await setup(t, { cloud: { uploadLocalJobs: false } });
  link.start();
  await dash.frame("hello");
  await hub.call("generate", { provider: "gemini", text: "x", meta: { prompt: "x", source: "local" } });
  await sleep(100);
  assert.equal(dash.rest.length, 0);
});

test("only the hub holds the link: a peer instance never connects", async (t) => {
  const { hub, dash } = await setup(t, { cloud: { enabled: false } });
  const peer = new Bridge({ port: hub.port });
  t.after(() => peer.close());
  assert.equal(await peer.start(), "peer");
  const base = loadConfig({}, { file: path.join(os.tmpdir(), "pab-none.json") });
  const link = new CloudLink({ bridge: peer, getConfig: () => ({ ...base, cloud: { enabled: true, url: dash.url, deviceToken: "pabd_test" } }), version: "9.9.9", options: FAST });
  t.after(() => link.stop());
  link.start();
  await sleep(150);
  assert.equal(dash.connections.length, 0);
  assert.match(link.state().cloud.detail, /Another PAB instance/);
});

test("pushes a status frame when a provider becomes busy", async (t) => {
  let finish;
  const { link, dash, hub } = await setup(t, {
    handlers: { generate: () => new Promise((r) => { finish = () => r({ images: [] }); }) },
    cloud: { uploadLocalJobs: false },
  });
  link.start();
  await dash.frame("hello");
  await sleep(50);
  const job = hub.call("generate", { provider: "gemini", text: "x" });
  const busy = await dash.frame("status", (f) => f.providers.some((p) => p.provider === "gemini" && p.state === "busy"));
  assert.ok(busy);
  finish();
  await job;
});
