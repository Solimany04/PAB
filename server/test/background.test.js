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

function loadWorker() {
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
    storage: { local: store, session: store },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    alarms: { create: noop, onAlarm: event() },
    downloads,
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
