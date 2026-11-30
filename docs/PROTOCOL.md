# Wire protocol (v2)

JSON text frames over a WebSocket at `ws://127.0.0.1:<port>` (default `8765`).

## Connections

| Client | How it's recognised | Allowed |
|---|---|---|
| Browser extension | `Origin: chrome-extension://<id>` | Always (or only `GEMINI_EXTENSION_ID` when set) |
| Peer server instance | No `Origin` header + `x-gemini-bridge-peer: 1` | Always (browsers can't omit Origin or set this header) |
| Anything else | | Rejected during the handshake |

The first server instance to bind the port is the **hub**. Instances that get `EADDRINUSE` connect as **peers**. When a peer loses the hub, it retries binding after 0.8–1.6 s (with jitter, so only one wins) and the extension reconnects to the new hub within 3 s.

## Messages

### Extension → hub

```jsonc
{ "type": "hello", "version": "1.1.0", "protocol": 2, "browser": "Edge" }  // sent on connect
{ "type": "pong" }
{ "type": "progress", "id": "<request id>", "stage": "Gemini is generating" }
{ "type": "response", "id": "<request id>", "ok": true,  "result": { ... } }
{ "type": "response", "id": "<request id>", "ok": false, "error": "message", "code": "EXT_ERROR" }
```

### Hub → extension

```jsonc
{ "type": "ping" }                       // every 20 s. No traffic for 65 s => connection dropped
{ "type": "request", "id": "<uuid>", "action": "generate" | "status" | "diagnose", "params": { ... }, "timeout": 300000 }
```

### Peer ↔ hub

Peers send the same `request` frames to the hub, and the hub answers with `progress` and `response` frames carrying the peer's `id`. The hub answers `status` itself, adding hub-level fields. `generate` requests from every instance share one FIFO queue.

## Actions

### `generate`

```jsonc
// params
{
  "text": "Generate an image: ...\nAspect ratio: 4:5.",
  "images": [{ "base64": "...", "mimeType": "image/png", "name": "ref.png" }],
  "newChat": true,
  "selectors": { "input": ["..."], "...": ["..."] },   // from selectors.json, may be null
  "fullSize": "download"                              // "download" | "url" | "off"
}
// result
{
  "images": [{ "base64": "...", "mimeType": "image/png", "method": "download" }],  // method: download | url-upgrade | displayed
  "text": "Gemini's text reply, if any"
}
```

An empty `images` array means Gemini answered with text only (a refusal or a clarifying question). The server reports this as a tool error and includes the text.

### `status`

Returns `{ extensionVersion, browser, geminiTab }`. Through the hub, this is wrapped in `{ role, extensionConnected, extension, protocol, peers, jobsInQueue, browser }`.

### `diagnose`

Returns selector match counts and a description of the latest response (images with natural/displayed sizes, buttons with aria-labels and test IDs). Used to repair `selectors.json`.

## Error codes

| Code | Meaning |
|---|---|
| `EXT_NOT_CONNECTED` | No extension connected to the hub |
| `EXT_DISCONNECTED` | The extension dropped during a request |
| `HUB_LOST` | A peer lost the hub during a request |
| `NOT_READY` | The instance is between roles (failover in progress) |
| `TIMEOUT` | No response within the timeout |
| `EXT_ERROR` | The extension or Gemini page reported a failure (see message) |
| `CLOSED` | The server is shutting down |
