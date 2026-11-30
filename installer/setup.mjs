#!/usr/bin/env node
// One-step installer: copies the app to a per-user folder, installs server dependencies,
// registers the MCP server with Claude Desktop (and Claude Code if present), runs a self-test,
// and walks the user through loading the browser extension.
//
// Usage: node installer/setup.mjs [--uninstall] [--yes] [--in-place] [--browser edge|chrome|none] [--no-restart]
// Tests and CI can redirect every write with PAB_INSTALL_DIR and PAB_CLAUDE_CONFIG, and skip Claude Code with PAB_SKIP_CLAUDE_CODE=1.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { PRODUCT } from "./product.mjs";
import {
  backupName,
  claudeDesktopConfigPaths,
  defaultInstallDir,
  DEPS_STAMP_FILE,
  depsStamp,
  findNpmCli,
  isSkipped,
  nodeMajor,
  parseConfig,
  removeServer,
  upsertServer,
} from "./lib.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const opts = {
  uninstall: flag("uninstall"),
  yes: flag("yes") || !process.stdin.isTTY,
  inPlace: flag("in-place"),
  restart: !flag("no-restart"),
  browser: option("browser", process.platform === "win32" ? "edge" : "chrome"),
};
const isWin = process.platform === "win32";

// ---------- output ----------
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const ui = {
  step: (n, total, s) => console.log(`\n${paint("1;36", `[${n}/${total}]`)} ${paint("1", s)}`),
  ok: (s) => console.log(`  ${paint("32", "OK")}    ${s}`),
  info: (s) => console.log(`        ${s}`),
  warn: (s) => console.log(`  ${paint("33", "NOTE")}  ${s}`),
  fail: (s) => console.log(`  ${paint("31", "FAIL")}  ${s}`),
};

class SetupError extends Error {}

async function ask(question, defaultYes = true) {
  if (opts.yes) return defaultYes;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`  ${question} ${defaultYes ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
  rl.close();
  return answer ? answer.startsWith("y") : defaultYes;
}

// ---------- steps ----------
function checkNode() {
  const major = nodeMajor(process.version);
  if (major < 20) throw new SetupError(`Node.js 20 or newer is required, found ${process.version}. Install it from https://nodejs.org and run setup again.`);
  ui.ok(`Node.js ${process.version} (${process.execPath})`);
}

function copyApp(installDir) {
  if (opts.inPlace || path.resolve(installDir) === repoRoot) {
    ui.ok(`Using the files where they are: ${repoRoot}`);
    return repoRoot;
  }
  fs.mkdirSync(installDir, { recursive: true });
  for (const folder of PRODUCT.appFolders) {
    const target = path.join(installDir, folder);
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (e) {
      throw new SetupError(`Could not replace ${target} (${e.code || e.message}). Close Claude Desktop and run setup again.`);
    }
    fs.cpSync(path.join(repoRoot, folder), target, {
      recursive: true,
      filter: (src) => !isSkipped(path.relative(repoRoot, src), PRODUCT.skip),
    });
  }
  for (const file of PRODUCT.appFiles) {
    const src = path.join(repoRoot, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(installDir, file));
  }
  ui.ok(`Installed to ${installDir}`);
  return installDir;
}

function installDependencies(appDir) {
  const serverDir = path.join(appDir, "server");
  const lockFile = path.join(serverDir, "package-lock.json");
  const stampFile = path.join(serverDir, "node_modules", DEPS_STAMP_FILE);
  const expected = fs.existsSync(lockFile) ? depsStamp(fs.readFileSync(lockFile)) : null;
  // Only reuse node_modules that were installed from this exact lock file; leftovers from an
  // older version (for example a different zod major) would make the server crash at start.
  if (expected && fs.existsSync(stampFile) && fs.readFileSync(stampFile, "utf8").trim() === expected) {
    ui.ok("Dependencies already present");
    return;
  }
  fs.rmSync(path.join(serverDir, "node_modules"), { recursive: true, force: true });
  ui.info("Downloading dependencies (about 10 MB, takes a few seconds)...");
  const npmCli = findNpmCli(process.execPath);
  const npmArgs = [fs.existsSync(path.join(serverDir, "package-lock.json")) ? "ci" : "install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"];
  const result = npmCli
    ? spawnSync(process.execPath, [npmCli, ...npmArgs], { cwd: serverDir, stdio: "inherit" })
    : spawnSync("npm", npmArgs, { cwd: serverDir, stdio: "inherit", shell: isWin });
  if (result.status !== 0) throw new SetupError("npm could not install the server dependencies. Check your internet connection and run setup again.");
  if (expected) fs.writeFileSync(stampFile, expected + "\n");
  ui.ok("Dependencies installed");
}

function configureClaudeDesktop(entryFile) {
  const files = claudeDesktopConfigPaths();
  const targets = files.filter((f, i) => i === 0 || fs.existsSync(f));
  let configured = 0;
  for (const file of targets) {
    let config;
    let original = "";
    try {
      original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      config = parseConfig(original);
    } catch (e) {
      ui.fail(`${file} is not valid JSON (${e.message}). Fix or delete it, then run setup again.`);
      continue;
    }
    const { config: next, changes } = upsertServer(config, {
      key: PRODUCT.serverKey,
      legacyKeys: PRODUCT.legacyServerKeys,
      command: process.execPath,
      args: [entryFile],
    });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (original.trim()) fs.writeFileSync(backupName(file), original);
    fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
    ui.ok(`Claude Desktop config: ${changes.join(", ")}`);
    ui.info(file);
    configured++;
  }
  if (!configured) throw new SetupError("Claude Desktop was not configured.");
}

function configureClaudeCode(entryFile) {
  if (process.env.PAB_SKIP_CLAUDE_CODE) return;
  const probe = spawnSync("claude", ["--version"], { stdio: "ignore", shell: isWin });
  if (probe.status !== 0) return; // Claude Code is optional and not installed
  spawnSync("claude", ["mcp", "remove", "--scope", "user", PRODUCT.serverKey], { stdio: "ignore", shell: isWin });
  const quoted = (s) => (isWin ? `"${s}"` : s);
  const add = spawnSync(
    "claude",
    ["mcp", "add", "--scope", "user", PRODUCT.serverKey, "--", quoted(process.execPath), quoted(entryFile)],
    { stdio: "ignore", shell: isWin },
  );
  if (add.status === 0) ui.ok("Claude Code: registered for your user");
  else ui.warn(`Claude Code found but registration failed. Run: claude mcp add ${PRODUCT.serverKey} -- node "${entryFile}"`);
}

/** Starts the installed server exactly as Claude Desktop will, and lists its tools over MCP. */
function selfTest(entryFile) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entryFile], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, LOG_LEVEL: "error" } });
    let out = "";
    let err = "";
    const done = (result) => {
      clearTimeout(timer);
      child.stdin.end();
      setTimeout(() => child.kill(), 2000).unref();
      resolve(result);
    };
    const timer = setTimeout(() => done({ ok: false, error: "no answer within 20 seconds" }), 20_000);
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => done({ ok: false, error: e.message }));
    child.on("exit", (code) => done({ ok: false, error: `server exited with code ${code}. ${err.trim()}` }));
    child.stdout.on("data", (d) => {
      out += d;
      for (const line of out.split("\n")) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 2) {
          child.removeAllListeners("exit");
          done({ ok: true, tools: (msg.result?.tools || []).map((t) => t.name) });
        }
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "pab-setup", version: "1" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
  });
}

/** Folders of the unpacked extensions the browser has loaded, read from its profile preferences. */
function loadedExtensionPaths(browser) {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const roots = {
    win32: { edge: path.join(local, "Microsoft", "Edge", "User Data"), chrome: path.join(local, "Google", "Chrome", "User Data") },
    darwin: { edge: path.join(home, "Library", "Application Support", "Microsoft Edge"), chrome: path.join(home, "Library", "Application Support", "Google", "Chrome") },
    linux: { edge: path.join(home, ".config", "microsoft-edge"), chrome: path.join(home, ".config", "google-chrome") },
  };
  const root = roots[process.platform]?.[browser];
  const found = new Set();
  if (!root || !fs.existsSync(root)) return found;
  for (const profile of fs.readdirSync(root)) {
    if (profile !== "Default" && !/^Profile \d+$/.test(profile)) continue;
    for (const file of ["Secure Preferences", "Preferences"]) {
      try {
        const prefs = JSON.parse(fs.readFileSync(path.join(root, profile, file), "utf8"));
        for (const ext of Object.values(prefs.extensions?.settings || {})) {
          if (ext?.path && ext.location === 4) found.add(path.resolve(ext.path).toLowerCase()); // 4 = unpacked
        }
      } catch {
        // profile without this file, or the browser is mid-write: ignore
      }
    }
  }
  return found;
}

function openPath(p) {
  if (isWin) spawn("explorer.exe", [p], { detached: true, stdio: "ignore" }).unref();
  else if (process.platform === "darwin") spawn("open", [p], { detached: true, stdio: "ignore" }).unref();
  else spawn("xdg-open", [p], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
}

function copyToClipboard(text) {
  const cmd = isWin ? ["clip"] : process.platform === "darwin" ? ["pbcopy"] : null;
  if (!cmd) return false;
  return spawnSync(cmd[0], [], { input: text }).status === 0;
}

function openExtensionsPage(browser) {
  if (!isWin) return false;
  const exe = browser === "edge" ? "msedge" : "chrome";
  const url = browser === "edge" ? "edge://extensions/" : "chrome://extensions/";
  return spawnSync("cmd.exe", ["/d", "/c", "start", '""', exe, url], { stdio: "ignore", windowsVerbatimArguments: true }).status === 0;
}

/** Older copies of this extension loaded from another folder (for example a v1 download). */
function otherCopies(loaded, extDir) {
  const mine = path.resolve(extDir).toLowerCase();
  return [...loaded].filter((p) => {
    if (p === mine) return false;
    try {
      const name = JSON.parse(fs.readFileSync(path.join(p, "manifest.json"), "utf8")).name || "";
      return PRODUCT.extensionNamePatterns.some((re) => re.test(name));
    } catch {
      return false;
    }
  });
}

/** Waits until the browser's profile lists the extension, or the user presses Enter. */
function waitForExtension(browser, extDir, timeoutMs = 15 * 60_000) {
  const mine = path.resolve(extDir).toLowerCase();
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let settled = false;
    const finish = (loaded) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      rl.close();
      resolve(loaded);
    };
    const poll = setInterval(() => loadedExtensionPaths(browser).has(mine) && finish(true), 1500);
    const timer = setTimeout(() => finish(false), timeoutMs);
    rl.on("line", () => finish(loadedExtensionPaths(browser).has(mine)));
  });
}

/** @returns {Promise<boolean>} whether the extension is known to be loaded */
async function setUpExtension(appDir) {
  const extDir = path.join(appDir, "extension");
  const name = opts.browser === "edge" ? "Edge" : "Chrome";
  const page = opts.browser === "edge" ? "edge://extensions" : "chrome://extensions";
  if (opts.browser === "none") {
    ui.info(`Load this folder as an unpacked extension in Chrome or Edge: ${extDir}`);
    return false;
  }
  const loaded = loadedExtensionPaths(opts.browser);
  for (const old of otherCopies(loaded, extDir)) {
    ui.warn(`An older copy of the extension is loaded from ${old}. Click "Remove" on it at ${page}, or it will compete with the new one.`);
  }
  if (loaded.has(path.resolve(extDir).toLowerCase())) {
    ui.ok(`Already loaded in ${name}. If ${name} is open, click "Reload" on the extension at ${page} to pick up the update.`);
    return true;
  }
  const copied = copyToClipboard(extDir);
  const opened = openExtensionsPage(opts.browser);
  console.log("");
  console.log(paint("1;33", `  ACTION NEEDED: add the extension to ${name}. Browsers do not let installers do this step.`));
  ui.info(opened ? `${name}'s extensions page is now open.` : `Open ${page} in ${name}.`);
  ui.info(`  1. Turn on "Developer mode" (a switch on that page; in Edge it is in the left-hand menu).`);
  ui.info(`  2. Click "Load unpacked".`);
  ui.info(`  3. ${copied ? "Paste this folder path (it is already on your clipboard) into the folder box and click Select Folder" : "Select this folder"}:`);
  ui.info(`     ${extDir}`);
  if (opts.yes) return false;
  ui.info(`Waiting for ${name} to show the extension... (press Enter to skip)`);
  const ok = await waitForExtension(opts.browser, extDir);
  if (ok) ui.ok(`Extension loaded in ${name}`);
  return ok;
}

const page = () => (opts.browser === "chrome" ? "chrome://extensions" : "edge://extensions");

function claudeDesktopRunning() {
  if (isWin) {
    const r = spawnSync("tasklist", ["/FI", "IMAGENAME eq claude.exe", "/NH"], { encoding: "utf8" });
    return /claude\.exe/i.test(r.stdout || "");
  }
  if (process.platform === "darwin") return spawnSync("pgrep", ["-x", "Claude"]).status === 0;
  return false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Claude Desktop keeps its config in memory and can write it back when it quits, which would undo
 * our edit. So it is closed before the config is changed, and started again at the end.
 * @returns {Promise<boolean>} whether Claude Desktop was running and is now closed
 */
async function closeClaudeDesktop() {
  if (!claudeDesktopRunning()) return false;
  if (!opts.restart || !(await ask("Claude Desktop is open. It has to close so its settings can be updated, and it will reopen at the end. Close it now?"))) {
    ui.warn("Claude Desktop stays open, so it may undo this change when it quits. If Claude shows \"Server disconnected\", quit it from the system tray and run setup again.");
    return false;
  }
  if (isWin) spawnSync("taskkill", ["/IM", "claude.exe", "/T", "/F"], { stdio: "ignore" });
  else spawnSync("osascript", ["-e", 'quit app "Claude"']);
  for (let i = 0; i < 20 && claudeDesktopRunning(); i++) await sleep(500);
  await sleep(1000); // let it release its files
  ui.ok("Closed Claude Desktop");
  return true;
}

function startClaudeDesktop() {
  if (isWin) {
    // Get-StartApps finds both the regular and the Microsoft Store install.
    const ps = "$a = Get-StartApps | Where-Object { $_.Name -eq 'Claude' } | Select-Object -First 1; if ($a) { Start-Process ('shell:AppsFolder\\' + $a.AppID); exit 0 } else { exit 1 }";
    return spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { stdio: "ignore" }).status === 0;
  }
  if (process.platform === "darwin") return spawnSync("open", ["-a", "Claude"]).status === 0;
  return false;
}

/** True when every Claude Desktop config still registers our server (it may have been rewritten). */
function configStillHasServer() {
  return claudeDesktopConfigPaths()
    .filter((f, i) => i === 0 || fs.existsSync(f))
    .every((f) => {
      try {
        const servers = parseConfig(fs.readFileSync(f, "utf8")).mcpServers || {};
        return PRODUCT.serverKey in servers && !PRODUCT.legacyServerKeys.some((k) => k in servers);
      } catch {
        return false;
      }
    });
}

async function launchClaudeDesktop(wasOpen) {
  if (!opts.restart || process.env.PAB_CLAUDE_CONFIG) {
    ui.info("Open Claude Desktop now. It starts the bridge on its own.");
    return;
  }
  if (claudeDesktopRunning()) {
    ui.warn("Fully quit Claude Desktop (including from the system tray) and open it again.");
    return;
  }
  if (!startClaudeDesktop()) {
    ui.info(wasOpen ? "Open Claude Desktop again from the Start menu." : "Open Claude Desktop now. It starts the bridge on its own.");
    return;
  }
  await sleep(8000);
  if (configStillHasServer()) ui.ok(wasOpen ? "Claude Desktop reopened with the bridge" : "Claude Desktop started with the bridge");
  else ui.fail("Claude Desktop changed its config back. Quit it from the system tray, then run setup again.");
}

// ---------- flows ----------
async function install() {
  const installDir = defaultInstallDir({ dirName: PRODUCT.installDirName });
  console.log(paint("1", `\n${PRODUCT.displayName} setup`));
  const total = 6;

  ui.step(1, total, "Checking Node.js");
  checkNode();

  ui.step(2, total, "Installing files");
  const appDir = copyApp(installDir);
  const entryFile = path.join(appDir, "server", "index.js");

  ui.step(3, total, "Installing server dependencies");
  installDependencies(appDir);

  ui.step(4, total, "Testing the server");
  const test = await selfTest(entryFile);
  if (!test.ok) throw new SetupError(`The server did not start: ${test.error}`);
  ui.ok(`Server answers over MCP with ${test.tools.length} tools: ${test.tools.join(", ")}`);

  ui.step(5, total, "Connecting to Claude");
  const claudeWasOpen = await closeClaudeDesktop();
  configureClaudeDesktop(entryFile);
  configureClaudeCode(entryFile);

  ui.step(6, total, "Browser extension");
  const extensionReady = await setUpExtension(appDir);

  if (extensionReady) console.log(paint("1;32", "\nSetup finished."));
  else {
    console.log(paint("1;33", "\nSetup is done except for the extension."));
    ui.info(`Claude cannot make images until it is loaded: ${page()} -> Developer mode -> Load unpacked -> ${path.join(appDir, "extension")}`);
  }
  await launchClaudeDesktop(claudeWasOpen);
  ui.info(`Then ask Claude: "Generate an image of a lighthouse at sunset". The extension icon has no red "off" badge once it is connected.`);
  const pkg = JSON.parse(fs.readFileSync(path.join(appDir, "server", "package.json"), "utf8"));
  if (pkg.scripts?.settings) ui.info("Everything works with the default settings. To change one (output folder, providers...), click the PAB extension icon, then Settings.");
  ui.info(`To uninstall later, run ${isWin ? "Uninstall.cmd" : "./setup.sh --uninstall"}.`);
}

async function uninstall() {
  const installDir = defaultInstallDir({ dirName: PRODUCT.installDirName });
  console.log(paint("1", `\n${PRODUCT.displayName} uninstall`));
  const claudeWasOpen = await closeClaudeDesktop();
  for (const file of claudeDesktopConfigPaths().filter(fs.existsSync)) {
    try {
      const original = fs.readFileSync(file, "utf8");
      const { config, removed } = removeServer(parseConfig(original), { key: PRODUCT.serverKey, legacyKeys: PRODUCT.legacyServerKeys });
      if (!removed) continue;
      fs.writeFileSync(backupName(file), original);
      fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n");
      ui.ok(`Removed from Claude Desktop config: ${file}`);
    } catch (e) {
      ui.fail(`Could not update ${file}: ${e.message}`);
    }
  }
  if (!process.env.PAB_SKIP_CLAUDE_CODE && spawnSync("claude", ["mcp", "remove", "--scope", "user", PRODUCT.serverKey], { stdio: "ignore", shell: isWin }).status === 0) {
    ui.ok("Removed from Claude Code");
  }
  if (installDir !== repoRoot && fs.existsSync(installDir)) {
    // the Node runtime may be running this script from installDir/runtime, so it is left for the caller
    for (const entry of fs.readdirSync(installDir)) {
      if (entry === "runtime") continue;
      fs.rmSync(path.join(installDir, entry), { recursive: true, force: true });
    }
    ui.ok(`Deleted ${installDir}`);
  }
  if (claudeWasOpen && startClaudeDesktop()) ui.ok("Reopened Claude Desktop");
  ui.info(`Remove the "${PRODUCT.extensionName}" extension from your browser's extensions page, and restart Claude Desktop.`);
}

try {
  await (opts.uninstall ? uninstall() : install());
} catch (e) {
  if (e instanceof SetupError) {
    ui.fail(e.message);
    process.exitCode = 1;
  } else {
    throw e;
  }
}
