"""`Authorization: Device <token>` for the PAB server on the user's PC (REST and WebSocket)."""

from django.utils import timezone
from rest_framework import authentication, exceptions

from .models import Device

KEYWORD = "Device"


def parse_device_header(value: str | bytes | None) -> str | None:
    if not value:
        return None
    if isinstance(value, bytes):
        value = value.decode("latin-1")
    parts = value.split()
    if len(parts) != 2 or parts[0] != KEYWORD:
        return None
    return parts[1]


def authenticate_device(token: str | None) -> Device | None:
    """Return the active device for a token and record that it was seen."""
    device = Device.from_token(token or "")
    if device is not None:
        device.last_seen_at = timezone.now()
        Device.objects.filter(pk=device.pk).update(last_seen_at=device.last_seen_at)
    return device


class DeviceTokenAuthentication(authentication.BaseAuthentication):
    """Sets request.user to the device owner and request.auth to the Device."""

    def authenticate(self, request):
        header = request.META.get("HTTP_AUTHORIZATION", "")
        if not header.startswith(KEYWORD + " "):
            return None
        token = parse_device_header(header)
        device = authenticate_device(token)
        if device is None:
            raise exceptions.AuthenticationFailed("Invalid or revoked device token.")
        return device.owner, device

    def authenticate_header(self, request):
        return KEYWORD


class IsDevice:
    """Permission: the request was authenticated with a device token."""

    def has_permission(self, request, view):
        return isinstance(request.auth, Device)

    def has_object_permission(self, request, view, obj):
        return True
