import uuid
from pathlib import PurePosixPath

from django.conf import settings
from django.db import models, transaction
from django.db.models.signals import post_delete
from django.dispatch import receiver

from devices.models import Device
from devices.providers import Provider


class Generation(models.Model):
    """One image job: sent from the dashboard (`web`) or run from Claude on the PC and reported (`local`)."""

    class Source(models.TextChoices):
        WEB = "web", "Dashboard"
        LOCAL = "local", "Claude on the PC"

    class Status(models.TextChoices):
        QUEUED = "queued", "Queued"
        SENT = "sent", "Sent to device"
        RUNNING = "running", "Running"
        SUCCEEDED = "succeeded", "Succeeded"
        FAILED = "failed", "Failed"
        CANCELLED = "cancelled", "Cancelled"

    FINAL_STATUSES = frozenset({Status.SUCCEEDED, Status.FAILED, Status.CANCELLED})

    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="generations")
    device = models.ForeignKey(Device, on_delete=models.SET_NULL, null=True, blank=True, related_name="generations")
    provider = models.CharField(max_length=16, choices=Provider.choices)
    prompt = models.TextField()
    aspect_ratio = models.CharField(max_length=16, blank=True)
    prompt_template = models.ForeignKey(
        "prompts.Prompt", on_delete=models.SET_NULL, null=True, blank=True, related_name="generations"
    )
    source = models.CharField(max_length=8, choices=Source.choices, default=Source.WEB)
    status = models.CharField(max_length=16, choices=Status.choices, default=Status.QUEUED)
    error_code = models.CharField(max_length=32, blank=True)
    error_message = models.TextField(blank=True)
    reply_text = models.TextField(blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    started_at = models.DateTimeField(null=True, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["-created_at", "-id"]
        indexes = [
            models.Index(fields=["owner", "-created_at"], name="gen_owner_created_idx"),
            models.Index(fields=["device", "status"], name="gen_device_status_idx"),
        ]

    def __str__(self) -> str:
        return f"#{self.pk} {self.provider} {self.status}"

    @property
    def is_final(self) -> bool:
        return self.status in self.FINAL_STATUSES


def image_upload_to(instance: "GeneratedImage", filename: str) -> str:
    """generations/<owner id>/<yyyy>/<mm>/<uuid>.<ext>; the client's file name is never used."""
    ext = PurePosixPath(filename).suffix.lower()[:6] or ".bin"
    created = instance.generation.created_at
    return f"generations/{instance.generation.owner_id}/{created:%Y/%m}/{uuid.uuid4().hex}{ext}"


class GeneratedImage(models.Model):
    class Method(models.TextChoices):
        DOWNLOAD = "download", "Site download"
        ORIGINAL = "original", "Original file"
        URL_UPGRADE = "url-upgrade", "Upgraded URL"
        DISPLAYED = "displayed", "Displayed copy"

    generation = models.ForeignKey(Generation, on_delete=models.CASCADE, related_name="images")
    file = models.FileField(upload_to=image_upload_to, max_length=255)
    mime_type = models.CharField(max_length=32)
    width = models.PositiveIntegerField(null=True, blank=True)
    height = models.PositiveIntegerField(null=True, blank=True)
    size_bytes = models.PositiveBigIntegerField(default=0)
    sha256 = models.CharField(max_length=64, blank=True)
    method = models.CharField(max_length=16, choices=Method.choices, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["generation_id", "id"]

    def __str__(self) -> str:
        return f"image {self.pk} of generation {self.generation_id}"


@receiver(post_delete, sender=GeneratedImage)
def _delete_image_file(sender, instance: GeneratedImage, **kwargs) -> None:
    """Remove the file once the delete commits, including bulk and cascade deletes."""
    storage, name = instance.file.storage, instance.file.name
    if name:
        transaction.on_commit(lambda: storage.delete(name))
