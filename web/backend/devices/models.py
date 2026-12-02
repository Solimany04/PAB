from datetime import timedelta

from django.conf import settings
from django.db import models
from django.db.models.functions import Lower
from django.utils import timezone

from . import tokens
from .providers import Provider


class Device(models.Model):
    """A PC running PAB, linked to a dashboard account with a device token."""

    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="devices")
    name = models.CharField(max_length=80)
    token_hash = models.CharField(max_length=64, unique=True, editable=False)
    token_prefix = models.CharField(max_length=tokens.PREFIX_LENGTH, editable=False)
    created_at = models.DateTimeField(auto_now_add=True)
    last_seen_at = models.DateTimeField(null=True, blank=True)
    client_version = models.CharField(max_length=32, blank=True)
    # Channels channel name of the live device link, empty when not connected.
    channel_name = models.CharField(max_length=255, blank=True, editable=False)

    class Meta:
        ordering = ["name", "id"]
        constraints = [
            models.UniqueConstraint("owner", Lower("name"), name="devices_device_owner_name_ci_unique"),
        ]

    def __str__(self) -> str:
        return f"{self.name} ({self.owner})"

    @classmethod
    def create_with_token(cls, owner, name: str) -> tuple["Device", str]:
        """Create a device and return it with its clear-text token (shown to the user once)."""
        device = cls(owner=owner, name=name)
        token = device.set_token()
        device.save()
        return device, token

    def set_token(self) -> str:
        token = tokens.generate_token()
        self.token_hash = tokens.hash_token(token)
        self.token_prefix = token[: tokens.PREFIX_LENGTH]
        return token

    @classmethod
    def from_token(cls, token: str) -> "Device | None":
        if not token or not tokens.looks_like_token(token):
            return None
        return (
            cls.objects.select_related("owner")
            .filter(token_hash=tokens.hash_token(token), owner__is_active=True)
            .first()
        )

    @property
    def online(self) -> bool:
        if not self.channel_name or not self.last_seen_at:
            return False
        grace = timedelta(seconds=settings.PAB_DEVICE_ONLINE_GRACE)
        return timezone.now() - self.last_seen_at <= grace


class ProviderStatus(models.Model):
    """Last state a device reported for one provider tab."""

    class State(models.TextChoices):
        READY = "ready", "Ready"
        SIGNED_OUT = "signed_out", "Signed out"
        NO_TAB = "no_tab", "No tab open"
        BUSY = "busy", "Busy"
        ERROR = "error", "Error"
        UNKNOWN = "unknown", "Unknown"

    device = models.ForeignKey(Device, on_delete=models.CASCADE, related_name="provider_statuses")
    provider = models.CharField(max_length=16, choices=Provider.choices)
    state = models.CharField(max_length=16, choices=State.choices, default=State.UNKNOWN)
    detail = models.CharField(max_length=255, blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["provider"]
        constraints = [
            models.UniqueConstraint(fields=["device", "provider"], name="devices_providerstatus_unique"),
        ]

    def __str__(self) -> str:
        return f"{self.device_id}:{self.provider}={self.state}"
