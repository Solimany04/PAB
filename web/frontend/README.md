# PAB Dashboard frontend (`web/frontend`)

Next.js (App Router, TypeScript) UI for the PAB Dashboard: sign in, link the PCs that run PAB, see every generated image, send a prompt to your own PC, and keep a prompt library. It talks to the Django API in [`web/backend`](../backend) using the contract in [`docs/DASHBOARD.md`](../../docs/DASHBOARD.md).

Images are still made only on your PC with your own accounts. The dashboard never touches provider sites.

## Run it

Needs Node.js 20.9+.

```sh
cd web/frontend
npm install
npm run dev:mock        # no backend needed: everything runs on sample data in the browser
```

Against the backend (see [`web/README.md`](../README.md); start it with `PAB_WEB_CORS_ORIGINS=http://localhost:3000`):

```sh
cp .env.example .env.local   # NEXT_PUBLIC_PAB_API_URL=http://localhost:8000/api/v1
npm run dev                  # http://localhost:3000
```

| Script | What |
|---|---|
| `npm run dev` / `dev:mock` | Dev server, with the backend or fully mocked |
| `npm run build` / `build:mock` | Production build (`npm start` serves it) |
| `npm test` | Unit tests (Vitest) |
| `npm run typecheck` | `tsc --noEmit` |

## Settings

Both are read at build time.

| Variable | Default | Notes |
|---|---|---|
| `NEXT_PUBLIC_PAB_API_URL` | `http://localhost:8000/api/v1` | REST base. The events WebSocket is derived from it (`ws(s)://<host>/ws/events/`). |
| `NEXT_PUBLIC_PAB_MOCK` | `none` | `all` is the demo mode: everything runs on the in-browser mock, no backend needed (`npm run dev:mock`). |

## Pages

| Path | What |
|---|---|
| `/login`, `/register` | Token sign-in (username or email). `?next=` only accepts same-site paths. |
| `/devices` | Add a device (token shown once, with setup steps), rename, rotate token, remove. Online state and per-provider status, live over `/ws/events/` with polling as a fallback. |
| `/gallery` | History and gallery with filters (provider, status, device, source, search) kept in the URL, 25 per page. Jobs update live from `generation.updated` events; a job not on the page (for example one Claude ran on the PC) reloads the list. Slow polling is the fallback. |
| `/gallery/[id]` | Full-size image(s) with pixel size and capture method, prompt, reply, timings, errors; cancel (a 409 just shows the final state), delete, reuse the prompt. Live over events. Jobs of a removed device show "Removed device". |
| `/submit` | Send a prompt to a device: provider (with its state on that PC), aspect ratio, optional saved prompt. Warns when the PC is offline or the provider is signed out. |
| `/prompts` | Prompt library: create, edit, delete, search, filter by tag, "Use" opens the submit form. |
| `/account` | Display name, email, password change (the API replaces the token). |

## Layout

| Path | Holds |
|---|---|
| `src/lib/api/` | The only module that talks to the API. `client.ts` is the interface, `http.ts` the real client, `mock.ts` an in-browser mock with the same shapes and rules (scoping, validation, pagination, job progress) for the demo mode, `index.ts` picks one. |
| `src/lib/auth.tsx` | Session context: token in `localStorage`, `me` on load, sign-out on any 401. |
| `src/lib/events.ts` | `/ws/events/` client: one-time ticket, reconnect with backoff (1 s to 60 s, jitter). Image URLs in pushed events can be paths; they are resolved against the API origin. |
| `src/components/` | App shell, auth form, small UI kit (native `<dialog>`, form fields with ARIA errors). |
| `src/app/` | Pages. `(app)/` is the signed-in area. |
| `test/` | Vitest suites for the HTTP client, the mock, error parsing and helpers. |

## Notes

- Pages render on the client: the API token lives in the browser, and the backend is a separate origin (CORS, no cookies).
- The demo mock keeps its data in `localStorage` (`pab.mock.v1`).
- Mock jobs start `sent` on an online device and move to `running` and `succeeded` over about 6 seconds; on an offline device they stay `queued`, as on the real backend.
- The prompt library loads every page from the API and filters on the client, so search and tag filters are instant.
