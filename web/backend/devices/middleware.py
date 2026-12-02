"""Channels middleware that authenticate WebSocket handshakes.

Both put their result in the scope and never reject the handshake themselves, so the
consumer can accept and then close with a specific code the client can act on.
"""

from urllib.parse import parse_qs

from channels.db import database_sync_to_async

from accounts import tickets

from .authentication import authenticate_device, parse_device_header


class DeviceAuthMiddleware:
    """`Authorization: Device <token>` -> scope["device"] (None when missing or invalid)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        header = dict(scope.get("headers") or []).get(b"authorization")
        token = parse_device_header(header)
        device = await database_sync_to_async(authenticate_device)(token) if token else None
        return await self.app({**scope, "device": device}, receive, send)


class TicketAuthMiddleware:
    """`?ticket=<one-time ticket>` -> scope["user"] (None when missing, used or expired)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        query = parse_qs((scope.get("query_string") or b"").decode("latin-1"))
        ticket = (query.get("ticket") or [""])[0]
        user = await database_sync_to_async(tickets.redeem)(ticket) if ticket else None
        return await self.app({**scope, "user": user}, receive, send)
