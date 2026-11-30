import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyUpdate, coerce, readConfigFile, resolveSettings, schema, writeConfigFile } from "../src/settings.js";
import { createConfigStore, loadConfig } from "../src/config.js";

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pab-cfg-")), "config.json");

test("with no file and no env, every setting is its default", () => {
  const { values, sources, warnings } = resolveSettings({ env: {}, fileData: {} });
  assert.equal(values.server.port, 8765);
  assert.equal(values.server.timeoutMs, 300_000);
  assert.equal(values.server.extensionId, null);
  assert.equal(values.providers.gemini.fullSize, "download");
  assert.ok(Object.values(sources).every((s) => s === "default"));
  assert.deepEqual(warnings, []);
});

test("precedence is env > file > default, and old GEMINI_* names still work", () => {
  const fileData = { server: { port: 9001, timeoutMs: 60_000 }, providers: { gemini: { fullSize: "url" } } };
  const { values, sources } = resolveSettings({ env: { GEMINI_BRIDGE_PORT: "9002", PAB_FULL_SIZE: "off" }, fileData });
  assert.equal(values.server.port, 9002);
  assert.equal(sources["server.port"], "env:GEMINI_BRIDGE_PORT");
  assert.equal(values.server.timeoutMs, 60_000);
  assert.equal(sources["server.timeoutMs"], "file");
  assert.equal(values.providers.gemini.fullSize, "off");
  assert.equal(resolveSettings({ env: { PAB_PORT: "9003", GEMINI_BRIDGE_PORT: "9002" } }).values.server.port, 9003);
});

test("invalid values fall back to the next layer with a warning", () => {
  const { values, warnings } = resolveSettings({ env: { PAB_TIMEOUT_MS: "soon" }, fileData: { server: { port: 80 } } });
  assert.equal(values.server.port, 8765);
  assert.equal(values.server.timeoutMs, 300_000);
  assert.equal(warnings.length, 2);
});

test("coerce validates by type", () => {
  const port = schema().server.fields.find((f) => f.key === "port");
  assert.deepEqual(coerce(port, "9000"), { value: 9000 });
  assert.ok(coerce(port, 9000.5).error);
  assert.ok(coerce(port, 70000).error);
  const mode = schema().providers[0].fields.find((f) => f.key === "fullSize");
  assert.ok(coerce(mode, "huge").error);
});

test("applyUpdate stores only overrides, resets with null and keeps unknown sections", () => {
  const existing = { server: { port: 9001 }, providers: { chatgpt: { fullSize: "url" } }, custom: true };
  const { data, errors } = applyUpdate(existing, {
    server: { port: null, timeoutMs: 120_000, outputDir: "~/Pictures/x" },
    providers: { gemini: { fullSize: "download" } },
  });
  assert.deepEqual(errors, {});
  assert.deepEqual(data, {
    server: { timeoutMs: 120_000, outputDir: "~/Pictures/x" },
    providers: { chatgpt: { fullSize: "url" } },
    custom: true,
    version: 1,
  });
  assert.deepEqual(existing.server, { port: 9001 }, "input is not mutated");
});

test("applyUpdate reports invalid fields by id", () => {
  const { errors } = applyUpdate({}, { server: { port: "abc" }, providers: { gemini: { fullSize: "max" } } });
  assert.deepEqual(Object.keys(errors).sort(), ["providers.gemini.fullSize", "server.port"]);
});

test("config file round trip, and broken JSON is reported, not fatal", () => {
  const file = tmpFile();
  assert.deepEqual(readConfigFile(file), { data: {}, exists: false });
  writeConfigFile(file, { version: 1, server: { port: 9100 } });
  assert.equal(loadConfig({}, { file }).port, 9100);
  fs.writeFileSync(file, "{ nope");
  const c = loadConfig({}, { file });
  assert.equal(c.port, 8765);
  assert.match(c.warnings[0], /invalid JSON/);
});

test("the config store reloads edits but keeps restart-only settings", () => {
  const file = tmpFile();
  writeConfigFile(file, { server: { port: 9200, timeoutMs: 60_000 } });
  const store = createConfigStore({}, { file });
  assert.equal(store.get().timeoutMs, 60_000);
  writeConfigFile(file, { server: { port: 9300, timeoutMs: 90_000 } });
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  assert.equal(store.get().timeoutMs, 90_000);
  assert.equal(store.get().port, 9200);
});
