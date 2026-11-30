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

Requirements: Node.js 20+, Chrome or Edge 116+, a Google account signed in to Gemini.

1. **Install the server**
   ```bash
   cd server
   npm install
   ```
2. **Load the extension**: open `chrome://extensions` (or `edge://extensions`), enable *Developer mode*, choose *Load unpacked* and select the `extension` folder.
3. **Register with your MCP client.** For Claude Desktop, use *Settings → Developer → Edit Config* and add a top-level `mcpServers` entry:
   ```json
   {
     "mcpServers": {
       "gemini-images": {
         "command": "node",
         "args": ["C:\\path\\to\\gemini-bridge\\server\\index.js"]
       }
     }
   }
   ```
   For Claude Code: `claude mcp add gemini-images -- node /path/to/gemini-bridge/server/index.js`
4. Restart the client. The extension icon shows a green dot once it's connected; `gemini_bridge_status` confirms it.

## Configuration

Set these in the MCP client config's `"env"` block.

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
```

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
- One-click setup: download, run one installer, and the server, extension and MCP client config are set up for you.
- Model and quality selection (for example Gemini's higher-resolution modes).
- Batch generation.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup and conventions, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities and the threat model.

## Limitations and terms of use

This is a personal productivity tool. It automates the regular Gemini web interface with the user's own account and session, at human-like volume, one job at a time. Google's terms don't cover automated use of the consumer product, and its UI can change without notice. Use it at your own discretion. It is not affiliated with Google or Anthropic.

## License

[MIT](LICENSE)
