// Runs the real installer against temporary folders: install, re-run (update), uninstall.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { PRODUCT } from "../product.mjs";

const run = promisify(execFile);
const setup = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "setup.mjs");

const freePort = () =>
  new Promise((resolve) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

test("setup installs, registers with Claude Desktop, updates in place, and uninstalls", { timeout: 240_000 }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pab-setup-"));
  const installDir = path.join(tmp, "install");
  const configFile = path.join(tmp, "Claude", "claude_desktop_config.json");
  await fs.mkdir(path.dirname(configFile), { recursive: true });
  await fs.writeFile(configFile, JSON.stringify({ preferences: { keep: true }, mcpServers: { other: { command: "x" } } }));
  const port = String(await freePort());
  const env = {
    ...process.env,
    PAB_INSTALL_DIR: installDir,
    PAB_CLAUDE_CONFIG: configFile,
    PAB_SKIP_CLAUDE_CODE: "1",
    GEMINI_BRIDGE_PORT: port,
    PAB_PORT: port,
    NO_COLOR: "1",
  };
  const args = [setup, "--yes", "--browser", "none", "--no-restart"];

  const first = await run(process.execPath, args, { env });
  assert.match(first.stdout, /Server answers over MCP with \d+ tools/);
  const entry = path.join(installDir, "server", "index.js");
  await fs.access(entry);
  await fs.access(path.join(installDir, "extension", "manifest.json"));
  await assert.rejects(fs.access(path.join(installDir, "server", "test")), "tests are not installed");

  const config = JSON.parse(await fs.readFile(configFile, "utf8"));
  assert.deepEqual(config.mcpServers[PRODUCT.serverKey], { command: process.execPath, args: [entry] });
  assert.deepEqual(config.mcpServers.other, { command: "x" });
  assert.equal(config.preferences.keep, true);
  assert.ok((await fs.readdir(path.dirname(configFile))).some((f) => f.includes(".backup-")), "a backup is written");

  const second = await run(process.execPath, args, { env });
  assert.match(second.stdout, new RegExp(`updated "${PRODUCT.serverKey}"`));

  await run(process.execPath, [setup, "--uninstall", "--yes"], { env });
  const after = JSON.parse(await fs.readFile(configFile, "utf8"));
  assert.equal(PRODUCT.serverKey in after.mcpServers, false);
  assert.deepEqual(after.mcpServers.other, { command: "x" });
  await assert.rejects(fs.access(path.join(installDir, "server")));

  await fs.rm(tmp, { recursive: true, force: true });
});
