# Changelog

## 2.1.0 - 2026-11-30

### Added
- Settings without a terminal: a **Settings** button in the extension popup, and the extension's own options page (right-click the icon, Options), open the settings page. The running server now serves that page on its own port (8765), so it is available whenever Claude Desktop is running. The server sends the link, with a private per-process key, only to the connected extension (new `welcome` frame).

### Fixed
- The popup could show "MCP server not reachable" while the extension was connected: on startup the service worker opened two sockets at once, and the replaced one's close event overwrote the state.

## 2.0.1 - 2026-11-30

### Fixed
- Full-size capture no longer opens the browser's Save As dialog when "Ask where to save each file" is on (found in the first live test on Edge, where Gemini results fell back to the 1376x768 displayed copy). The page hook now takes over the site's own `<a download>` click before the browser sees it, so no download starts at all. Downloads that start another way are cancelled in `chrome.downloads.onDeterminingFilename`, before a file name or dialog is chosen, and are also recognised by the provider page that started them.
- Full-size images on an `https:` URL are read in the page first (with the site's cookies), then by the service worker.

### Added
- Tests: the browser tests now click each simulated site's download button and check that the full-size image (2048x1536) comes back with no browser download; new service worker tests cover the download-cancel fallback with a mocked `chrome.downloads`.

## 2.0.0 - Unreleased

PAB now drives several personal-account image generators, not only Gemini.

### Added
- Providers: ChatGPT (`chatgpt`), Microsoft Copilot (`copilot`) and Grok (`grok`), as beta, next to Gemini (`gemini`).
- `provider` argument on `generate_image` and `diagnose_page`; `PAB_DEFAULT_PROVIDER` picks the default.
- Provider registry (`extension/providers.js`): each site is a data entry; one generic content script automates all of them. Capture strategies `download` (intercept the site's download) and `src` (read the original file the page displays).
- One pinned tab and one job queue per provider, so different sites can run in parallel.
- Reference images fall back to the site's file input when it ignores a paste.
- Sign-in detection per provider, with a clear "sign in at ..." error.
- Browser tests that run the content script in Chromium against simulated pages of every provider, and registry tests that keep the server, selector files, extension and manifest in sync.
- Optional settings page: `npm run settings` opens a local page (127.0.0.1, per-launch token) to view and change every setting, with bridge status, per-field reset, and badges for default, custom and environment-overridden values.
- Optional config file `~/.pab/config.json` (path overridable with `PAB_CONFIG`), provider-aware (`server` and `providers.<id>` sections). It holds only overrides; precedence is environment > file > default.
- `PAB_*` environment variable names; the `GEMINI_*` names still work.
- Settings that don't need a restart (output folder, timeout, full-size mode, selectors file, preview limit) are re-read when the file changes.
- `bridge_status` shows the settings file and any settings warnings.
- One-click setup: `Setup.cmd` on Windows, `setup.sh` on macOS and Linux. Installs to a per-user folder, downloads a private Node.js on Windows when needed (SHA-256 verified), installs dependencies, self-tests the server over MCP, registers it with Claude Desktop (regular and Microsoft Store builds, with a backup) and Claude Code, opens the browser's extensions page with the folder path on the clipboard, and offers to restart Claude Desktop. Re-running updates in place; `Uninstall.cmd` / `setup.sh --uninstall` removes it.
- Existing `gemini-images` entries are migrated to the `pab` key, keeping their `env` settings.
- Release workflow that publishes a zip with server dependencies included, and installer tests on Windows, macOS and Linux in CI.

### Changed
- Renamed from Gemini Bridge to PAB (Personal Account GenAI Bridge): MCP server name `pab`, extension name, logs and messages.
- Tools renamed: `gemini_bridge_status` is now `bridge_status`, `diagnose_gemini_page` is now `diagnose_page`.
- Environment variables renamed to `PAB_*` (`PAB_PORT`, `PAB_OUTPUT_DIR`, ...). The v1 `GEMINI_*` names still work as fallbacks.
- Default output folder is now `~/Pictures/pab`.
- `server/selectors.json` moved to `server/selectors/gemini.json`, with one file per provider.
- Protocol v3: requests carry `params.provider`, `hello` lists the extension's providers, `status` reports one tab per provider, and the peer header is `x-pab-peer`. Reload the extension after updating the server.

### Fixed
- Setup closes Claude Desktop before editing its config and reopens it afterwards, because Claude Desktop could write its old config back on quit (it kept launching a removed `gemini-images` entry). It also checks that the change is still there after Claude starts.

## 1.1.0 - 2026-11-30

### Added
- Full-resolution capture: clicks Gemini's "Download full size" control and intercepts the download (`chrome.downloads`), falling back to the original-size image URL, then to the displayed image.
- Results report pixel size, format and capture method.
- Hub/peer election, so several server instances share one extension connection, with automatic failover.
- Job queue shared across instances.
- MCP progress notifications.
- `diagnose_gemini_page` tool and hot-reloadable `selectors.json`.
- Optional extension-ID pinning (`GEMINI_EXTENSION_ID`), heartbeat-based stale-connection detection.
- Test suite (unit, integration, MCP end-to-end) and CI on Linux and Windows.
- Extension icons, redesigned popup, Edge detection.

### Changed
- Server split into modules (`bridge`, `tools`, `images`, `prompt`, `config`, `logger`).
- Clean shutdown when the MCP client exits, so orphaned processes no longer hold the port.
- Protocol v2: `hello` carries the protocol version and browser, and `progress` frames were added.

## 1.0.0 - 2026-11-30

- First working version: `generate_image` and `gemini_bridge_status` tools, MV3 extension driving a pinned Gemini tab.
