"""One-time tickets that let a browser open the events WebSocket.

Browsers cannot set headers on a WebSocket, and putting the long-lived API token in a URL
would leak it into logs. So the browser asks for a ticket over REST (with its token) and
passes it as `?ticket=`. A ticket is signed, expires after PAB_WS_TICKET_TTL seconds, and
is accepted once (its nonce is remembered in the cache until it expires).
"""

import secrets

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core import signing
from django.core.cache import cache

_SALT = "pab.ws-ticket"
_signer = signing.TimestampSigner(salt=_SALT)


def issue(user) -> str:
    return _signer.sign_object({"u": user.pk, "n": secrets.token_urlsafe(12)})


def redeem(ticket: str):
    """Return the active user for a valid, unused ticket, else None."""
    ttl = settings.PAB_WS_TICKET_TTL
    try:
        data = _signer.unsign_object(ticket, max_age=ttl)
    except (signing.BadSignature, TypeError, ValueError):
        return None
    # cache.add is atomic: only the first redeemer of a nonce wins.
    if not cache.add(f"{_SALT}:{data.get('n')}", 1, timeout=ttl + 5):
        return None
    return get_user_model().objects.filter(pk=data.get("u"), is_active=True).first()
