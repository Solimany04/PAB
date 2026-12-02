// Runs the extension's service worker (extension/background.js) in a sandbox with a mocked
// chrome.* API, to test the download-capture fallback that keeps the Save As dialog from opening.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { EXTENSION_DIR } from "../scripts/extension-providers.js";

function event() {
  const listeners = new Set();
  return {
    listeners,
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
    fire: (...args) => [...listeners].forEach((fn) => fn(...args)),
  };
}

function loadWorker({ tabs: tabsMock = {}, scripting = { executeScript: async () => [] } } = {}) {
  const calls = { cancel: [], erase: [], removeFile: [] };
  const downloads = {
    onCreated: event(),
    onDeterminingFilename: event(),
    cancel: async (id) => { calls.cancel.push(id); },
    erase: async ({ id }) => { calls.erase.push(id); },
    removeFile: async (id) => { calls.removeFile.push(id); },
    search: async ({ id }) => [{ id, state: "interrupted" }],
  };
  const noop = () => {};
  const store = { get: async (d) => (typeof d === "object" ? d : {}), set: async () => {} };
  const chrome = {
    runtime: { getManifest: () => ({ version: "test" }), onMessage: event(), onStartup: event(), onInstalled: event() },
    storage: { local: store, session: { get: async () => ({ tabs: { gemini: 5 } }), set: async () => {} } },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    alarms: { create: noop, onAlarm: event() },
    downloads,
    tabs: tabsMock,
    scripting,
  };
  class FakeWebSocket { static OPEN = 1; static CONNECTING = 0; readyState = 0; send() {} close() {} }
  const sandbox = { chrome, WebSocket: FakeWebSocket, navigator: {}, console, setTimeout, clearTimeout, URL, btoa, fetch };
  sandbox.self = sandbox;
  sandbox.importScripts = (...files) => files.forEach((f) => vm.runInContext(fs.readFileSync(path.join(EXTENSION_DIR, f), "utf8"), sandbox));
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(EXTENSION_DIR, "background.js"), "utf8"), sandbox);
  return { worker: sandbox, downloads, calls };
}

test("cancels the provider's download before a filename (or Save As dialog) is chosen", async () => {
  const { worker, downloads, calls } = loadWorker();
  const capture = worker.captureNextDownload(worker.PAB_PROVIDERS.gemini, 5000);
  assert.equal(downloads.onDeterminingFilename.listeners.size, 1);

  let suggested = 0;
  downloads.onDeterminingFilename.fire({ id: 7, url: "blob:https://gemini.google.com/abc", mime: "image/png", referrer: "" }, () => suggested++);
  assert.deepEqual([...calls.cancel], [7], "cancelled synchronously, inside onDeterminingFilename");
  assert.equal(suggested, 1, "suggest() is always answered so the browser isn't left waiting");
  assert.deepEqual({ ...(await capture) }, { url: "blob:https://gemini.google.com/abc", mime: "image/png" });
  assert.equal(downloads.onDeterminingFilename.listeners.size, 0, "listeners removed after the capture");
  assert.equal(downloads.onCreated.listeners.size, 0);
});

test("leaves the user's own downloads alone", async () => {
  const { worker, downloads, calls } = loadWorker();
  const capture = worker.captureNextDownload(worker.PAB_PROVIDERS.chatgpt, 200);
  let suggested = 0;
  downloads.onDeterminingFilename.fire({ id: 1, url: "https://example.com/report.pdf", referrer: "https://example.com/" }, () => suggested++);
  downloads.onCreated.fire({ id: 1, url: "https://example.com/report.pdf", referrer: "https://example.com/" });
  assert.equal(suggested, 1);
  assert.deepEqual([...calls.cancel], []);
  assert.match((await capture).error, /didn't start a download/);
});

test("recognises a download by the provider page that started it", async () => {
  const { worker, downloads, calls } = loadWorker();
  const capture = worker.captureNextDownload(worker.PAB_PROVIDERS.copilot, 5000);
  downloads.onCreated.fire({ id: 3, url: "https://cdn.example.net/img.png", referrer: "https://copilot.microsoft.com/chats/1" });
  assert.equal((await capture).url, "https://cdn.example.net/img.png");
  assert.deepEqual([...calls.cancel], [3]);
});

test("stopCapture ends a pending capture once the page hook already has the image", async () => {
  const { worker, downloads } = loadWorker();
  const capture = worker.captureNextDownload(worker.PAB_PROVIDERS.gemini, 5000);
  worker.stopCapture();
  assert.ok((await capture).error);
  assert.equal(downloads.onDeterminingFilename.listeners.size, 0);
  assert.equal(downloads.onCreated.listeners.size, 0);
});

// A tab mock: one Gemini tab (id 5), already loaded and in front. `onMessage(msg, n)` answers
// chrome.tabs.sendMessage; n counts generate messages.
function geminiTab(onMessage) {
  const tab = { id: 5, windowId: 1, url: "https://gemini.google.com/app/abc", status: "complete", active: true, discarded: false };
  let n = 0;
  const sent = [];
  return {
    sent,
    tabs: {
      get: async () => tab,
      query: async () => [tab],
      update: async () => tab,
      create: async () => tab,
      reload: async () => {},
      sendMessage: async (_id, msg) => {
        sent.push(msg);
        if (msg.type === "ping") return { ok: true, ready: true };
        if (msg.type === "generate") return onMessage(msg, ++n);
        return { ok: true };
      },
    },
  };
}

const IMAGE = { base64: "aGk=", mimeType: "image/png", method: "download" };

test("page reloaded after the prompt was sent: re-checks the tab and resumes instead of sending again", { timeout: 20_000 }, async () => {
  let worker;
  const mock = geminiTab(async (msg, n) => {
    if (n === 1) {
      worker.chrome.runtime.onMessage.fire({ type: "progress", jobId: msg.jobId, stage: "Prompt sent", sent: true }, {}, () => {});
      throw new Error("A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received");
    }
    return { ok: true, result: { images: [IMAGE], text: "" } };
  });
  ({ worker } = loadWorker({ tabs: mock.tabs }));
  const res = await worker.handle("generate", { provider: "gemini", text: "x", newChat: false }, "job-1", 60000);
  assert.equal(res.images.length, 1);
  const gens = mock.sent.filter((m) => m.type === "generate");
  assert.equal(gens.length, 2);
  assert.equal(gens[0].resume, undefined);
  assert.equal(gens[1].resume, true, "second attempt only waits for the reply");
});

test("page reloaded before the prompt was sent: starts the job again", { timeout: 20_000 }, async () => {
  const mock = geminiTab(async (_msg, n) => {
    if (n === 1) throw new Error("Could not establish connection. Receiving end does not exist.");
    return { ok: true, result: { images: [IMAGE], text: "" } };
  });
  const { worker } = loadWorker({ tabs: mock.tabs });
  await worker.handle("generate", { provider: "gemini", text: "x", newChat: false }, "job-2", 60000);
  const gens = mock.sent.filter((m) => m.type === "generate");
  assert.deepEqual(gens.map((g) => g.resume), [undefined, false]);
});

test("a cancel frame reaches the page and the job ends as CANCELLED", { timeout: 20_000 }, async () => {
  let worker;
  const mock = geminiTab((msg) => new Promise((resolve) => {
    worker.__resolveGenerate = () => resolve({ ok: false, error: "Cancelled.", code: "CANCELLED" });
  }));
  ({ worker } = loadWorker({ tabs: mock.tabs }));
  const job = worker.handle("generate", { provider: "gemini", text: "x", newChat: false }, "job-3", 60000);
  await new Promise((r) => setTimeout(r, 2500));
  const status = await worker.handle("status", {});
  assert.deepEqual(JSON.parse(JSON.stringify(status.jobs.map((j) => [j.id, j.provider]))), [["job-3", "gemini"]]);
  worker.cancelJob("job-3");
  assert.ok(mock.sent.some((m) => m.type === "cancel" && m.jobId === "job-3"), "cancel forwarded to the tab");
  worker.__resolveGenerate();
  await assert.rejects(job, (e) => e.code === "CANCELLED");
  assert.equal((await worker.handle("status", {})).jobs.length, 0);
});

test("cancels a blob download from a sandboxed frame (Gemini's SafeDownloader), not another site's", async () => {
  const { worker, downloads, calls } = loadWorker();
  const capture = worker.captureNextDownload(worker.PAB_PROVIDERS.gemini, 5000);
  downloads.onDeterminingFilename.fire({ id: 4, url: "blob:https://example.com/x", referrer: "https://example.com/" }, () => {});
  assert.deepEqual([...calls.cancel], [], "another site's blob download is left alone");
  downloads.onDeterminingFilename.fire({ id: 9, url: "blob:null/5f1c", mime: "image/png", referrer: "" }, () => {});
  assert.deepEqual([...calls.cancel], [9]);
  assert.equal((await capture).url, "blob:null/5f1c");
});
