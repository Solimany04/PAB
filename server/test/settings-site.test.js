import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSettingsHandler, createSettingsSite, newToken } from "../src/settings-site.js";
import { Bridge } from "../src/bridge.js";
import { fakeExtension, freePort, sleep } from "./helpers.js";

async function start(t, env = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pab-site-")), "config.json");
  const site = createSettingsSite({ file, env });
  const url = await site.listen();
  t.after(() => site.close());
  const base = url.split("#")[0].replace(/\/$/, "");
  const call = (method, p, body, headers = {}) =>
    fetch(base + p, {
      method,
      headers: { "X-PAB-Token": site.token, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  return { file, site, url, base, call };
}

test("serves the page and puts the token in the URL fragment", async (t) => {
  const { url, base } = await start(t);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]{20,}$/);
  const res = await fetch(base + "/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-security-policy"), /default-src 'self'/);
  assert.match(await res.text(), /PAB settings/);
});

test("the API needs the token", async (t) => {
  const { call } = await start(t);
  assert.equal((await call("GET", "/api/settings", undefined, { "X-PAB-Token": "wrong" })).status, 403);
  assert.equal((await call("GET", "/api/settings")).status, 200);
});

test("a foreign Host header is refused (DNS rebinding)", async (t) => {
  const { base, site } = await start(t);
  const { port } = new URL(base);
  const http = await import("node:http");
  const status = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: "/api/settings", headers: { Host: `evil.example:${port}`, "X-PAB-Token": site.token } }, (res) => resolve(res.statusCode)).on("error", reject);
  });
  assert.equal(status, 421);
});

test("saving writes only overrides to the file and returns the new state", async (t) => {
  const { call, file } = await start(t);
  const initial = await (await call("GET", "/api/settings")).json();
  assert.equal(initial.fileExists, false);
  assert.equal(initial.values.server.port, 8765);

  const res = await call("PUT", "/api/settings", { server: { timeoutMs: 120000, port: 8765 }, providers: { gemini: { fullSize: "url" } } });
  assert.equal(res.status, 200);
  const state = await res.json();
  assert.equal(state.sources["server.timeoutMs"], "file");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { server: { timeoutMs: 120000 }, providers: { gemini: { fullSize: "url" } }, version: 1 });

  await call("PUT", "/api/settings", { server: { timeoutMs: null }, providers: { gemini: { fullSize: null } } });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { version: 1 });
});

test("invalid values are rejected per field and nothing is written", async (t) => {
  const { call, file } = await start(t);
  const res = await call("PUT", "/api/settings", { server: { port: 99 } });
  assert.equal(res.status, 400);
  assert.ok((await res.json()).fields["server.port"]);
  assert.equal(fs.existsSync(file), false);
});

test("a broken config file is not overwritten", async (t) => {
  const { call, file } = await start(t);
  fs.writeFileSync(file, "{ broken");
  const res = await call("PUT", "/api/settings", { server: { timeoutMs: 120000 } });
  assert.equal(res.status, 409);
  assert.equal(fs.readFileSync(file, "utf8"), "{ broken");
});

test("bridge status reports a running hub and its extension", async (t) => {
  const port = await freePort();
  const { call } = await start(t, { PAB_PORT: String(port) });
  assert.deepEqual(await (await call("GET", "/api/bridge")).json(), { port, running: false, status: null });

  const bridge = new Bridge({ port });
  await bridge.start();
  t.after(() => bridge.close());
  const ext = await fakeExtension(port, { status: async () => ({ tabs: {} }) });
  t.after(() => ext.close());
  const b = await (await call("GET", "/api/bridge")).json();
  assert.equal(b.running, true);
  assert.equal(b.status.extensionConnected, true);
});

test("the hub serves the settings page on the bridge port and hands the link only to the extension", async (t) => {
  const port = await freePort();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pab-hub-")), "config.json");
  const token = newToken();
  const handler = createSettingsHandler({ file, env: {}, token, port: () => port });
  const url = `http://127.0.0.1:${port}/#token=${token}`;
  const bridge = new Bridge({ port, web: { handler, url: () => url } });
  await bridge.start();
  t.after(() => bridge.close());

  const ext = await fakeExtension(port, {});
  t.after(() => ext.close());
  await sleep(50);
  const welcome = ext.received.find((m) => m.type === "welcome");
  assert.equal(welcome?.settingsUrl, url);

  const page = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /PAB settings/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/settings`)).status, 403);
  const ok = await fetch(`http://127.0.0.1:${port}/api/settings`, { headers: { "X-PAB-Token": token } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).file, file);
});

test("a bridge without web pages still answers plain HTTP with 404", async (t) => {
  const port = await freePort();
  const bridge = new Bridge({ port });
  await bridge.start();
  t.after(() => bridge.close());
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
});
