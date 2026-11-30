# Gemini Bridge - project context

Personal tool, and a portfolio/CV project for the owner (Abdelrhman). It lets Claude generate and edit images with the owner's **Gemini web subscription** (gemini.google.com, no API) instead of paid tools like Higgsfield. Keep it production quality: clean modules, tests, docs.

## How it works
Claude Desktop -> MCP over stdio -> `server/` (Node) -> WebSocket `127.0.0.1:8765` -> `extension/` (MV3, loaded unpacked in **Microsoft Edge**) -> a pinned gemini.google.com tab driven by `content.js`.
Full details are in `README.md` (architecture and sequence diagram) and `docs/PROTOCOL.md` (wire protocol v2, error codes).

## Layout
- `server/index.js`: entry point. Keep this path, because Claude Desktop's config points to it.
- `server/src/`: `main.js` (lifecycle), `bridge.js` (hub/peer WebSocket, queue, heartbeats), `tools.js` (MCP tools), `images.js` (header-only size sniffing), `prompt.js`, `config.js` (resolved config + live reload), `settings.js` (settings schema, optional `~/.pab/config.json`, env > file > default), `settings-site.js` (optional local settings page API), `logger.js` (stderr only; stdout is the MCP channel).
- `server/settings-ui/`: static settings page (no build step), launched with `npm run settings`. New settings go in the schema in `settings.js`; the page renders from it. Providers add a `providers.<id>` section (`registerProvider`).
- `server/selectors.json`: Gemini DOM selectors, re-read on every request (hot reload). Update this first when Gemini's UI changes.
- `server/test/`: node:test suites (unit, bridge integration, MCP end-to-end with a fake extension). `npm test` should show 37 passing.
- `Setup.cmd` / `Uninstall.cmd` / `setup.sh` -> `installer/windows/setup.ps1` (gets Node.js) -> `installer/setup.mjs` (does the install). Names it depends on (Claude config key `pab`, install folder) live in `installer/product.mjs`. Tests: `cd installer && node --test`. Env overrides for tests: `PAB_INSTALL_DIR`, `PAB_CLAUDE_CONFIG`, `PAB_SKIP_CLAUDE_CODE`, `PAB_FORCE_PORTABLE_NODE`.
- `extension/`: `background.js` (service worker, WebSocket client, tab management, `chrome.downloads` interception), `content.js` (DOM automation and diagnostics), `page-hook.js` (MAIN world; delays `URL.revokeObjectURL`), popup files, icons.

## Commands (run in `server/`)
- `npm install`, `npm test`, `npm run check` (syntax check and server/extension version match), `npm run settings` (optional settings page).
- The extension and server versions must match (currently 1.1.0). Bump both and add a `CHANGELOG.md` entry.

## Decisions and lessons learned
- Claude Desktop starts the MCP server **more than once**. v1.0 broke because the extension connected to one copy while Claude talked to another. Fix: the first copy to bind the port is the **hub**, and later copies are **peers** that relay through it, with automatic failover. The server also exits when stdin closes, so no orphaned process keeps the port.
- MCP tools: `generate_image`, `gemini_bridge_status`, `diagnose_gemini_page`. In Claude Desktop they appear as `gemini-images`.
- Full-size images: click Gemini's own "Download full size" button, intercept that download (filtered to Gemini/Google URLs), and fetch its bytes. Fallbacks: the googleusercontent URL with `=s0`, then the displayed `<img>`. Each result reports its method (`download` / `url-upgrade` / `displayed`) and its pixel size.
- v1.0 test output was 1024x1024 webp, the displayed size.
- Security: listens on 127.0.0.1 only. Accepts browser connections only from `chrome-extension://` origins (optionally pinned with `GEMINI_EXTENSION_ID`). Peers are identified by the `x-gemini-bridge-peer` header with no Origin, which browsers can't send.
- Claude Desktop config (Windows): `mcpServers` must be **top level** in `claude_desktop_config.json`, not inside `"preferences"`.
- Owner's preferences: no emojis, short replies.

## Status (2026-11-30)
- v1.0 was verified live: it generated a real image through Gemini in Edge.
- v1.1.0 (refactor, full-size capture, hub/peer, tests, docs) is written to disk but **not yet verified live**.
- Next steps:
  1. Reload the extension in `edge://extensions` (it now needs the `downloads` permission) and fully restart Claude Desktop.
  2. Run `gemini_bridge_status`, then `generate_image`, and check the reported method and size. If it says `via displayed`, run `diagnose_gemini_page` and fix `downloadButton` / `imageContainer` in `selectors.json`.
  3. Put the owner's full name in `LICENSE`.
- Repository: https://github.com/Solimany04/PAB (private, default branch `main`). CI, contributing, security and issue/PR templates are in place.
- Ideas not done yet: choosing a Gemini model or quality (e.g. Pro/"Thinking" for higher resolution), batch generation, a TypeScript migration.
