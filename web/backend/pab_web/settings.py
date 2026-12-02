"""Django settings for the PAB Dashboard backend.

Everything that differs between machines comes from environment variables (PAB_WEB_*,
DATABASE_URL, REDIS_URL). A `.env` file next to manage.py is read for local development;
real environment variables win over it.
"""

import os
from pathlib import Path

import dj_database_url
from django.core.exceptions import ImproperlyConfigured

BASE_DIR = Path(__file__).resolve().parent.parent


def _load_dotenv(path: Path) -> None:
    """Minimal .env reader: KEY=VALUE lines, # comments, no interpolation."""
    if not path.is_file():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip("'\""))


_load_dotenv(BASE_DIR / ".env")


def env(name: str, default: str = "") -> str:
    return os.environ.get(name, default)


def env_bool(name: str, default: bool = False) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def env_list(name: str, default: str = "") -> list[str]:
    return [item.strip() for item in env(name, default).split(",") if item.strip()]


DEBUG = env_bool("PAB_WEB_DEBUG", False)

SECRET_KEY = env("PAB_WEB_SECRET_KEY")
if not SECRET_KEY:
    if not DEBUG:
        raise ImproperlyConfigured("Set PAB_WEB_SECRET_KEY (or PAB_WEB_DEBUG=1 for development).")
    SECRET_KEY = "dev-only-insecure-key"

ALLOWED_HOSTS = env_list("PAB_WEB_ALLOWED_HOSTS", "localhost,127.0.0.1")
CSRF_TRUSTED_ORIGINS = env_list("PAB_WEB_CSRF_ORIGINS")

INSTALLED_APPS = [
    "daphne",  # first, so `runserver` serves ASGI (HTTP and WebSocket)
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "corsheaders",
    "rest_framework",
    "rest_framework.authtoken",
    "channels",
    "accounts",
    "devices",
    "generations",
    "prompts",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    "corsheaders.middleware.CorsMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "pab_web.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

ASGI_APPLICATION = "pab_web.asgi.application"

# PostgreSQL only (D-NN: the dashboard targets the CV stack; SQLite is not supported).
DATABASES = {
    "default": dj_database_url.parse(
        env("DATABASE_URL", "postgres://pab:pab@127.0.0.1:5432/pab"),
        conn_max_age=60,
        conn_health_checks=True,
    )
}
if DATABASES["default"]["ENGINE"] != "django.db.backends.postgresql":
    raise ImproperlyConfigured("DATABASE_URL must point to PostgreSQL.")

REDIS_URL = env("REDIS_URL")
CHANNEL_LAYERS = {
    "default": (
        {"BACKEND": "channels_redis.core.RedisChannelLayer", "CONFIG": {"hosts": [REDIS_URL]}}
        if REDIS_URL
        else {"BACKEND": "channels.layers.InMemoryChannelLayer"}
    )
}

# One-time WebSocket tickets are tracked in the cache. Use Redis when several processes serve.
CACHES = {
    "default": (
        {"BACKEND": "django.core.cache.backends.redis.RedisCache", "LOCATION": REDIS_URL}
        if REDIS_URL
        else {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}
    )
}

AUTH_USER_MODEL = "accounts.User"

AUTH_PASSWORD_VALIDATORS = [
    {"NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator"},
    {"NAME": "django.contrib.auth.password_validation.MinimumLengthValidator"},
    {"NAME": "django.contrib.auth.password_validation.CommonPasswordValidator"},
    {"NAME": "django.contrib.auth.password_validation.NumericPasswordValidator"},
]

REST_FRAMEWORK = {
    "DEFAULT_AUTHENTICATION_CLASSES": [
        "rest_framework.authentication.TokenAuthentication",
    ],
    "DEFAULT_PERMISSION_CLASSES": ["rest_framework.permissions.IsAuthenticated"],
    "DEFAULT_PAGINATION_CLASS": "rest_framework.pagination.PageNumberPagination",
    "PAGE_SIZE": 25,
    "DEFAULT_THROTTLE_RATES": {
        "login": env("PAB_WEB_LOGIN_RATE", "10/min"),
        "register": env("PAB_WEB_REGISTER_RATE", "5/hour"),
    },
}

CORS_ALLOWED_ORIGINS = env_list("PAB_WEB_CORS_ORIGINS")
CORS_ALLOW_CREDENTIALS = False  # token auth, no cookies cross-origin

LANGUAGE_CODE = "en-us"
TIME_ZONE = "UTC"
USE_I18N = True
USE_TZ = True

STATIC_URL = "static/"
STATIC_ROOT = Path(env("PAB_WEB_STATIC_ROOT", str(BASE_DIR / "staticfiles")))
MEDIA_URL = "media/"
MEDIA_ROOT = Path(env("PAB_WEB_MEDIA_ROOT", str(BASE_DIR / "media")))

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

# PAB-specific limits (see docs/DASHBOARD.md).
PAB_WS_TICKET_TTL = 60  # seconds
PAB_MAX_IMAGE_BYTES = 25 * 1024 * 1024
PAB_DEVICE_PING_INTERVAL = 25  # seconds
PAB_DEVICE_ONLINE_GRACE = 70  # seconds without traffic before a device counts as offline

if not DEBUG:
    SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")  # behind Cloudflare Tunnel
    SESSION_COOKIE_SECURE = True
    CSRF_COOKIE_SECURE = True

LOGGING = {
    "version": 1,
    "disable_existing_loggers": False,
    "handlers": {"console": {"class": "logging.StreamHandler"}},
    "root": {"handlers": ["console"], "level": env("PAB_WEB_LOG_LEVEL", "INFO")},
    # 4xx answers are normal API traffic, not warnings.
    "loggers": {"django.request": {"level": "ERROR"}},
}

# Public origin of the API (https://pab.example.com behind the tunnel). Image URLs are built
# on it; without it they use the request's host, or stay relative in pushed events.
PAB_WEB_PUBLIC_URL = env("PAB_WEB_PUBLIC_URL")
PAB_IMAGE_URL_TTL = 6 * 3600  # signed image URLs live 6 to 12 hours
PAB_MAX_IMAGES_PER_GENERATION = 16
PAB_JOB_OFFLINE_TIMEOUT = 10 * 60  # a web job whose device stays offline this long fails with DEVICE_OFFLINE
