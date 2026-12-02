from django.conf import settings
from django.db import models

from devices.providers import Provider


class Prompt(models.Model):
    """A saved prompt in the user's library."""

    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="prompts")
    title = models.CharField(max_length=120)
    text = models.TextField()
    provider = models.CharField(max_length=16, choices=Provider.choices, blank=True)
    tags = models.JSONField(default=list, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-updated_at", "-id"]
        indexes = [models.Index(fields=["owner", "-updated_at"], name="prompt_owner_updated_idx")]

    def __str__(self) -> str:
        return self.title
