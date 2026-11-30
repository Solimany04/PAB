# Gemini Bridge

[![CI](https://github.com/Solimany04/PAB/actions/workflows/ci.yml/badge.svg)](https://github.com/Solimany04/PAB/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 20+](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
![Manifest V3](https://img.shields.io/badge/extension-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)
![MCP](https://img.shields.io/badge/protocol-MCP-6E56CF)

An [MCP](https://modelcontextprotocol.io) server plus a Chromium browser extension that let AI assistants such as Claude generate and edit images with a **Gemini web subscription**. Gemini consumer plans have no API, so the bridge drives a signed-in `gemini.google.com` tab and returns the full-resolution result to the assistant.

```
"Make a 4:5 product shot of this blanket on a linen sofa"
        │
   Claude ──MCP/stdio──▶ gemini-bridge server ──WebSocket──▶ browser extension ──▶ gemini.google.com
        ◀── file path + 2048×2560 PNG preview ◀──────────────────────────────────────┘
```

## Features

- **Three MCP tools**: `generate_image` (text-to-image, reference-image edits, multi-turn refinement), `gemini_bridge_status`, `diagnose_gemini_page`.
- **Full-resolution output**: clicks Gemini's own *Download full size* control and intercepts the download through `chrome.downloads`. If that fails, it requests the original-size image URL, and as a last resort uses the displayed image. Each result reports its pixel size and which method produced it.
- **Robust to multiple server instances**: MCP clients may spawn the server more than once. Instances elect a *hub* (the one that binds the port); the rest become *peers* that relay through it, and a peer takes over automatically if the hub exits.
- **Serialized job queue** across all instances, since there is one Gemini tab.
- **Live progress** through MCP `notifications/progress` ("Attaching reference image", "Gemini is generating", "Fetching full-size image").
- **Hot-reloadable selectors**: Gemini's DOM selectors live in `server/selectors.json` and are re-read on every request, so a UI change on Google's side is fixed without rebuilding or reloading anything. `diagnose_gemini_page` shows which selectors match.
- **Locked-down local transport**: listens on `127.0.0.1` only, accepts browser connections only from `chrome-extension://` origins (optionally pinned to one extension ID), so web pages can't connect.
- **MV3-safe**: heartbeats keep the service worker alive, connections reconnect on their own, stale sockets are detected, and the Gemini tab is protected from auto-discard.
- **Tested**: unit, integration and end-to-end tests (a real MCP client talks to the server process, which talks to a simulated extension), run in CI on Linux and Windows.

## Architecture

```mermaid
sequenceDiagram
    participant C as MCP client (Claude)
    participant S as MCP server (hub)
    participant P as MCP server (peer, optional)
    participant E as Extension service worker
    participant G as Gemini tab (content script)

    C->>S: tools/call generate_image
    Note over P,S: a second instance relays through the hub
    S->>E: {type: request, action: generate}
    E->>G: open/reuse pinned tab, send job
    G->>G: paste references, type prompt, send
    G-->>E: progress
    E-->>S: progress
    S-->>C: notifications/progress
    G->>G: wait until the image is stable
    G->>E: captureDownload
    G->>G: click "Download full size"
    E->>E: intercept and cancel the download, keep its URL
    E->>E: fetch image bytes
    E-->>S: {type: response, images[]}
    S->>S: detect format and size, save file
    S-->>C: file paths + preview image
```

| Part | Path | Responsibility |
|---|---|---|
| MCP entry | `server/src/main.js` | stdio transport, lifecycle, clean shutdown when the client goes away |
| Bridge | `server/src/bridge.js` | WebSocket hub/peer election, request routing, queue, heartbeats, timeouts |
| Tools | `server/src/tools.js` | Tool schemas (zod), prompt building, saving files, progress |
| Images | `server/src/images.js` | Header-only PNG/JPEG/WebP/GIF size detection, reference loading |
| Service worker | `extension/background.js` | Server connection, tab management, download interception, image fetching |
| Content script | `extension/content.js` | DOM automation on gemini.google.com, completion detection, diagnostics |
| Page hook | `extension/page-hook.js` | Delays `URL.revokeObjectURL` so intercepted blob downloads stay readable |

The wire protocol is documented in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Setup

Requirements: Windows, macOS or Linux, Chrome or Edge 116+, Claude Desktop, and a Google account signed in to Gemini. Node.js is installed for you on Windows if it is missing.

### Windows (one click)

1. Download the latest `PAB-x.y.z.zip` from [Releases](../../releases) (or *Code → Download ZIP*) and extract it.
2. Double-click **`Setup.cmd`**.

That's it for the install. The installer:

- uses your Node.js 20+ if you have one, otherwise downloads a private copy from nodejs.org (SHA-256 verified, no admin rights, nothing added to `PATH`);
- copies the app to `%LOCALAPPDATA%\PAB`, so you can delete the download afterwards;
- installs the server's dependencies and starts the server once to check it answers over MCP;
- adds the server to Claude Desktop's `claude_desktop_config.json` (both the regular and Microsoft Store builds), keeping a timestamped backup and any settings you already had, and to Claude Code if it is installed;
- opens Edge's extensions page and the extension folder, with the folder path on your clipboard;
- offers to restart Claude Desktop.

The one step browsers don't let a script do is loading an unpacked extension: on the page it opens, turn on *Developer mode*, click *Load unpacked* and paste the path. Running `Setup.cmd` again updates an existing install, and skips this step once the extension is loaded. Use `Setup.cmd --browser chrome` for Chrome. `Uninstall.cmd` removes everything again.

If Windows shows a security warning for a downloaded file, choose *Run* (or *More info → Run anyway*). The scripts are plain text, so you can read them first: [`Setup.cmd`](Setup.cmd) calls [`installer/windows/setup.ps1`](installer/windows/setup.ps1), which calls [`installer/setup.mjs`](installer/setup.mjs).

### macOS and Linux

Install Node.js 20+ (for example `brew install node`), then in the extracted folder:

```bash
./setup.sh              # install or update
./setup.sh --uninstall  # remove
```

### Manual setup

1. `cd server && npm install`
2. Load the `extension` folder as an unpacked extension in `chrome://extensions` or `edge://extensions` (*Developer mode* → *Load unpacked*).
3. Add a top-level `mcpServers` entry to Claude Desktop's config (*Settings → Developer → Edit Config*):
   ```json
   {
     "mcpServers": {
       "pab": {
         "command": "node",
         "args": ["C:\\path\\to\\PAB\\server\\index.js"]
       }
     }
   }
   ```
   For Claude Code: `claude mcp add pab -- node /path/to/PAB/server/index.js`
4. Restart the client. The extension icon loses its red "off" badge once it's connected.

## Configuration

Nothing needs configuring: every setting has a working default. To change something, either

- run `npm run settings` in `server/` to open a local settings page (see [docs/CONFIGURATION.md](docs/CONFIGURATION.md)), which saves to the optional file `~/.pab/config.json`, or
- set environment variables in the MCP client config's `"env"` block. These win over the file.

Each variable also has a `PAB_` name (`PAB_OUTPUT_DIR`, `PAB_FULL_SIZE`, `PAB_TIMEOUT_MS`, `PAB_PORT`, `PAB_EXTENSION_ID`, `PAB_MAX_INLINE_BYTES`); the `GEMINI_` names below keep working.

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_OUTPUT_DIR` | `~/Pictures/gemini-mcp` | Where images are saved |
| `GEMINI_FULL_SIZE` | `download` | `download` (Gemini's full-size button), `url` (original-size URL only), `off` (displayed image) |
| `GEMINI_TIMEOUT_MS` | `300000` | Per-job timeout |
| `GEMINI_BRIDGE_PORT` | `8765` | Local WebSocket port (match it in the extension popup) |
| `GEMINI_EXTENSION_ID` | unset | Only accept this extension ID |
| `GEMINI_SELECTORS_FILE` | `server/selectors.json` | Selector overrides |
| `GEMINI_MAX_INLINE_BYTES` | `3500000` | Largest preview returned inline to the client |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent` (logs go to stderr) |

## Tools

| Tool | Arguments |
|---|---|
| `generate_image` | `prompt` (required), `reference_images[]` (local paths), `aspect_ratio`, `new_chat` (default `true`), `raw_prompt`, `output_dir`, `filename_prefix` |
| `gemini_bridge_status` | none |
| `diagnose_gemini_page` | none. Returns selector match counts and a description of the last response's images and buttons |

## Development

```bash
cd server
npm test        # 22 tests: unit, bridge integration, MCP end-to-end
npm run check   # syntax-checks server + extension, checks versions match

cd ../installer
node --test     # installer unit tests and an install/update/uninstall run against temp folders
```

Pushing a `v*` tag runs [release.yml](.github/workflows/release.yml), which publishes a zip with the server dependencies already included.

CI runs both on Node 20 and 22, on Ubuntu and Windows ([.github/workflows/ci.yml](.github/workflows/ci.yml)).

## Troubleshooting

| Symptom | Fix |
|---|---|
| Popup shows red / "not reachable" | The MCP client isn't running the server. Open it and check its MCP server list |
| `EXT_NOT_CONNECTED` | Extension disabled or the browser is closed |
| Prompt box or send button not found | Gemini changed its UI. Run `diagnose_gemini_page`, then update `selectors.json` |
| Images come back `via displayed` at low resolution | Run `diagnose_gemini_page` after a generation and check `downloadButton` matches |
| Browser asks where to save the file | Turn off "Ask where to save each file" so downloads can be intercepted silently |

## Roadmap

- More providers: other image generators that are only available through a personal web account, such as ChatGPT.
- Publish the extension to the Edge Add-ons and Chrome Web Store, so setup needs no manual extension step.
- Model and quality selection (for example Gemini's higher-resolution modes).
- Batch generation.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup and conventions, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities and the threat model.

## Limitations and terms of use

This is a personal productivity tool. It automates the regular Gemini web interface with the user's own account and session, at human-like volume, one job at a time. Google's terms don't cover automated use of the consumer product, and its UI can change without notice. Use it at your own discretion. It is not affiliated with Google or Anthropic.

## License

[MIT](LICENSE)
