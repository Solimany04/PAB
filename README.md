# PAB - Personal Account GenAI Bridge

[![CI](https://github.com/Solimany04/PAB/actions/workflows/ci.yml/badge.svg)](https://github.com/Solimany04/PAB/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 20+](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
![Manifest V3](https://img.shields.io/badge/extension-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)
![MCP](https://img.shields.io/badge/protocol-MCP-6E56CF)

An [MCP](https://modelcontextprotocol.io) server plus a Chromium browser extension that let AI assistants such as Claude generate and edit images with **the image generators you already pay for on the web**: Google Gemini, ChatGPT, Microsoft Copilot and Grok. Their consumer plans have no API and no MCP server, so PAB drives a signed-in tab of the site and returns the full-resolution result to the assistant.

```
"Make a 4:5 product shot of this blanket on a linen sofa, with ChatGPT"
        │
   Claude ──MCP/stdio──▶ PAB server ──WebSocket──▶ browser extension ──▶ chatgpt.com / gemini.google.com / ...
        ◀── file path + full-size PNG preview ◀─────────────────────────────────────┘
```

## Supported sites

| Provider | `provider` id | Site | Full-size capture | Status |
|---|---|---|---|---|
| Google Gemini | `gemini` | gemini.google.com | Clicks *Download full size* and intercepts the download | Verified live |
| ChatGPT | `chatgpt` | chatgpt.com | Reads the original file the page displays | Beta |
| Microsoft Copilot | `copilot` | copilot.microsoft.com | Download button, then the un-resized Bing image URL | Beta |
| Grok | `grok` | grok.com | Reads the original files the page displays | Beta |

*Beta* providers pass the automated tests against simulated versions of their pages, but haven't been confirmed against the live site yet. If one fails, run `diagnose_page` with that provider and adjust its file in `server/selectors/` (no restart needed). Adding a site is one entry in [`extension/providers.js`](extension/providers.js); see [Adding a provider](#adding-a-provider).

## Features

- **Several providers, one tool**: `generate_image` takes an optional `provider`; the default is configurable. Text-to-image, reference-image edits and multi-turn refinement work the same way on every site.
- **Provider/adapter design**: each site is a data entry (URLs, selectors, capture strategy) in a shared registry. One generic content script does the automation, so a provider has no code of its own.
- **Full-resolution output**: per provider, either clicks the site's own download control and intercepts it through `chrome.downloads`, or reads the original file the page displays. Fallbacks: an original-size URL rewrite, then the displayed image. Each result reports its pixel size and which method produced it.
- **Robust to multiple server instances**: MCP clients may spawn the server more than once. Instances elect a *hub* (the one that binds the port); the rest become *peers* that relay through it, and a peer takes over automatically if the hub exits.
- **Per-provider job queues** across all instances: one tab per site, so jobs for the same site run in order while different sites run in parallel.
- **Live progress** through MCP `notifications/progress` ("Attaching reference image", "ChatGPT is generating", "Fetching full-size image").
- **Hot-reloadable selectors**: each site's DOM selectors live in `server/selectors/<provider>.json` and are re-read on every request, so a UI change on a site is fixed without rebuilding or reloading anything. `diagnose_page` shows which selectors match.
- **Locked-down local transport**: listens on `127.0.0.1` only, accepts browser connections only from `chrome-extension://` origins (optionally pinned to one extension ID), so web pages can't connect.
- **MV3-safe**: heartbeats keep the service worker alive, connections reconnect on their own, stale sockets are detected, and provider tabs are protected from auto-discard.
- **Tested**: unit, integration and end-to-end tests (a real MCP client talks to the server process, which talks to a simulated extension), plus browser tests that run the real content script in Chromium against simulated pages of every provider. CI runs on Linux and Windows.

## Architecture

```mermaid
sequenceDiagram
    participant C as MCP client (Claude)
    participant S as MCP server (hub)
    participant P as MCP server (peer, optional)
    participant E as Extension service worker
    participant G as Provider tab (content script)

    C->>S: tools/call generate_image {provider}
    Note over P,S: a second instance relays through the hub
    S->>S: queue per provider, load selectors/<provider>.json
    S->>E: {type: request, action: generate, params.provider}
    E->>G: open/reuse the provider's pinned tab, send job
    G->>G: paste references, type prompt, send
    G-->>E: progress
    E-->>S: progress
    S-->>C: notifications/progress
    G->>G: wait until the image is stable
    alt capture strategy "download"
        G->>E: captureDownload
        G->>G: click the site's download button
        E->>E: intercept and cancel the download, keep its URL
    else capture strategy "src"
        G->>G: read the original file the page displays
    end
    E->>E: fetch image bytes if needed
    E-->>S: {type: response, images[]}
    S->>S: detect format and size, save file
    S-->>C: file paths + preview image
```

| Part | Path | Responsibility |
|---|---|---|
| MCP entry | `server/src/main.js` | stdio transport, lifecycle, clean shutdown when the client goes away |
| Bridge | `server/src/bridge.js` | WebSocket hub/peer election, request routing, queue, heartbeats, timeouts |
| Tools | `server/src/tools.js` | Tool schemas (zod), provider routing, prompt building, saving files, progress |
| Providers | `server/src/providers.js` | Provider ids and names exposed to MCP clients |
| Selectors | `server/selectors/*.json` | Per-provider DOM selector overrides, hot-reloaded |
| Images | `server/src/images.js` | Header-only PNG/JPEG/WebP/GIF size detection, reference loading |
| Provider registry | `extension/providers.js` | One entry per site: URLs, sign-in detection, capture strategy, default selectors |
| Service worker | `extension/background.js` | Server connection, one pinned tab per provider, download interception, image fetching |
| Content script | `extension/content.js` | Generic DOM automation for every provider, completion detection, diagnostics |
| Page hook | `extension/page-hook.js` | Delays `URL.revokeObjectURL` so intercepted blob downloads stay readable |

The wire protocol is documented in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Setup

Requirements: Windows, macOS or Linux, Chrome or Edge 116+, Claude Desktop, and an account signed in to at least one supported site in that browser. Node.js is installed for you on Windows if it is missing.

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

Nothing needs configuring: every setting has a working default. To change something:

- **Settings page (no terminal):** click the PAB extension icon, then **Settings**. It opens a local page served by the running PAB server and saves to the optional file `~/.pab/config.json`. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md).
- **Environment variables** in the MCP client config's `"env"` block. These win over the file.

| Variable | Default | Purpose |
|---|---|---|
| `PAB_DEFAULT_PROVIDER` | `gemini` | Provider used when `generate_image` doesn't name one |
| `PAB_OUTPUT_DIR` | `~/Pictures/pab` | Where images are saved |
| `PAB_FULL_SIZE` | `download` | `download` (the provider's best full-size method), `url` (original-size URL only), `off` (displayed image). `PAB_<PROVIDER>_FULL_SIZE` (for example `PAB_CHATGPT_FULL_SIZE`) sets it for one provider |
| `PAB_TIMEOUT_MS` | `300000` | Per-job timeout |
| `PAB_PORT` | `8765` | Local WebSocket port (match it in the extension popup) |
| `PAB_EXTENSION_ID` | unset | Only accept this extension ID |
| `PAB_<PROVIDER>_SELECTORS_FILE` | `server/selectors/<provider>.json` | Selector overrides for one provider |
| `PAB_MAX_INLINE_BYTES` | `3500000` | Largest preview returned inline to the client |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`, `silent` (logs go to stderr) |
| `PAB_CLOUD_ENABLED` | `false` | Turn on the optional dashboard link (see below) |
| `PAB_CLOUD_URL` | unset | Dashboard URL, for example `https://pab.example.com` |
| `PAB_CLOUD_TOKEN` | unset | Device token from the dashboard (`pabd_...`) |
| `PAB_CLOUD_UPLOAD_LOCAL` | `true` | Also add jobs run from Claude to the dashboard history |

The v1 names (`GEMINI_OUTPUT_DIR`, `GEMINI_FULL_SIZE`, `GEMINI_TIMEOUT_MS`, `GEMINI_BRIDGE_PORT`, `GEMINI_EXTENSION_ID`, `GEMINI_SELECTORS_FILE`, `GEMINI_MAX_INLINE_BYTES`) are still read when the `PAB_` name isn't set.

### Dashboard link (optional, 2.3.0)

PAB works fully locally. Optionally, it can link this PC to a PAB Dashboard (a web app in `web/`, contract in [docs/DASHBOARD.md](docs/DASHBOARD.md)) so you can send prompts from the web, see device and provider status, and keep a gallery. Images are still made on this PC, in your own browser accounts.

Turn it on in the settings page (**Dashboard link**: enable it, paste the dashboard URL and the device token shown when you add this PC in the dashboard), or with the `PAB_CLOUD_*` variables. Then:

- Only the hub instance connects (one PC is one connection). It dials out to `wss://<host>/ws/device/` with `Authorization: Device <token>`, so no port is opened on the PC. The URL must be `https://` (plain `http://` only for localhost).
- Jobs sent from the dashboard run through the same per-provider queue as Claude's jobs, are saved to the output folder, and their images are uploaded over HTTPS. Cancelling on the web stops the job in the browser.
- With **Add local jobs to the dashboard history** on, jobs you run from Claude are added to the history too.
- The link reconnects with backoff (1 s up to 60 s, with jitter). A rejected or revoked token, or another PC connecting with the same token, stops retrying until you paste a new one. `bridge_status` shows the link state.
- With the link off (the default), nothing connects anywhere and PAB behaves exactly as before.

## Tools

| Tool | Arguments |
|---|---|
| `generate_image` | `prompt` (required), `provider` (`gemini`, `chatgpt`, `copilot`, `grok`), `reference_images[]` (see below), `reference_image_urls[]`, `reference_images_base64[]`, `aspect_ratio`, `new_chat` (default `true`), `raw_prompt`, `output_dir`, `filename_prefix`. Cancelling the call in Claude stops the job in the browser |
| `bridge_status` | none. Shows the extension connection, every provider, whether its tab is open, and the running, queued and recent jobs |
| `diagnose_page` | `provider`. Returns selector match counts and a description of the last response's images and buttons |

### Reference images

An image attached to a Claude chat is something Claude can see, not a file it can send. So PAB lets Claude pass a short reference instead of the image itself, which costs a few tokens instead of tens of thousands:

| `reference_images` entry | Uses | Token cost |
|---|---|---|
| `"clipboard"` | The image (or image file) on the clipboard, e.g. the one you just pasted into Claude | about 10 |
| `"recent"`, `"recent:2"` | The newest image(s) saved in the last 24 h in Downloads, Desktop, Pictures, Screenshots or OneDrive Pictures | about 10 |
| a path or file name | That file. If the path is wrong, the same name is looked up in those folders; the error lists similar names | 10 to 30 |
| an `https://` URL | Downloaded by the server | about 30 |

`reference_images_base64` also works for images that exist only in Claude's own sandbox, but every character is an output token (a normal photo is 100,000+), so it is a last resort for small images.

You can also just ask: "Generate this with ChatGPT" or "Use Grok for these" and the assistant passes `provider`.

## Development

```bash
cd server
npm test        # 44 tests: unit, bridge integration, MCP end-to-end, provider registry,
                # and content-script tests in Chromium (skipped if Playwright's Chromium is missing:
                # npx playwright install chromium)
npm run sync-selectors  # regenerate server/selectors/*.json after changing extension/providers.js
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
| "asked you to sign in" / "looks like you're signed out" | Sign in to that site in the same browser profile the extension runs in |
| Prompt box or send button not found | The site changed its UI. Run `diagnose_page` with that provider, then update `server/selectors/<provider>.json` |
| Images come back `via displayed` at low resolution | Run `diagnose_page` after a generation and check `downloadButton` (or `responseImages`) matches |
| The site answers with text instead of an image | Some sites need an image-capable plan or mode (for example ChatGPT's image tool or Grok's Imagine). Make sure image generation works when you try it by hand |
| Browser asks where to save the file | Update to 2.0.1 or later and reload the extension: PAB now takes over the download before the browser sees it. If it still appears, the site changed how it downloads; run `diagnose_page` and report it |

## Roadmap

- Confirm the beta providers live and add more (Meta AI, Bing Image Creator, Ideogram's web app).
- Publish the extension to the Edge Add-ons and Chrome Web Store, so setup needs no manual extension step.
- Model and quality selection (for example Gemini's higher-resolution modes).
- Batch generation.

## Adding a provider

1. Add an entry to `PROVIDERS` in [`extension/providers.js`](extension/providers.js): `home` URL, a `match` pattern, sign-in detection, which downloads belong to the site, the capture strategy (`download` or `src`), and the selector lists (`input`, `send`, `stop`, `response`, `responseImages`, `downloadButton`, `loading`, `uploadPreview`, `fileInput`, `signedOut`).
2. Add the site to `host_permissions` and both `content_scripts` entries in `extension/manifest.json`.
3. Add it to [`server/src/providers.js`](server/src/providers.js) and run `npm run sync-selectors`.
4. Add a simulated page for it in `server/test/content.browser.test.js`.

`npm test` fails if any of these drift apart.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup and conventions, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities and the threat model.

## Limitations and terms of use

This is a personal productivity tool. It automates the regular web interface of each site with the user's own account and session, at human-like volume, one job at a time per site. The providers' terms don't cover automated use of their consumer products, and their UIs can change without notice. Use it at your own discretion and within each site's usage limits. It is not affiliated with Google, OpenAI, Microsoft, xAI or Anthropic.

## License

[MIT](LICENSE)
