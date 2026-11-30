import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_IDS, DEFAULT_PROVIDER } from "./providers.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8"));

/** Version of the JSON message protocol shared with the extension. Bump on breaking changes. */
export const PROTOCOL_VERSION = 3;
export const SERVER_VERSION = pkg.version;

export const FULL_SIZE_MODES = ["download", "url", "off"];

/** @param {string} p */
export const expandHome = (p) => p.replace(/^~(?=$|[\\/])/, os.homedir());

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Reads PAB_<name>, falling back to the v1 GEMINI_* name so existing client configs keep working. */
const envOf = (env, name, legacy) => env[`PAB_${name}`] ?? (legacy ? env[legacy] : undefined);

/**
 * Reads configuration from environment variables (set in the MCP client config's "env" block).
 * @param {NodeJS.ProcessEnv} env
 */
export function loadConfig(env = process.env) {
  const fullSizeEnv = envOf(env, "FULL_SIZE", "GEMINI_FULL_SIZE");
  const fullSize = FULL_SIZE_MODES.includes(fullSizeEnv) ? fullSizeEnv : "download";
  const selectorsDir = path.resolve(expandHome(envOf(env, "SELECTORS_DIR") || path.join(here, "..", "selectors")));
  const defaultProviderEnv = envOf(env, "DEFAULT_PROVIDER");

  const providers = {};
  for (const id of PROVIDER_IDS) {
    providers[id] = { fullSize, selectorsFile: path.join(selectorsDir, `${id}.json`) };
  }
  // v1 setting: a single Gemini selectors file
  if (env.GEMINI_SELECTORS_FILE) providers.gemini.selectorsFile = path.resolve(expandHome(env.GEMINI_SELECTORS_FILE));

  return {
    port: positive(envOf(env, "PORT", "GEMINI_BRIDGE_PORT"), 8765),
    outputDir: path.resolve(expandHome(envOf(env, "OUTPUT_DIR", "GEMINI_OUTPUT_DIR") || path.join(os.homedir(), "Pictures", "pab"))),
    timeoutMs: positive(envOf(env, "TIMEOUT_MS", "GEMINI_TIMEOUT_MS"), 300_000),
    fullSize,
    defaultProvider: PROVIDER_IDS.includes(defaultProviderEnv) ? defaultProviderEnv : DEFAULT_PROVIDER,
    selectorsDir,
    providers,
    maxInlineBytes: positive(envOf(env, "MAX_INLINE_BYTES", "GEMINI_MAX_INLINE_BYTES"), 3_500_000),
    extensionId: envOf(env, "EXTENSION_ID", "GEMINI_EXTENSION_ID") || null,
    logLevel: env.LOG_LEVEL || "info",
  };
}
