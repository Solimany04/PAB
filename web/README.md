# PAB Dashboard (`web/`)

Optional hosted web layer for PAB: accounts, a history and gallery of generated images, sending a prompt from the web to your own PC, device and provider status, and a prompt library. Images are still made only on the user's PC with the user's own accounts.

PAB works without any of this. The cloud link in the Node server is off unless configured.

The contract between the backend, the frontend and the Node cloud link is [docs/DASHBOARD.md](../docs/DASHBOARD.md).

| Folder | What | Stack |
|---|---|---|
| `backend/` | REST API, WebSocket device link, admin | Django 5.2, Django REST Framework, Channels 4 (Daphne), PostgreSQL |
| `frontend/` | Dashboard UI (separate PR) | Next.js |

## Backend

### Run it

Needs Python 3.12+ and PostgreSQL 14+.

```sh
docker compose -f web/docker-compose.yml up -d postgres   # or use your own PostgreSQL
cd web/backend
python -m venv .venv && . .venv/bin/activate              # Windows: .venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env                                      # then edit if needed
python manage.py migrate
python manage.py createsuperuser                          # optional, for /admin/
python manage.py runserver                                # HTTP and WebSocket on :8000
```

### Test it

```sh
cd web/backend
python manage.py test        # needs the PostgreSQL above; creates and drops test_pab
```

### Layout

| App | Holds |
|---|---|
| `pab_web/` | Settings (all from env vars), URLs, ASGI routing |
| `accounts/` | Custom `User` (unique email, display name), register/login/logout/me/password, one-time WebSocket tickets |
| `devices/` | `Device` (hashed device token), `ProviderStatus`, device token auth, the `/ws/device/` link and `/ws/events/` consumers |
| `generations/` | `Generation` (a job, `web` or `local`) and `GeneratedImage` (file on disk, size, capture method); history API, device uploads, signed image URLs, job dispatch to the PC (`dispatch.py`) |
| `prompts/` | `Prompt` library and its API |

### Settings

| Variable | Default | Notes |
|---|---|---|
| `PAB_WEB_DEBUG` | off | `1` for development |
| `PAB_WEB_SECRET_KEY` | none | Required unless debug is on |
| `PAB_WEB_ALLOWED_HOSTS` | `localhost,127.0.0.1` | Comma-separated |
| `DATABASE_URL` | `postgres://pab:pab@127.0.0.1:5432/pab` | PostgreSQL only |
| `REDIS_URL` | none | Channels layer and cache across processes; in-memory without it |
| `PAB_WEB_CORS_ORIGINS` | none | For example `http://localhost:3000` for the Next.js dev server |
| `PAB_WEB_CSRF_ORIGINS` | none | For the admin behind a tunnel, for example `https://pab.example.com` |
| `PAB_WEB_MEDIA_ROOT` | `web/backend/media` | Where uploaded images are kept |
| `PAB_WEB_PUBLIC_URL` | none | Public origin, for example `https://pab.example.com`; image URLs are built on it |

### Security notes

- User API: DRF token in `Authorization: Token`. Device link: `Authorization: Device <token>`; only a SHA-256 hash of a device token is stored. The two kinds of token are not interchangeable.
- Browsers open `/ws/events/` with a one-time ticket that expires in 60 s, so the API token never appears in a URL.
- Every object is scoped to its owner; another user's object answers 404.
- Images are served only through signed URLs; their type and size come from the file's bytes, never from the client.
- Login and registration are rate limited.
