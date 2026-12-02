# Changelog

## 2.3.1 - 2026-12-02

Fixes from the first end-to-end PAB Dashboard test on Edge (2026-12-02). Both bugs also affected local jobs from Claude.

### Fixed
- Gemini full-size capture: the browser's Save As dialog (or downloads panel) opened during a job, and the result was the 1376x768 displayed copy instead of the full-size image. Gemini's "Download full size image" does not click an `<a download>` in the page: it fetches the full-size file into a Blob and hands it to Google's SafeDownloader, which posts the Blob to a hidden sandboxed iframe (another origin, out of the page hook's reach) that starts the download there, or uses `showSaveFilePicker`. `page-hook.js` now takes the Blob from that `MessagePort` message (answering the site as the iframe would) and answers `showSaveFilePicker` with a file handle whose writes go to PAB, so no download or dialog starts. Safety nets: the page hook keeps the largest image the page fetches while armed, and the service worker also cancels `blob:null/` downloads (sandboxed frames) with no other referrer during a capture.

### Tests
- 4 new tests: three simulated Gemini save paths in Chromium (sandboxed SafeDownloader frame, `showSaveFilePicker`, unknown path with the fetched-image fallback), each checking a 2048 px result and no browser download; one service worker test for `blob:null/` downloads. They fail on 2.3.0 with `method: displayed`. `PAB_CHROMIUM` points the browser tests at an installed Chromium.

## 2.3.0 - 2026-12-02

### Added
- Optional link to a PAB Dashboard (`server/src/cloud-link.js`, contract in `docs/DASHBOARD.md`, device protocol v1). Off by default; with it off nothing changes from 2.2.0. When enabled with a dashboard URL and device token, the hub instance (never a peer) dials out to `wss://<host>/ws/device/` with `Authorization: Device <token>`, sends `hello` and `status` (per-provider `ready`, `busy`, `no_tab`, `signed_out`, `error`, `unknown`), answers `ping`, and runs `job.submit` jobs through the existing per-provider queue, with `job.accepted`, `job.progress`, `job.done` / `job.failed` and `job.cancel`. Images are uploaded as multipart over REST (`POST /api/v1/device/generations/{job}/images/`), never inside WebSocket frames, and a local copy is saved. Final job frames wait for the link if it is down. Reconnects with backoff (1 s to 60 s, jitter); close code 4401/4403 (or HTTP 401/403) stops retrying until the token changes, and 4409 (another PAB with the same token took over) stops too, so two PCs sharing a token do not kick each other off in a loop. `error` frames (for example `UNSUPPORTED` from a dashboard without job dispatch yet) are logged and ignored.
- Local jobs (run from Claude) can be added to the dashboard history (`POST /api/v1/device/generations/`, then their images).
- New `cloud` settings section (Dashboard link): `enabled`, `url`, `deviceToken` (shown as a password field), `uploadLocalJobs`. Env: `PAB_CLOUD_ENABLED`, `PAB_CLOUD_URL`, `PAB_CLOUD_TOKEN`, `PAB_CLOUD_UPLOAD_LOCAL`. Changes apply without a restart.
- `bridge_status` shows the dashboard link state.

### Changed
- The prompt, selectors, queueing and file saving of one generation moved from `tools.js` to `generation.js`, shared by the MCP tool and dashboard jobs. Generate requests carry a `meta` field (original prompt, aspect ratio, source) that the hub keeps and does not send to the extension. The bridge emits `job-state` and `generated` events.

### Tests
- 20 new tests (`cloud-link.test.js`) against a fake dashboard (`test/fake-dashboard.js`): auth header, hello/welcome, ping, status pushes, a web job end to end with upload, bad provider and prompt, cancel, upload failure, reconnect with a result delivered after it, 4401, 4409 and HTTP 403 stop, error frames tolerated, local job upload on and off, peers never connect.

## 2.2.0 - 2026-12-01

Fixes from the first full Gemini test session on Edge (2026-12-01).

### Added
- Reference images from a Claude chat on every provider, without sending the image through Claude: `reference_images` now accepts `"clipboard"` (the image or image file on the clipboard; Windows, macOS, Linux), `"recent"` / `"recent:N"` (the newest images saved in Downloads, Desktop, Pictures, Screenshots or OneDrive Pictures in the last 24 h), a bare file name, or a URL. New `reference_image_urls` and, as a last resort for small images, `reference_images_base64`. The tool result says which file was used.
- Cancelling: when a `generate_image` call is cancelled in Claude, the job is dropped from the queue or stopped in the browser (the site's Stop button is clicked and the prompt box emptied). New `cancel` frame and `CANCELLED` error code.
- `bridge_status` lists running, queued and recent jobs with their stage and outcome.
- `diagnose_page` reports visible counts per selector, the composer (text, attachments, file inputs, upload menu), and the tab's load state.

### Fixed
- A reference path that doesn't exist (for example `Pictures\\pab` when the file is in `OneDrive\\Pictures\\pab`) failed with a bare `ENOENT`. PAB now looks the name up in the usual folders, uses a single exact match, and otherwise lists similar files.
- Gemini reference images were never attached: Gemini now adds its file inputs only when the "Upload & tools" menu opens. PAB opens that menu (keeping the system file picker closed), uses the image input, and falls back to dropping the files on the composer. Attachment previews are counted only in the composer, not in earlier messages.
- Gemini's idle, hidden progress bar was taken for "still loading", which added a 45 s wait after attaching images and could stall the "done" check. Loading and Stop indicators now count only when visible.
- "The tab took too long to load": tab readiness also accepts a page whose prompt box is ready (single-page apps can stay "loading"), reloads a discarded or sleeping tab, skips the site's "Leave site?" prompt before opening a new chat, waits up to 90 s on the first load, and the error now says the tab's state. The provider tab is brought to the front during a job (Edge throttles background tabs), and the previous tab gets the front back afterwards.
- "The message channel closed before a response was received" when the provider page reloaded during a job: the content script is injected again and the job retried once, or, if the prompt was already sent, PAB waits for the reply in the reloaded chat instead of sending it twice.
- A failed job left its prompt (and attachments) in the prompt box; the composer is now cleared before every job and after a failure.

### Tests
- 83 tests (was 66): a simulated Gemini page with the new upload menu, hidden progress bar and history previews; a failed upload leaves the prompt box empty; cancel; resume after reload; reference search, clipboard and recent; bridge cancel for running, queued and peer jobs; worker retry after a page reload.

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
