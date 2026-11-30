// Keeps the server's provider list, the selector files and the extension's registry and manifest in sync.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDERS, PROVIDER_IDS, DEFAULT_PROVIDER } from "../src/providers.js";
import { loadExtensionProviders, EXTENSION_DIR } from "../scripts/extension-providers.js";
import { selectorsFileFor } from "../scripts/sync-selectors.js";

const selectorsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "selectors");
const ext = loadExtensionProviders();
const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION_DIR, "manifest.json"), "utf8"));
const REQUIRED = ["input", "send", "stop", "response", "responseImages", "downloadButton", "loading", "uploadPreview", "fileInput", "signedOut"];

test("server and extension know the same providers", () => {
  assert.deepEqual(Object.keys(ext).sort(), [...PROVIDER_IDS].sort());
  assert.ok(PROVIDER_IDS.includes(DEFAULT_PROVIDER));
  for (const p of PROVIDERS) {
    assert.equal(ext[p.id].id, p.id);
    assert.equal(ext[p.id].home, p.home, `${p.id} home URL`);
  }
});

for (const p of Object.values(ext)) {
  test(`${p.id}: registry entry is complete and valid`, () => {
    for (const key of REQUIRED) {
      assert.ok(Array.isArray(p.selectors[key]) && p.selectors[key].length, `${p.id}.selectors.${key}`);
    }
    for (const re of [p.match, p.downloadUrl, p.signedOutUrl]) assert.ok(re instanceof RegExp || re?.constructor?.name === "RegExp");
    assert.ok(p.match.test(p.home), "home URL matches the provider");
    assert.ok(["download", "src"].includes(p.fullSize));
    for (const other of Object.values(ext)) {
      if (other.id !== p.id) assert.ok(!p.match.test(other.home), `${p.id} must not claim ${other.id}'s tab`);
    }
  });

  test(`${p.id}: selectors file matches the extension defaults (run npm run sync-selectors)`, () => {
    const file = JSON.parse(fs.readFileSync(path.join(selectorsDir, `${p.id}.json`), "utf8"));
    assert.deepEqual(file, JSON.parse(JSON.stringify(selectorsFileFor(p))));
  });

  test(`${p.id}: manifest grants the site and injects the content script`, () => {
    const origin = new URL(p.home).origin + "/*";
    assert.ok(manifest.host_permissions.includes(origin), `host permission ${origin}`);
    const scripts = manifest.content_scripts.find((c) => c.js.includes("content.js"));
    assert.ok(scripts.matches.includes(origin), `content script on ${origin}`);
    assert.deepEqual(scripts.js, ["providers.js", "content.js"]);
  });
}
