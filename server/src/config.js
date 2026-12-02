import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configPath, readConfigFile, resolveSettings } from "./settings.js";

export { expandHome, FULL_SIZE_MODES } from "./settings.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8"));

/** Version of the JSON message protocol shared with the extension. Bump on breaking changes. */
export const PROTOCOL_VERSION = 3;
export const SERVER_VERSION = pkg.version;

/**
 * Resolves the configuration: environment variables (the MCP client config's "env" block)
 * win over the optional config file, which wins over the built-in defaults.
 * @param {NodeJS.ProcessEnv} env
 * @param {{file?: string}} [opts]  config file path (default: $PAB_CONFIG or ~/.pab/config.json)
 */
export function loadConfig(env = process.env, { file = configPath(env) } = {}) {
  const read = readConfigFile(file);
  const { values, sources, warnings } = resolveSettings({ env, fileData: read.data });
  if (read.error) warnings.unshift(read.error);
  const s = values.server;
  const preferred = values.providers[s.defaultProvider];
  return {
    port: s.port,
    outputDir: s.outputDir,
    timeoutMs: s.timeoutMs,
    maxInlineBytes: s.maxInlineBytes,
    extensionId: s.extensionId,
    logLevel: s.logLevel,
    defaultProvider: s.defaultProvider,
    /** Full-size mode of the default provider (each provider has its own in `providers`). */
    fullSize: preferred.fullSize,
    providers: values.providers,
    cloud: values.cloud,
    configFile: file,
    configFileExists: read.exists,
    sources,
    warnings,
  };
}

/**
 * Keeps the config current while the server runs: re-reads the config file when it changes,
 * so settings that don't need a restart (output folder, timeout, full-size mode...) apply to
 * the next request. Settings marked `restart` keep their startup value.
 * @param {NodeJS.ProcessEnv} env
 * @param {{file?: string, log?: {info: Function, warn: Function}}} [opts]
 */
export function createConfigStore(env = process.env, { file = configPath(env), log } = {}) {
  const RESTART_KEYS = ["port", "extensionId", "logLevel"];
  const stamp = () => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
  let current = loadConfig(env, { file });
  const initial = current;
  let mtime = stamp();
  current.warnings.forEach((w) => log?.warn(w));
  return {
    file,
    get() {
      const m = stamp();
      if (m !== mtime) {
        mtime = m;
        const next = loadConfig(env, { file });
        for (const k of RESTART_KEYS) next[k] = initial[k];
        next.warnings.forEach((w) => log?.warn(w));
        log?.info(`reloaded settings from ${file}`);
        current = next;
      }
      return current;
    },
  };
}
