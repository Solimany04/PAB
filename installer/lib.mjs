// Pure helpers for the installer. No side effects at import time, so they can be unit tested.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Per-user install location. Nothing here needs administrator rights.
 * @param {{platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string, dirName: string}} o
 */
export function defaultInstallDir({ platform = process.platform, env = process.env, home = os.homedir(), dirName }) {
  if (env.PAB_INSTALL_DIR) return path.resolve(env.PAB_INSTALL_DIR);
  if (platform === "win32") return path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), dirName);
  if (platform === "darwin") return path.join(home, "Library", "Application Support", dirName);
  return path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), dirName.toLowerCase());
}

/**
 * Every Claude Desktop config file this user may have. The Microsoft Store (MSIX) build of
 * Claude Desktop on Windows keeps its config in a virtualised AppData folder, so both are returned.
 * The first entry is the standard location and is created if no config exists yet.
 * @param {{platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string, exists?: (p: string) => boolean, readdir?: (p: string) => string[]}} o
 */
export function claudeDesktopConfigPaths({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  exists = fs.existsSync,
  readdir = (p) => fs.readdirSync(p),
} = {}) {
  if (env.PAB_CLAUDE_CONFIG) return [path.resolve(env.PAB_CLAUDE_CONFIG)];
  const file = "claude_desktop_config.json";
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const paths = [path.join(appData, "Claude", file)];
    const packages = path.join(local, "Packages");
    if (exists(packages)) {
      for (const name of safe(() => readdir(packages), [])) {
        if (!/^(AnthropicPBC\.)?Claude_/i.test(name)) continue;
        const dir = path.join(packages, name, "LocalCache", "Roaming", "Claude");
        if (exists(dir)) paths.push(path.join(dir, file));
      }
    }
    return paths;
  }
  if (platform === "darwin") return [path.join(home, "Library", "Application Support", "Claude", file)];
  return [path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "Claude", file)];
}

/** Parses a config file's text. Empty or missing text is an empty config. Throws on invalid JSON. */
export function parseConfig(text) {
  const clean = (text || "").replace(/^﻿/, "").trim();
  if (!clean) return {};
  const value = JSON.parse(clean);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("config is not a JSON object");
  return value;
}

/**
 * Returns a copy of `config` with our server registered under top-level `mcpServers`.
 * Keeps every other key, keeps any `env` the user already set on our entry, removes legacy keys
 * and misplaced copies under `preferences.mcpServers` (Claude Desktop ignores those).
 * @param {object} config
 * @param {{key: string, legacyKeys?: string[], command: string, args: string[]}} entry
 * @returns {{config: object, changes: string[]}}
 */
export function upsertServer(config, { key, legacyKeys = [], command, args }) {
  const next = structuredClone(config);
  const changes = [];
  const servers = isObject(next.mcpServers) ? next.mcpServers : (next.mcpServers = {});
  const previous = servers[key];
  // keep the user's env settings, also when migrating from a legacy key
  const env = [previous, ...legacyKeys.map((k) => servers[k])].map((s) => s?.env).find(isObject);
  servers[key] = { command, args, ...(env ? { env } : {}) };
  changes.push(previous ? `updated "${key}"` : `added "${key}"`);

  for (const old of legacyKeys) {
    if (old !== key && old in servers) {
      delete servers[old];
      changes.push(`removed old entry "${old}"`);
    }
  }
  const misplaced = next.preferences?.mcpServers;
  if (isObject(misplaced)) {
    for (const k of [key, ...legacyKeys]) {
      if (k in misplaced) {
        delete misplaced[k];
        changes.push(`removed misplaced "preferences.mcpServers.${k}"`);
      }
    }
    if (Object.keys(misplaced).length === 0) delete next.preferences.mcpServers;
  }
  return { config: next, changes };
}

/**
 * Returns a copy of `config` without our server entries.
 * @returns {{config: object, removed: boolean}}
 */
export function removeServer(config, { key, legacyKeys = [] }) {
  const next = structuredClone(config);
  let removed = false;
  for (const k of [key, ...legacyKeys]) {
    if (isObject(next.mcpServers) && k in next.mcpServers) {
      delete next.mcpServers[k];
      removed = true;
    }
  }
  return { config: next, removed };
}

/** Major version of a "v22.1.0" / "22.1.0" string. */
export const nodeMajor = (version) => Number(String(version).replace(/^v/, "").split(".")[0]);

/**
 * Finds npm's JavaScript entry next to a Node binary, so npm can be run with the same Node
 * (this works for the portable Node the Windows installer downloads, which is not on PATH).
 * @param {string} nodePath
 * @param {(p: string) => boolean} exists
 */
export function findNpmCli(nodePath, exists = fs.existsSync) {
  const dir = path.dirname(nodePath);
  const candidates = [
    path.join(dir, "node_modules", "npm", "bin", "npm-cli.js"), // Windows layout
    path.join(dir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"), // Unix layout
  ];
  return candidates.find((p) => exists(p)) || null;
}

/** File inside node_modules recording which lock file it was installed from. */
export const DEPS_STAMP_FILE = ".pab-deps";

/** Fingerprint of a package-lock.json, so stale node_modules from an older version are replaced. */
export const depsStamp = (lockContent) =>
  crypto.createHash("sha256").update(String(lockContent).replace(/\r\n/g, "\n")).digest("hex");

/** Whether `rel` (relative to the repo root, any separator) should be left out of the install. */
export function isSkipped(rel, patterns) {
  const p = rel.split(/[\\/]/).join("/");
  return patterns.some((re) => re.test(p));
}

/** Backup file name next to `file`, stamped so repeated runs never overwrite an older backup. */
export function backupName(file, date = new Date()) {
  const stamp = date.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  return `${file}.backup-${stamp}`;
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
