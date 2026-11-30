#!/usr/bin/env node
// Opens the optional settings page: `npm run settings` (add `-- --no-open` to only print the link).
import { spawn } from "node:child_process";
import { configPath } from "../src/settings.js";
import { createSettingsSite } from "../src/settings-site.js";
import { createLogger } from "../src/logger.js";

const args = new Set(process.argv.slice(2));
const IDLE_MS = 30 * 60_000;
const log = createLogger(process.env.LOG_LEVEL || "info", "pab-settings");
const port = Number(process.env.PAB_SETTINGS_PORT) || 0;

const site = createSettingsSite({ file: configPath(), port, log });
const url = await site.listen();

console.log(`\nPAB settings: ${url}\nConfig file:  ${configPath()}\n\nThe link holds a key that is new on every launch; keep it private. Press Ctrl+C to stop.\n`);

function openBrowser(target) {
  const [cmd, cmdArgs] =
    process.platform === "win32" ? ["cmd", ["/c", "start", '""', target.replace(/&/g, "^&")]]
    : process.platform === "darwin" ? ["open", [target]]
    : ["xdg-open", [target]];
  try {
    spawn(cmd, cmdArgs, { stdio: "ignore", detached: true, windowsHide: true }).on("error", () => {}).unref();
  } catch {}
}
if (!args.has("--no-open")) openBrowser(url);

// stop on its own after a period without requests
let idle = setTimeout(stop, IDLE_MS);
site.server.on("request", () => { clearTimeout(idle); idle = setTimeout(stop, IDLE_MS); });

async function stop() {
  await site.close();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
