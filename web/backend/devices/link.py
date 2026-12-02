"""Helpers shared by REST views and the WebSocket consumers: close codes and channel-layer messages."""

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer

PROTOCOL = 1

# WebSocket close codes for the device link (see docs/DASHBOARD.md).
CLOSE_BAD_TOKEN = 4401  # missing, unknown or rotated token: stop retrying until the token changes
CLOSE_REVOKED = 4403  # the device was deleted in the dashboard: stop retrying
CLOSE_REPLACED = 4409  # another connection with the same token took over
CLOSE_TIMEOUT = 4408  # no traffic for PAB_DEVICE_ONLINE_GRACE seconds
CLOSE_TOKEN_ROTATED = CLOSE_BAD_TOKEN


def user_group(user_id: int) -> str:
    """Channels group of one user's browser event sockets."""
    return f"user.{user_id}"


def disconnect(device, code: int) -> None:
    """Ask the live link of a device (if any) to close with `code`. Safe to call from sync code."""
    if device.channel_name:
        async_to_sync(get_channel_layer().send)(device.channel_name, {"type": "link.close", "code": code})


def broadcast_device(device) -> None:
    """Send the device's current state to its owner's open dashboards. Sync code only."""
    from .serializers import DeviceSerializer

    payload = {"type": "device.updated", "device": DeviceSerializer(device).data}
    async_to_sync(get_channel_layer().group_send)(user_group(device.owner_id), {"type": "event", "event": payload})
