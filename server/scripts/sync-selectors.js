// Writes server/selectors/<provider>.json from the defaults in extension/providers.js.
// Run after changing selectors in the extension: npm run sync-selectors
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadExtensionProviders } from "./extension-providers.js";

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "selectors");

export function selectorsFileFor(provider) {
  return {
    $comment: `CSS selectors for ${provider.name} (${provider.home}), tried in order. Re-read on every request, so edits apply without restarting. Run the diagnose_page tool to see which ones match.`,
    ...provider.selectors,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const p of Object.values(loadExtensionProviders())) {
    fs.writeFileSync(path.join(outDir, `${p.id}.json`), JSON.stringify(selectorsFileFor(p), null, 2) + "\n");
    console.log(`wrote selectors/${p.id}.json`);
  }
}
