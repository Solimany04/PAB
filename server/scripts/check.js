// Cross-platform syntax check for server and extension sources.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dirs = [root, path.join(root, "src"), path.join(root, "scripts"), path.join(root, "test"), path.join(root, "settings-ui"), path.join(root, "..", "extension")];
let count = 0;
for (const dir of dirs) {
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
    execFileSync(process.execPath, ["--check", path.join(dir, f)], { stdio: "inherit" });
    count++;
  }
}
for (const f of fs.readdirSync(path.join(root, "selectors"))) JSON.parse(fs.readFileSync(path.join(root, "selectors", f), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(root, "..", "extension", "manifest.json"), "utf8"));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
if (manifest.version !== pkg.version) {
  console.error(`Version mismatch: extension ${manifest.version} vs server ${pkg.version}`);
  process.exit(1);
}
console.log(`OK: ${count} files, version ${pkg.version}`);
