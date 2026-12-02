# PAB Dashboard: API and device link contract (v1)

The PAB Dashboard is an optional hosted web layer in `web/`. It adds user accounts, a history and gallery of generated images, sending a prompt from the web to your own PAB, device and provider status, and a prompt library.

Image generation still happens only on the user's own PC, with the user's own browser accounts. The dashboard never touches provider sites. **Local-only PAB keeps working unchanged**: the cloud link in the Node server is off unless a dashboard URL and device token are configured.

```
Browser (Next.js, web/frontend) --HTTPS REST + WSS events--> Django (web/backend) <--WSS device link-- PAB server (server/src/cloud-link) on the user's PC
                                                                    |                                         |
                                                               PostgreSQL                         extension -> provider tabs
```

This file is the contract between three pieces built in parallel: the Django backend, the Next.js frontend and the Node cloud-link module. Change it in the same PR as any code that changes the contract.

Status markers: **(day 1)** shipped in PR #16, **(day 2)** in the second backend PR. **(planned)** is agreed here and implemented later.

## Conventions

- Base path `/api/v1/`. JSON bodies. Timestamps are ISO 8601 UTC. IDs are integers.
- Errors use DRF's shape: `{"detail": "..."}` or `{"field": ["message", ...]}`. Status codes: 400 validation, 401 no or bad credentials, 403 not allowed, 404 not found or not yours.
- Lists are paginated: `{"count", "next", "previous", "results": [...]}`, `?page=N`, 25 per page.
- Every object a user sees is scoped to that user. Another user's object answers 404, never 403.
- Provider IDs are the same as in the Node server: `gemini`, `chatgpt`, `copilot`, `grok`.

## Authentication

| Client | Credential | How it is sent |
|---|---|---|
| Web user (REST) | DRF token from `login`/`register` | `Authorization: Token <key>` |
| Web user (WebSocket) | One-time ticket from `POST /auth/ws-ticket/`, valid 60 s | `wss://<host>/ws/events/?ticket=<ticket>` (browsers cannot set WebSocket headers) |
| PAB device (REST and WebSocket) | Device token, shown once when the device is created | `Authorization: Device <token>` |

Device tokens look like `pabd_<43 url-safe chars>`. Only a SHA-256 hash is stored, with the first 12 characters kept as `token_prefix` so the user can tell tokens apart. Rotating a token makes the old one stop working at once and closes the live link with 4401. Deleting a device closes its link with 4403. A device token never opens the user API, and a user token never opens the device link.

## REST endpoints

### Accounts (day 1)

| Method and path | Body | Answer |
|---|---|---|
| `POST /auth/register/` | `{username, email, password}` | 201 `{token, user}` |
| `POST /auth/login/` | `{username, password}` (username or email) | 200 `{token, user}` |
| `POST /auth/logout/` | | 204, token deleted |
| `GET /auth/me/` | | `user` |
| `PATCH /auth/me/` | `{email?, display_name?}` | `user` |
| `POST /auth/password/` | `{current_password, new_password}` | 200 `{token}`; all old tokens are deleted |
| `POST /auth/ws-ticket/` | | 201 `{ticket, expires_in: 60}` |

`user` = `{id, username, email, display_name, date_joined}`.

Login is throttled (10 per minute per client). Passwords go through Django's validators.

### Devices (day 1)

| Method and path | Body | Answer |
|---|---|---|
| `GET /devices/` | | list of `device` |
| `POST /devices/` | `{name}` | 201 `{device, token}` (token shown once) |
| `GET /devices/{id}/` | | `device` |
| `PATCH /devices/{id}/` | `{name}` | `device` |
| `DELETE /devices/{id}/` | | 204 |
| `POST /devices/{id}/rotate-token/` | | `{device, token}` |

`device` = `{id, name, token_prefix, created_at, last_seen_at, online, client_version, providers: [provider_status]}`.

`provider_status` = `{provider, state, detail, updated_at}` with `state` one of `ready`, `signed_out`, `no_tab`, `busy`, `error`, `unknown`.

### Generations (day 2)

| Method and path | Body | Answer |
|---|---|---|
| `GET /generations/` | filters `?provider=&status=&device=&source=&search=` | paginated `generation`, newest first |
| `POST /generations/` | `{device, provider, prompt, aspect_ratio?, prompt_template?}` | 201 `generation`: `sent` if the device is online, else `queued` |
| `GET /generations/{id}/` | | `generation` |
| `POST /generations/{id}/cancel/` | | `generation`; 409 if it already ended |
| `DELETE /generations/{id}/` | | 204, image files deleted too; an open job is cancelled on the PC first |

`generation` = `{id, device, provider, prompt, aspect_ratio, source, status, error_code, error_message, reply_text, created_at, started_at, finished_at, images: [image]}`.

- `source`: `web` (sent from the dashboard) or `local` (run from Claude on the PC and reported by the device).
- `prompt`: 1 to 8000 characters. `aspect_ratio`: empty or one of `1:1 4:5 3:4 2:3 9:16 5:4 4:3 3:2 16:9 21:9`. `device` and `prompt_template` must be the user's own (else 400 "does not exist").
- `status`: `queued` -> `sent` -> `running` -> `succeeded` | `failed` | `cancelled`. Once final, a job never changes again (late or repeated device frames are ignored). A web job whose device is offline stays `queued` until the device says hello. An open web job fails with `DEVICE_OFFLINE` when it is over 10 minutes old and its device has been offline for over 10 minutes (or was deleted); this is checked whenever the user reads generations, so no scheduler is needed.
- `job.done` with no uploaded image ends the job `failed` with `NO_IMAGE`.
- `error_code`: the Node server's codes (see [PROTOCOL.md](PROTOCOL.md)), plus from the device `BAD_PROVIDER`, `BAD_REQUEST` (empty or too-long prompt), `NO_IMAGE` (the site answered without an image) and `UPLOAD_FAILED`, plus `DEVICE_OFFLINE` from the server.

`image` = `{id, url, width, height, mime_type, size_bytes, method, created_at}`. `url` is a signed URL (`/api/v1/images/{id}/file/?e=&s=`) that works in a plain `<img src>` without credentials and stays the same for 6 to 12 hours, so browsers can cache it. It is absolute, built on `PAB_WEB_PUBLIC_URL` when set, else on the request's host. In pushed events (no request) without `PAB_WEB_PUBLIC_URL` it is a path: resolve it against the API origin. `method` is the capture method the server reports: `download`, `original`, `url-upgrade` or `displayed`, or empty when the PC sent something else.

### Prompt library (day 2)

`GET/POST /prompts/`, `GET/PATCH/DELETE /prompts/{id}/`. `prompt` = `{id, title, text, provider, tags: [string], created_at, updated_at}`; `provider` may be empty (any provider). The list is paginated, most recently updated first, with filters `?search=` (title or text), `?tag=` and `?provider=`. Title and text cannot be blank; text at most 8000 characters; at most 20 tags of 40 characters, trimmed and de-duplicated ignoring case.

### Device-side REST (day 2, device token)

| Method and path | Body | Answer |
|---|---|---|
| `POST /device/generations/` | `{provider, prompt, aspect_ratio?, status, error_code?, error_message?, reply_text?}` | 201 `{id}`: reports a `local` job; `status` must be final |
| `POST /device/generations/{id}/images/` | multipart: `file`, `method` | 201 `image`; 404 if the job is not this device's; 409 if it was cancelled or already has 16 images; 413 over 25 MB |

Images go over HTTP multipart, never as base64 inside WebSocket frames. Maximum 25 MB per image; types `image/png`, `image/jpeg`, `image/webp`, `image/gif`. The type, width and height come from the file's own bytes (the client's file name and content type are ignored), and a SHA-256 is kept.

## Device link: `wss://<host>/ws/device/` (day 1: auth, hello, status, heartbeats; day 2: jobs)

The PAB hub on the user's PC dials out to the dashboard, so no port is opened on the PC. Only the **hub** instance holds the link (peers never connect), so one PC is one connection. JSON text frames, each with `type`.

The server accepts the handshake, then closes at once with a code the client can act on:

| Close code | Meaning | Client should |
|---|---|---|
| 4401 | Missing, unknown or rotated token | Stop retrying until the token is changed |
| 4403 | Device deleted in the dashboard | Stop retrying |
| 4408 | No traffic for 70 s | Reconnect |
| 4409 | Another connection with the same token took over | Stop (another PAB instance owns the link) |

The first frame must be `hello`; anything else first gets an `error` frame. Provider entries with an unknown `state` are stored as `unknown`; an unknown `provider` makes the frame invalid.

### Device -> server

```jsonc
{ "type": "hello", "version": "2.3.0", "protocol": 1, "providers": [{ "provider": "gemini", "state": "ready", "detail": "" }] }
{ "type": "status", "providers": [{ "provider": "chatgpt", "state": "signed_out", "detail": "Sign in to ChatGPT" }] }
{ "type": "pong" }
{ "type": "job.accepted", "job": 42 }
{ "type": "job.progress", "job": 42, "stage": "Gemini is generating" }
{ "type": "job.done", "job": 42, "reply_text": "" }     // after its images were uploaded over REST
{ "type": "job.failed", "job": 42, "code": "TIMEOUT", "message": "..." }
```

### Server -> device

```jsonc
{ "type": "welcome", "device": 7, "protocol": 1 }       // answer to hello
{ "type": "ping" }                                       // every 25 s; no traffic for 70 s means the link is dead
{ "type": "job.submit", "job": 42, "provider": "gemini", "prompt": "...", "aspect_ratio": "4:5" }
{ "type": "job.cancel", "job": 42 }
{ "type": "error", "code": "BAD_FRAME" | "UNKNOWN_JOB", "message": "..." }  // UNKNOWN_JOB: a job frame for a job that is not a web job of this device
```

The device runs a `job.submit` through the same per-provider queue as MCP jobs, uploads each image to `POST /device/generations/{job}/images/` (3 tries on 5xx or 429), then sends `job.done`. Reconnect with backoff 1 s, 2 s, 4 s ... up to 60 s, with jitter. Close code 4401 (bad token) or 4403 (device revoked), or an HTTP 401/403 answer to the upgrade, means stop retrying until the token is changed.

Delivery rules, so the server can resend safely:

- A `job.submit` for a job the device already has is answered again with `job.accepted`, or with the same final frame if it has finished. The server may resend `job.submit` for every `sent` job after each `welcome`.
- Final frames (`job.done`, `job.failed`) that could not be sent are queued on the device and sent after the next `welcome`. The server treats a repeated final frame for a finished job as a no-op.

## Browser events: `wss://<host>/ws/events/?ticket=<ticket>` (day 1: `device.updated`; day 2: `generation.updated`)

Server -> browser only. A bad, used or expired ticket closes with 4401. Get a new ticket for every reconnect.

```jsonc
{ "type": "device.updated", "device": { ...device } }
{ "type": "generation.updated", "generation": { ...generation } }
```

`generation.updated` is sent on every status change and every uploaded image. `job.progress` stages are not forwarded (the dashboard tracks status only).

## Node cloud-link settings (PR #17)

New section `cloud` in `server/src/settings.js`: `cloud.enabled` (default `false`), `cloud.url` (for example `https://pab.example.com`), `cloud.deviceToken`, `cloud.uploadLocalJobs` (default `true`). Env: `PAB_CLOUD_ENABLED`, `PAB_CLOUD_URL`, `PAB_CLOUD_TOKEN`, `PAB_CLOUD_UPLOAD_LOCAL`. With `enabled` false or no token, nothing changes from 2.2.0.
