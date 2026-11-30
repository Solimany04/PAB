// Loads extension/providers.js (a browser script) in a sandbox so Node tooling can read it.
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

export const EXTENSION_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "extension");

/** @returns {Record<string, {id: string, name: string, home: string, selectors: Record<string, string[]>}>} */
export function loadExtensionProviders() {
  const sandbox = {};
  sandbox.self = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(EXTENSION_DIR, "providers.js"), "utf8"), sandbox);
  return sandbox.PAB_PROVIDERS;
}
