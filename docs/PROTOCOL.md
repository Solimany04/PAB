# Wire protocol (v3)

JSON text frames over a WebSocket at `ws://127.0.0.1:<port>` (default `8765`).

## Connections

| Client | How it's recognised | Allowed |
|---|---|---|
| Browser extension | `Origin: chrome-extension://<id>` | Always (or only `GEMINI_EXTENSION_ID` when set) |
| Peer server instance | No `Origin` header + `x-pab-peer: 1` | Always (browsers can't omit Origin or set this header) |
| Anything else | | Rejected during the handshake |

The first server instance to bind the port is the **hub**. Instances that get `EADDRINUSE` connect as **peers**. When a peer loses the hub, it retries binding after 0.8–1.6 s (with jitter, so only one wins) and the extension reconnects to the new hub within 3 s.

The hub's port also serves plain HTTP: the settings page (`/`, `/app.js`, `/style.css`) and its token-protected JSON API (`/api/settings`, `/api/bridge`). See [CONFIGURATION.md](CONFIGURATION.md).

## Messages

### Extension → hub

```jsonc
{ "type": "hello", "version": "2.0.0", "protocol": 3, "browser": "Edge", "providers": ["gemini", "chatgpt", "copilot", "grok"] }  // sent on connect
{ "type": "pong" }
{ "type": "progress", "id": "<request id>", "stage": "ChatGPT is generating" }
{ "type": "response", "id": "<request id>", "ok": true,  "result": { ... } }
{ "type": "response", "id": "<request id>", "ok": false, "error": "message", "code": "EXT_ERROR" }
```

### Hub → extension

```jsonc
{ "type": "ping" }                       // every 20 s. No traffic for 65 s => connection dropped
{ "type": "welcome", "settingsUrl": "http://127.0.0.1:8765/#token=<random>" }  // after hello: the settings page link (2.1+)
{ "type": "request", "id": "<uuid>", "action": "generate" | "status" | "diagnose", "params": { ... }, "timeout": 300000 }
{ "type": "cancel", "id": "<request id>" }  // 2.2+: stop that request; the extension answers it with code CANCELLED
```

A `cancel` is sent when the MCP client cancels the tool call (the user pressed stop in Claude). The extension stops the job wherever it is: while opening the tab, while composing (the prompt box is emptied), or while the site generates (the site's own Stop button is clicked). If no answer comes within 10 s, the hub reports `CANCELLED` itself. Older extensions ignore the frame.

### Peer ↔ hub

Peers send the same `request` (and `cancel`) frames to the hub, and the hub answers with `progress` and `response` frames carrying the peer's `id`. The hub answers `status` itself, adding hub-level fields. `generate` requests from every instance share one FIFO queue **per provider** (keyed by `params.provider`): each provider has one browser tab, so its jobs run in order, while jobs for different providers run in parallel.

## Actions

### `generate`

```jsonc
// params
{
  "provider": "chatgpt",                              // gemini | chatgpt | copilot | grok (default gemini)
  "text": "Generate an image: ...\nAspect ratio: 4:5.",
  "images": [{ "base64": "...", "mimeType": "image/png", "name": "ref.png" }],
  "newChat": true,
  "selectors": { "input": ["..."], "...": ["..."] },   // from selectors/<provider>.json, may be null
  "fullSize": "download"                              // "download" | "url" | "off"
}
// result
{
  "images": [{ "base64": "...", "mimeType": "image/png", "method": "download" }],  // method: download | original | url-upgrade | displayed
  "text": "The site's text reply, if any",
  "provider": "chatgpt"
}
```

If the page is reloaded during a job, the extension injects its content script again and retries once: from the start if the prompt wasn't sent yet, otherwise with `"resume": true`, which only waits for the reply in the reloaded conversation (so the prompt is never sent twice).

An empty `images` array means the site answered with text only (a refusal or a clarifying question). The server reports this as a tool error and includes the text.

### `status`

Returns `{ extensionVersion, browser, providers: ["gemini", ...], tabs: { "<provider>": "<url>" | null } }`. The extension adds `jobs` (its running jobs and their stage). Through the hub, this is wrapped in `{ role, extensionConnected, extension, protocol, peers, jobsInQueue, jobs: { active, recent }, browser }`; `jobs` lists the hub's queued and running jobs and the last 8 finished ones (`done`, `failed` or `cancelled`), which `bridge_status` shows.

### `diagnose`

Params: `{ provider, selectors }`. Returns selector match counts and a description of the latest response in that provider's tab (images with natural/displayed sizes, buttons with aria-labels and test IDs, prompt box candidates). Used to repair `selectors/<provider>.json`.

## Error codes

| Code | Meaning |
|---|---|
| `EXT_NOT_CONNECTED` | No extension connected to the hub |
| `EXT_DISCONNECTED` | The extension dropped during a request |
| `HUB_LOST` | A peer lost the hub during a request |
| `NOT_READY` | The instance is between roles (failover in progress) |
| `TIMEOUT` | No response within the timeout |
| `EXT_ERROR` | The extension or provider page reported a failure (see message) |
| `BAD_PROVIDER` | The extension doesn't know the requested provider (update the extension) |
| `SIGNED_OUT` | The provider redirected to its sign-in page |
| `CLOSED` | The server is shutting down |
| `CANCELLED` | The request was cancelled (2.2+) |

Errors raised before anything reaches the browser (tool level): `REFERENCE_NOT_FOUND` (a reference path doesn't exist; the message lists similar files), `CLIPBOARD_EMPTY`, `BAD_REFERENCE`.
