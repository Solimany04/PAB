"""Signed, expiring image URLs that work in a plain <img src> (no Authorization header).

The expiry is rounded up to a fixed window, so the same image keeps the same URL for a
while and browsers can cache it. A URL is valid for at least PAB_IMAGE_URL_TTL seconds.
"""

import time

from django.conf import settings
from django.core import signing
from django.urls import reverse
from django.utils.crypto import constant_time_compare

_signer = signing.Signer(salt="pab.image-url")


def _signature(image_id: int, expires: int) -> str:
    return _signer.signature(f"{image_id}:{expires}")


def expiry(now: float | None = None) -> int:
    ttl = settings.PAB_IMAGE_URL_TTL
    now = int(now if now is not None else time.time())
    return (now // ttl + 2) * ttl  # end of the next window: between ttl and 2*ttl from now


def signed_path(image_id: int, now: float | None = None) -> str:
    expires = expiry(now)
    path = reverse("image-file", args=[image_id])
    return f"{path}?e={expires}&s={_signature(image_id, expires)}"


def check(image_id: int, expires: str, signature: str, now: float | None = None) -> bool:
    try:
        expires_at = int(expires)
    except (TypeError, ValueError):
        return False
    if expires_at < (now if now is not None else time.time()):
        return False
    return constant_time_compare(_signature(image_id, expires_at), signature or "")
