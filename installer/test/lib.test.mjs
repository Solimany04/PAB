import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  backupName,
  claudeDesktopConfigPaths,
  defaultInstallDir,
  findNpmCli,
  isSkipped,
  nodeMajor,
  parseConfig,
  removeServer,
  upsertServer,
} from "../lib.mjs";
import { PRODUCT } from "../product.mjs";

const entry = { key: "pab", legacyKeys: ["gemini-images"], command: "/usr/bin/node", args: ["/opt/pab/server/index.js"] };

test("upsertServer adds a top-level entry and keeps unrelated settings", () => {
  const before = { preferences: { theme: "dark" }, mcpServers: { other: { command: "x" } } };
  const { config, changes } = upsertServer(before, entry);
  assert.deepEqual(config.mcpServers.pab, { command: "/usr/bin/node", args: ["/opt/pab/server/index.js"] });
  assert.deepEqual(config.mcpServers.other, { command: "x" });
  assert.equal(config.preferences.theme, "dark");
  assert.deepEqual(changes, ['added "pab"']);
  assert.equal(before.mcpServers.pab, undefined, "input is not mutated");
});

test("upsertServer keeps the user's env, removes legacy and misplaced entries", () => {
  const before = {
    mcpServers: { pab: { command: "old", args: [], env: { PAB_PORT: "9000" } }, "gemini-images": { command: "node" } },
    preferences: { mcpServers: { pab: {} } },
  };
  const { config, changes } = upsertServer(before, entry);
  assert.deepEqual(config.mcpServers.pab.env, { PAB_PORT: "9000" });
  assert.equal(config.mcpServers.pab.command, "/usr/bin/node");
  assert.equal("gemini-images" in config.mcpServers, false);
  assert.equal("mcpServers" in config.preferences, false);
  assert.equal(changes.length, 3);
});

test("upsertServer carries env over from a legacy entry", () => {
  const { config } = upsertServer({ mcpServers: { "gemini-images": { command: "node", env: { GEMINI_OUTPUT_DIR: "D:\\img" } } } }, entry);
  assert.deepEqual(config.mcpServers.pab.env, { GEMINI_OUTPUT_DIR: "D:\\img" });
});

test("upsertServer creates mcpServers when missing or not an object", () => {
  assert.ok(upsertServer({}, entry).config.mcpServers.pab);
  assert.ok(upsertServer({ mcpServers: [] }, entry).config.mcpServers.pab);
});

test("removeServer removes current and legacy keys only", () => {
  const { config, removed } = removeServer({ mcpServers: { pab: {}, "gemini-images": {}, keep: {} } }, entry);
  assert.equal(removed, true);
  assert.deepEqual(Object.keys(config.mcpServers), ["keep"]);
  assert.equal(removeServer({}, entry).removed, false);
});

test("parseConfig accepts BOM and empty files, rejects non-objects", () => {
  assert.deepEqual(parseConfig("\uFEFF{\"a\":1}"), { a: 1 });
  assert.deepEqual(parseConfig(""), {});
  assert.deepEqual(parseConfig("  \n"), {});
  assert.throws(() => parseConfig("[]"));
  assert.throws(() => parseConfig("{oops"));
});

test("claudeDesktopConfigPaths covers standard and Microsoft Store installs on Windows", () => {
  const env = { APPDATA: "C:\\U\\AppData\\Roaming", LOCALAPPDATA: "C:\\U\\AppData\\Local" };
  const paths = claudeDesktopConfigPaths({
    platform: "win32",
    env,
    exists: () => true,
    readdir: () => ["Claude_pzs8sxrjxfjjc", "Microsoft.Edge_8wekyb3d8bbwe"],
  });
  assert.equal(paths.length, 2);
  assert.match(paths[0], /Roaming[\\/]Claude[\\/]claude_desktop_config\.json$/);
  assert.match(paths[1], /Packages[\\/]Claude_pzs8sxrjxfjjc[\\/]LocalCache[\\/]Roaming[\\/]Claude/);
});

test("claudeDesktopConfigPaths on macOS, Linux, and with an override", () => {
  assert.equal(
    claudeDesktopConfigPaths({ platform: "darwin", env: {}, home: "/Users/a" })[0],
    path.join("/Users/a", "Library", "Application Support", "Claude", "claude_desktop_config.json"),
  );
  assert.equal(
    claudeDesktopConfigPaths({ platform: "linux", env: {}, home: "/home/a" })[0],
    path.join("/home/a", ".config", "Claude", "claude_desktop_config.json"),
  );
  assert.deepEqual(claudeDesktopConfigPaths({ env: { PAB_CLAUDE_CONFIG: "/tmp/c.json" } }), [path.resolve("/tmp/c.json")]);
});

test("defaultInstallDir is per user and needs no admin rights", () => {
  assert.equal(defaultInstallDir({ platform: "win32", env: { LOCALAPPDATA: "L" }, dirName: "PAB" }), path.join("L", "PAB"));
  assert.equal(defaultInstallDir({ platform: "darwin", env: {}, home: "/h", dirName: "PAB" }), path.join("/h", "Library", "Application Support", "PAB"));
  assert.equal(defaultInstallDir({ platform: "linux", env: {}, home: "/h", dirName: "PAB" }), path.join("/h", ".local", "share", "pab"));
  assert.equal(defaultInstallDir({ env: { PAB_INSTALL_DIR: "/x" }, dirName: "PAB" }), path.resolve("/x"));
});

test("findNpmCli finds npm beside node on Windows and Unix layouts", () => {
  const win = path.join("C:", "node", "node_modules", "npm", "bin", "npm-cli.js");
  assert.equal(findNpmCli(path.join("C:", "node", "node.exe"), (p) => p === win), win);
  const unix = path.join("/usr", "local", "bin", "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  assert.equal(findNpmCli("/usr/local/bin/node", (p) => p === unix), unix);
  assert.equal(findNpmCli("/x/node", () => false), null);
});

test("isSkipped leaves tests and OS clutter out of the install", () => {
  assert.equal(isSkipped("server/test/bridge.test.js", PRODUCT.skip), true);
  assert.equal(isSkipped("server\\test", PRODUCT.skip), true);
  assert.equal(isSkipped("extension/.DS_Store", PRODUCT.skip), true);
  assert.equal(isSkipped("server/src/main.js", PRODUCT.skip), false);
  assert.equal(isSkipped("server/node_modules/zod/test/x.js", PRODUCT.skip), false);
});

test("helpers: nodeMajor and backupName", () => {
  assert.equal(nodeMajor("v22.3.1"), 22);
  assert.equal(nodeMajor("20.0.0"), 20);
  assert.equal(backupName("c.json", new Date("2026-11-30T11:05:09.123Z")), "c.json.backup-20261130-110509");
});

test("depsStamp ignores line endings and changes with the lock file", async () => {
  const { depsStamp } = await import("../lib.mjs");
  assert.equal(depsStamp('{"a":1}\n'), depsStamp('{"a":1}\r\n'));
  assert.notEqual(depsStamp('{"a":1}'), depsStamp('{"a":2}'));
});
