// Settings schema, the optional config file, and layered resolution.
//
// Every setting has a built-in default, so nothing has to be configured. A developer can
// override any of them in the optional config file (edited by hand or with `npm run settings`)
// or with an environment variable. Precedence: environment > config file > default.
//
// The schema is provider-aware: server-wide settings live under "server", and each image
// provider (see providers.js) gets its own section under "providers.<id>".

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDERS as PROVIDER_LIST, PROVIDER_IDS, DEFAULT_PROVIDER } from "./providers.js";

const here = path.dirname(fileURLToPath(import.meta.url));

export const CONFIG_FILE_VERSION = 1;
export const FULL_SIZE_MODES = ["download", "url", "off"];
export const LOG_LEVELS = ["debug", "info", "warn", "error", "silent"];

/** @param {string} p */
export const expandHome = (p) => p.replace(/^~(?=$|[\\/])/, os.homedir());

/**
 * @typedef {object} Field
 * @property {string} key
 * @property {"integer"|"string"|"path"|"enum"|"boolean"} type
 * @property {string} label
 * @property {string} help
 * @property {any} default
 * @property {string[]} [env]        environment variables that override it, first match wins
 * @property {string[]} [options]    for enums
 * @property {number} [min]
 * @property {number} [max]
 * @property {boolean} [nullable]    an empty value means "unset" (the default is null)
 * @property {boolean} [restart]     takes effect only after the MCP client restarts the server
 * @property {boolean} [advanced]
 * @property {boolean} [secret]      hidden in the settings page and in logs
 */

/** @typedef {{id: string, label: string, description?: string, fields: Field[]}} Section */

/** @type {Section} */
const SERVER = {
  id: "server",
  label: "Server",
  description: "Shared by every provider.",
  fields: [
    {
      key: "defaultProvider", type: "enum", label: "Default provider", default: DEFAULT_PROVIDER, options: PROVIDER_IDS,
      env: ["PAB_DEFAULT_PROVIDER"], help: "Site used when a request doesn't name one.",
    },
    {
      key: "outputDir", type: "path", label: "Output folder", default: path.join(os.homedir(), "Pictures", "pab"),
      env: ["PAB_OUTPUT_DIR", "GEMINI_OUTPUT_DIR"], help: "Where generated images are saved. A leading ~ means your home folder.",
    },
    {
      key: "timeoutMs", type: "integer", label: "Job timeout (ms)", default: 300_000, min: 10_000, max: 3_600_000,
      env: ["PAB_TIMEOUT_MS", "GEMINI_TIMEOUT_MS"], help: "How long one generation may take before it fails.",
    },
    {
      key: "port", type: "integer", label: "Bridge port", default: 8765, min: 1024, max: 65535, restart: true,
      env: ["PAB_PORT", "GEMINI_BRIDGE_PORT"], help: "Local WebSocket port. Set the same port in the extension popup.",
    },
    {
      key: "maxInlineBytes", type: "integer", label: "Inline preview limit (bytes)", default: 3_500_000, min: 0, max: 50_000_000,
      env: ["PAB_MAX_INLINE_BYTES", "GEMINI_MAX_INLINE_BYTES"], advanced: true, help: "Largest image preview sent back to the MCP client. Files are always saved in full.",
    },
    {
      key: "extensionId", type: "string", label: "Allowed extension ID", default: null, nullable: true, restart: true,
      env: ["PAB_EXTENSION_ID", "GEMINI_EXTENSION_ID"], advanced: true, help: "Only accept connections from this extension ID. Empty accepts any chrome-extension:// origin.",
    },
    {
      key: "logLevel", type: "enum", label: "Log level", default: "info", options: LOG_LEVELS, restart: true,
      env: ["LOG_LEVEL"], advanced: true, help: "Server log verbosity (written to stderr).",
    },
  ],
};

/** @type {Section} Optional link to a PAB Dashboard (docs/DASHBOARD.md). Off unless enabled with a URL and device token. */
const CLOUD = {
  id: "cloud",
  label: "Dashboard link",
  description: "Optional. Connects this PC to your PAB Dashboard so you can send prompts from the web and keep a history. Images are still made here, in your own browser.",
  fields: [
    {
      key: "enabled", type: "boolean", label: "Connect to the dashboard", default: false,
      env: ["PAB_CLOUD_ENABLED"], help: "Off: PAB works only locally, exactly as before.",
    },
    {
      key: "url", type: "string", label: "Dashboard URL", default: null, nullable: true,
      env: ["PAB_CLOUD_URL"], help: "For example https://pab.example.com",
    },
    {
      key: "deviceToken", type: "string", label: "Device token", default: null, nullable: true, secret: true,
      env: ["PAB_CLOUD_TOKEN"], help: "Shown once when you add this PC as a device in the dashboard (starts with pabd_).",
    },
    {
      key: "uploadLocalJobs", type: "boolean", label: "Add local jobs to the dashboard history", default: true,
      env: ["PAB_CLOUD_UPLOAD_LOCAL"], help: "Also upload images you make from Claude on this PC.",
    },
  ],
};

const FULL_SIZE_HELP = {
  download: "download: the site's best full-size method (its own download button, or the original file it displays).",
  url: "url: original-size image URL only.",
  off: "off: the displayed image.",
};

/** One settings section per provider, generated from providers.js. */
const providerSection = ({ id, name, home }) => {
  const ENV = id.toUpperCase();
  const legacy = id === "gemini";
  return {
    id,
    label: name,
    description: `${new URL(home).host} through the browser extension.`,
    fields: [
      {
        key: "fullSize", type: "enum", label: "Full-size capture", default: "download", options: FULL_SIZE_MODES,
        env: [`PAB_${ENV}_FULL_SIZE`, "PAB_FULL_SIZE", ...(legacy ? ["GEMINI_FULL_SIZE"] : [])],
        help: Object.values(FULL_SIZE_HELP).join(" "),
      },
      {
        key: "selectorsFile", type: "path", label: "Selectors file", default: path.join(here, "..", "selectors", `${id}.json`),
        env: [`PAB_${ENV}_SELECTORS_FILE`, ...(legacy ? ["GEMINI_SELECTORS_FILE"] : [])], advanced: true,
        help: `CSS selectors for ${name}'s page. Re-read on every request.`,
      },
    ],
  };
};

/** @type {Section[]} */
const PROVIDERS = PROVIDER_LIST.map(providerSection);

/** Registers settings for another provider. Adapters call this at import time. */
export function registerProvider(section) {
  if (!/^[a-z][a-z0-9-]*$/.test(section.id)) throw new Error(`invalid provider id: ${section.id}`);
  const i = PROVIDERS.findIndex((p) => p.id === section.id);
  if (i >= 0) PROVIDERS[i] = section;
  else PROVIDERS.push(section);
}

/** The full schema, as the settings page renders it. */
export function schema() {
  return { version: CONFIG_FILE_VERSION, server: SERVER, cloud: CLOUD, providers: [...PROVIDERS] };
}

/** Path of the optional config file. */
export function configPath(env = process.env) {
  return path.resolve(expandHome(env.PAB_CONFIG || path.join(os.homedir(), ".pab", "config.json")));
}

/**
 * Coerces and validates one value. Returns {value} or {error}.
 * Strings from environment variables are coerced the same way as JSON values.
 * @param {Field} field
 */
export function coerce(field, raw) {
  if (raw === undefined) return { value: undefined };
  if (raw === null || raw === "") {
    return field.nullable ? { value: null } : { error: `${field.label} can't be empty` };
  }
  switch (field.type) {
    case "integer": {
      const n = typeof raw === "string" ? Number(raw.trim()) : raw;
      if (typeof n !== "number" || !Number.isInteger(n)) return { error: `${field.label} must be a whole number` };
      if (field.min != null && n < field.min) return { error: `${field.label} must be at least ${field.min}` };
      if (field.max != null && n > field.max) return { error: `${field.label} must be at most ${field.max}` };
      return { value: n };
    }
    case "boolean":
      if (typeof raw === "boolean") return { value: raw };
      if (raw === "true" || raw === "1") return { value: true };
      if (raw === "false" || raw === "0") return { value: false };
      return { error: `${field.label} must be true or false` };
    case "enum":
      return field.options.includes(raw) ? { value: raw } : { error: `${field.label} must be one of: ${field.options.join(", ")}` };
    case "path":
    case "string":
      if (typeof raw !== "string") return { error: `${field.label} must be text` };
      if (raw.length > 4096) return { error: `${field.label} is too long` };
      return { value: raw.trim() };
    default:
      return { error: `unknown type ${field.type}` };
  }
}

/** Reads the config file. A missing file is normal and returns {}. */
export function readConfigFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { data: {}, exists: false };
    return { data: {}, exists: true, error: `can't read ${file}: ${e.message}` };
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("top level must be an object");
    return { data, exists: true };
  } catch (e) {
    return { data: {}, exists: true, error: `ignoring ${file}: invalid JSON (${e.message})` };
  }
}

const sections = () => [{ path: ["server"], section: SERVER }, { path: ["cloud"], section: CLOUD }, ...PROVIDERS.map((p) => ({ path: ["providers", p.id], section: p }))];
const dig = (obj, keys) => keys.reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);

/**
 * Resolves every setting from defaults, the config file and the environment.
 * Invalid values are reported in `warnings` and fall back to the next layer.
 * @returns {{values: {server: object, cloud: object, providers: Record<string, object>}, sources: Record<string, string>, warnings: string[]}}
 */
export function resolveSettings({ env = process.env, fileData = {} } = {}) {
  const values = { server: {}, cloud: {}, providers: {} };
  const sources = {};
  const warnings = [];
  for (const { path: p, section } of sections()) {
    const target = p[0] === "providers" ? (values.providers[p[1]] = {}) : values[p[0]];
    const fromFile = dig(fileData, p) || {};
    for (const field of section.fields) {
      const id = `${p.join(".")}.${field.key}`;
      let value = field.default;
      let source = "default";
      const f = coerce(field, fromFile[field.key]);
      if (f.error) warnings.push(`config file: ${f.error}; using the default`);
      else if (f.value !== undefined) { value = f.value; source = "file"; }
      const envName = (field.env || []).find((n) => env[n] !== undefined && env[n] !== "");
      if (envName) {
        const e = coerce(field, env[envName]);
        if (e.error) warnings.push(`${envName}: ${e.error}; ignored`);
        else { value = e.value; source = `env:${envName}`; }
      }
      if (field.type === "path" && typeof value === "string") value = path.resolve(expandHome(value));
      target[field.key] = value;
      sources[id] = source;
    }
  }
  return { values, sources, warnings };
}

/**
 * Validates a settings update from the settings page and merges it into the existing file
 * contents. Unknown keys (for example sections of providers this version doesn't know) are kept.
 * A value equal to its default is removed, so the file only ever holds real overrides.
 * @param {object} existing  current file contents
 * @param {{server?: object, cloud?: object, providers?: Record<string, object>}} update  values keyed like the schema; null resets to default
 */
export function applyUpdate(existing, update) {
  const next = structuredClone(existing && typeof existing === "object" ? existing : {});
  const errors = {};
  for (const { path: p, section } of sections()) {
    const changes = dig(update, p);
    if (!changes || typeof changes !== "object") continue;
    let target = next;
    for (const k of p) target = target[k] && typeof target[k] === "object" ? target[k] : (target[k] = {});
    for (const field of section.fields) {
      if (!(field.key in changes)) continue;
      const raw = changes[field.key];
      const id = `${p.join(".")}.${field.key}`;
      if (raw === null || (raw === "" && !field.nullable)) { delete target[field.key]; continue; }
      const r = coerce(field, raw);
      if (r.error) { errors[id] = r.error; continue; }
      if (r.value === field.default) delete target[field.key];
      else target[field.key] = r.value;
    }
  }
  // drop empty sections so a reset-to-defaults file stays tidy
  for (const id of Object.keys(next.providers || {})) if (isEmpty(next.providers[id])) delete next.providers[id];
  if (isEmpty(next.providers)) delete next.providers;
  if (isEmpty(next.server)) delete next.server;
  if (isEmpty(next.cloud)) delete next.cloud;
  next.version = CONFIG_FILE_VERSION;
  return { data: next, errors };
}

const isEmpty = (o) => o && typeof o === "object" && Object.keys(o).length === 0;

/** Writes the config file atomically (temp file + rename), creating its folder. */
export function writeConfigFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}
