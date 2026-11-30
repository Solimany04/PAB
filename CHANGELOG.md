# Changelog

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
