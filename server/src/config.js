import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8"));

/** Version of the JSON message protocol shared with the extension. Bump on breaking changes. */
export const PROTOCOL_VERSION = 2;
export const SERVER_VERSION = pkg.version;

export const FULL_SIZE_MODES = ["download", "url", "off"];

/** @param {string} p */
export const expandHome = (p) => p.replace(/^~(?=$|[\\/])/, os.homedir());

const positive = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/**
 * Reads configuration from environment variables (set in the MCP client config's "env" block).
 * @param {NodeJS.ProcessEnv} env
 */
export function loadConfig(env = process.env) {
  return {
    port: positive(env.GEMINI_BRIDGE_PORT, 8765),
    outputDir: path.resolve(expandHome(env.GEMINI_OUTPUT_DIR || path.join(os.homedir(), "Pictures", "gemini-mcp"))),
    timeoutMs: positive(env.GEMINI_TIMEOUT_MS, 300_000),
    fullSize: FULL_SIZE_MODES.includes(env.GEMINI_FULL_SIZE) ? env.GEMINI_FULL_SIZE : "download",
    selectorsFile: path.resolve(expandHome(env.GEMINI_SELECTORS_FILE || path.join(here, "..", "selectors.json"))),
    maxInlineBytes: positive(env.GEMINI_MAX_INLINE_BYTES, 3_500_000),
    extensionId: env.GEMINI_EXTENSION_ID || null,
    logLevel: env.LOG_LEVEL || "info",
  };
}
