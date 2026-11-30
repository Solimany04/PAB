# Contributing

Thanks for your interest. Issues and pull requests are welcome.

## Development setup

Requirements: Node.js 20 or newer, and Chrome or Edge 116 or newer.

```bash
cd server
npm install
npm test        # unit, bridge integration and MCP end-to-end tests
npm run check   # syntax check of server and extension, version match

cd ../installer
node --test     # installer unit tests and an install/update/uninstall run in temp folders
```

Load `extension/` as an unpacked extension (`chrome://extensions` or `edge://extensions`, Developer mode) to try changes live.

## Project layout

| Path | What lives there |
|---|---|
| `server/src/` | MCP server: lifecycle, WebSocket hub/peer bridge, tools, image helpers |
| `server/selectors/<provider>.json` | DOM selectors for each provider page, hot-reloaded on every request |
| `server/test/` | `node:test` suites, including an end-to-end test with a simulated extension |
| `extension/` | MV3 extension: provider registry, service worker, shared content script, page hook, popup |
| `installer/` | One-click setup used by `Setup.cmd` and `setup.sh`; names it depends on are in `installer/product.mjs` |
| `docs/PROTOCOL.md` | Wire protocol between server and extension |

## Guidelines

- **Logs go to stderr.** stdout is the MCP channel; writing to it breaks the client.
- **Selectors first.** When the provider changes its UI, fix `server/selectors/<provider>.json` (and the matching defaults in `extension/providers.js`, then `npm run sync-selectors`) before touching code. `diagnose_page` shows what matches.
- **Versions move together.** The extension (`extension/manifest.json`) and server (`server/package.json`) versions must match. Bump both and add a `CHANGELOG.md` entry.
- **Protocol changes** need an update to `docs/PROTOCOL.md` and the protocol version.
- **Tests.** New behaviour in the server needs a test. CI runs on Ubuntu and Windows with Node 20 and 22.
- Keep pull requests focused, and describe how you tested them.
