# PAB (Personal Account GenAI Bridge) - project context

Personal tool, and a portfolio/CV project for the owner (Abdurrahman Sherif Mahmoud). It lets Claude generate and edit images with the owner's **personal web accounts** of image generators that have no API or MCP (Gemini, ChatGPT, Microsoft Copilot, Grok) instead of paid tools like Higgsfield. Keep it production quality: clean modules, tests, docs.

## How it works
Claude Desktop -> MCP over stdio -> `server/` (Node) -> WebSocket `127.0.0.1:8765` -> `extension/` (MV3, loaded unpacked in **Microsoft Edge**) -> one pinned tab per provider site, driven by the shared `content.js` using the registry in `extension/providers.js`.
Full details are in `README.md` (architecture and sequence diagram) and `docs/PROTOCOL.md` (wire protocol v3, error codes).

## Layout
- `server/index.js`: entry point. Keep this path, because Claude Desktop's config points to it.
- `server/src/`: `main.js` (lifecycle), `bridge.js` (hub/peer WebSocket, queue, heartbeats), `tools.js` (MCP tools), `images.js` (header-only size sniffing, reference decoding and search), `references.js` (resolves clipboard/recent/path/URL/base64 reference images), `prompt.js`, `providers.js` (provider ids exposed to MCP), `config.js` (resolved config + live reload), `settings.js` (settings schema with one section per provider, optional `~/.pab/config.json`, env > file > default; PAB_* env vars with GEMINI_* fallbacks), `settings-site.js` (optional local settings page API), `logger.js` (stderr only; stdout is the MCP channel).
- `server/settings-ui/`: static settings page (no build step). The hub serves it on the bridge port (HTTP and WebSocket share one server in `bridge.js`); the extension gets the tokenized link in a `welcome` frame and opens it from the popup's Settings button or its options page (`extension/options.*`). Users never need a terminal; `npm run settings` is a standalone fallback for developers. New settings go in the schema in `settings.js`; the page renders from it. Provider sections are generated from `server/src/providers.js`.
- `server/selectors/<provider>.json`: DOM selectors per provider, re-read on every request (hot reload). Update these first when a site's UI changes. They mirror the defaults in `extension/providers.js`; `npm run sync-selectors` regenerates them and a test fails if they drift.
- `server/test/`: node:test suites (unit, bridge integration, MCP end-to-end with a fake extension). `npm test` should show 83 passing, including `content.browser.test.js` (content script in Playwright Chromium against simulated provider pages; skipped if Chromium is missing) and `providers.test.js` (server list, selector files, extension registry and manifest in sync).
- `Setup.cmd` / `Uninstall.cmd` / `setup.sh` -> `installer/windows/setup.ps1` (gets Node.js) -> `installer/setup.mjs` (does the install). Names it depends on (Claude config key `pab`, install folder) live in `installer/product.mjs`. Tests: `cd installer && node --test`. Env overrides for tests: `PAB_INSTALL_DIR`, `PAB_CLAUDE_CONFIG`, `PAB_SKIP_CLAUDE_CODE`, `PAB_FORCE_PORTABLE_NODE`.
- `extension/`: `providers.js` (provider registry: URLs, sign-in detection, capture strategy, default selectors; loaded by the worker and the content script), `background.js` (service worker, WebSocket client, one tab per provider, `chrome.downloads` interception, URL upgrade rules), `content.js` (generic DOM automation and diagnostics for every provider), `page-hook.js` (MAIN world; delays `URL.revokeObjectURL`), popup files, icons.

## Commands (run in `server/`)
- `npm install`, `npm test`, `npm run check` (syntax check and server/extension version match), `npm run settings` (optional settings page), `npm run sync-selectors`.
- The extension and server versions must match (currently 2.2.0). Bump both and add a `CHANGELOG.md` entry.

## Decisions and lessons learned
- Claude Desktop starts the MCP server **more than once**. v1.0 broke because the extension connected to one copy while Claude talked to another. Fix: the first copy to bind the port is the **hub**, and later copies are **peers** that relay through it, with automatic failover. The server also exits when stdin closes, so no orphaned process keeps the port.
- MCP tools (v2): `generate_image` (optional `provider`), `bridge_status`, `diagnose_page` (`provider`). Claude Desktop config key and server name: `pab` (v1 was `gemini-images` with `gemini_bridge_status` / `diagnose_gemini_page`).
- Provider design: a provider is data, not code. `extension/providers.js` holds URLs, `match`, `signedOutUrl`, `downloadUrl`, `fullSize` strategy and selectors; `content.js` is generic. Adding a site = registry entry + manifest matches/host_permissions + `server/src/providers.js` + `npm run sync-selectors` + a simulated page in `content.browser.test.js`.
- Capture strategies: `download` (Gemini, Copilot: click the site's download button, intercept via `chrome.downloads`), `src` (ChatGPT, Grok: the displayed `<img>` is already the original file; read it from the page with cookies, method `original`). URL upgrade rules in `background.js`: `googleusercontent` (`=s0`), `bing` (strip resize params).
- ChatGPT renders images beside the text message inside the conversation turn, so providers can set a `turn` selector that widens the image search scope.
- Attaching reference images: paste first, then the site's file input (opening its upload menu if needed), then a drop on the composer.
- Download capture (2.0.1): `page-hook.js` (MAIN world) is armed by the content script and cancels the site's `<a download>` click (`a.click()`, `dispatchEvent`, or a document click), handing the URL over by `window.postMessage`, so no browser download or Save As dialog happens. Fallback in `background.js`: cancel inside `chrome.downloads.onDeterminingFilename` (before the filename/Save As step), matching by `downloadUrl` or by `referrer`. First live test on Edge (2026-11-30) showed the Save As dialog with "Ask where to save each file" on, and the result fell back to the 1376x768 displayed copy.
- Gemini full-size images: click Gemini's own "Download full size" button, take over that download (see above), and fetch its bytes. Fallbacks: the googleusercontent URL with `=s0`, then the displayed `<img>`. Each result reports its method (`download` / `url-upgrade` / `displayed`) and its pixel size.
- v1.0 test output was 1024x1024 webp, the displayed size.
- Security: listens on 127.0.0.1 only. Accepts browser connections only from `chrome-extension://` origins (optionally pinned with `PAB_EXTENSION_ID`). Peers are identified by the `x-pab-peer` header with no Origin, which browsers can't send.
- Claude Desktop config (Windows): `mcpServers` must be **top level** in `claude_desktop_config.json`, not inside `"preferences"`.
- Reference images (2.2.0): Claude can't send chat attachments as files, and base64 in tool arguments costs ~1 output token per 1-4 characters (100k+ for a photo). So `reference_images` takes cheap references: `clipboard`, `recent`, a path or bare file name (searched in Downloads/Desktop/Pictures/OneDrive Pictures, close matches listed), or a URL; base64 is a last resort for small images. Logic in `server/src/references.js`.
- Gemini UI (seen live 2026-12-01): an idle hidden `[role=progressbar]` is always present, so "loading"/"stop" only count when visible. No file input until the "Upload & tools" menu opens; it then adds `input.hidden-file-input` (one `accept="image/*"`). Previews go in `.attachment-preview-wrapper` inside `input-area-v2`; sent messages also show `.file-preview-container`, so previews are counted only inside the composer (`inputArea` selectors). `page-hook.js` can keep the system file picker closed and skip the "Leave site?" prompt while armed.
- Jobs (2.2.0): cancelling the MCP call sends a `cancel` frame (hub, peers, extension, page). A page reload mid-job is retried once (`resume` if the prompt was already sent). The composer is cleared before each job and after a failure. The provider tab is brought to the front for the job and the user's tab gets the front back after.
- Owner's preferences: no emojis, short replies.

## Status (2026-11-30)
- v1.0 was verified live: it generated a real image through Gemini in Edge.
- v1.1.0 (refactor, full-size capture, hub/peer, tests, docs) is written to disk but **not yet verified live**.
- v2.0.0 adds ChatGPT, Copilot and Grok (beta). Their selectors are best-effort from public sources and pass simulated-page tests, but are **not yet verified on the live sites**.
- Next steps:
  1. Reload the extension in `edge://extensions` (it now needs the `downloads` permission) and fully restart Claude Desktop.
  2. Run `bridge_status`, then `generate_image` once per provider, and check the reported method and size. If one fails or says `via displayed`, run `diagnose_page` with that provider and fix `server/selectors/<provider>.json` (then mirror the fix in `extension/providers.js`).
- Repository: https://github.com/Solimany04/PAB (private, default branch `main`). CI, contributing, security and issue/PR templates are in place.
- Ideas not done yet: choosing a Gemini model or quality (e.g. Pro/"Thinking" for higher resolution), batch generation, a TypeScript migration.
