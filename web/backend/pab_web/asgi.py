"""ASGI entry point: Django for HTTP, Channels for the WebSocket routes in devices/routing.py."""

import os

from django.core.asgi import get_asgi_application

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "pab_web.settings")
django_asgi_app = get_asgi_application()  # before importing code that touches models

from channels.routing import ProtocolTypeRouter, URLRouter  # noqa: E402

from devices.routing import websocket_urlpatterns  # noqa: E402

# No AllowedHostsOriginValidator: the device link comes from a Node process without an
# Origin header, and every WebSocket route authenticates with a token or one-time ticket.
application = ProtocolTypeRouter(
    {
        "http": django_asgi_app,
        "websocket": URLRouter(websocket_urlpatterns),
    }
)
