"""Web jobs: sending them to the user's PC and recording what the PC reports back.

All functions are synchronous (call them through database_sync_to_async from consumers).
State changes are conditional UPDATEs, so a late or repeated frame never moves a finished
job: once `succeeded`, `failed` or `cancelled`, a generation stays that way.

    queued --(device online: job.submit)--> sent --(job.accepted)--> running
    running --(job.done)--> succeeded | failed (NO_IMAGE when nothing was uploaded)
    any open state --(job.failed)--> failed
    any open state --(user cancels)--> cancelled (+ job.cancel to the device)
    any open state --(device offline PAB_JOB_OFFLINE_TIMEOUT s)--> failed (DEVICE_OFFLINE)
"""

import logging
from datetime import timedelta

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from django.conf import settings
from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from devices.models import Device

from .events import broadcast_generation
from .models import Generation

log = logging.getLogger(__name__)

Status = Generation.Status
OPEN = [Status.QUEUED, Status.SENT, Status.RUNNING]
MAX_ERROR_MESSAGE = 4000


class UnknownJob(LookupError):
    """The job id is not a web job of this device."""


def submit_frame(generation: Generation) -> dict:
    return {
        "type": "job.submit",
        "job": generation.pk,
        "provider": generation.provider,
        "prompt": generation.prompt,
        "aspect_ratio": generation.aspect_ratio,
    }


def _send(channel_name: str, frame: dict) -> None:
    # The consumer method `job_frame` forwards `frame` to the device as is.
    async_to_sync(get_channel_layer().send)(channel_name, {"type": "job.frame", "frame": frame})


def dispatch(generation_id: int) -> None:
    """Send a queued web job to its device if the device is connected; otherwise it waits for `hello`."""
    generation = Generation.objects.select_related("device").filter(pk=generation_id).first()
    if generation is None or generation.status != Status.QUEUED or generation.device is None:
        return
    device = generation.device
    if not device.online:
        return
    if Generation.objects.filter(pk=generation.pk, status=Status.QUEUED).update(status=Status.SENT):
        _send(device.channel_name, submit_frame(generation))
        broadcast_generation(generation)


def frames_after_welcome(device_id: int) -> list[dict]:
    """job.submit for every open web job of a device that just said hello.

    Queued jobs move to `sent`. Jobs already `sent` or `running` are sent again: the device
    answers with job.accepted, or with the final frame if it finished while the link was down.
    """
    with transaction.atomic():
        jobs = list(
            Generation.objects.select_for_update()
            .filter(device_id=device_id, source=Generation.Source.WEB, status__in=OPEN)
            .order_by("created_at", "id")
        )
        queued = [g.pk for g in jobs if g.status == Status.QUEUED]
        Generation.objects.filter(pk__in=queued).update(status=Status.SENT)
    for generation in jobs:
        if generation.pk in queued:
            generation.status = Status.SENT
            broadcast_generation(generation)
    return [submit_frame(g) for g in jobs]


def _job_for(device_id: int, job_id) -> Generation:
    if not isinstance(job_id, int) or isinstance(job_id, bool):
        raise UnknownJob(job_id)
    generation = Generation.objects.filter(pk=job_id, device_id=device_id, source=Generation.Source.WEB).first()
    if generation is None:
        raise UnknownJob(job_id)
    return generation


def _transition(generation: Generation, allowed, **fields) -> bool:
    changed = Generation.objects.filter(pk=generation.pk, status__in=allowed).update(**fields)
    if changed:
        broadcast_generation(generation)
    return bool(changed)


def on_accepted(device_id: int, job_id) -> None:
    generation = _job_for(device_id, job_id)
    _transition(generation, [Status.QUEUED, Status.SENT], status=Status.RUNNING, started_at=timezone.now())


def on_done(device_id: int, job_id, reply_text: str = "") -> None:
    generation = _job_for(device_id, job_id)
    now = timezone.now()
    reply_text = str(reply_text or "")[:20000]
    if generation.images.exists():
        fields = {"status": Status.SUCCEEDED}
    else:
        fields = {
            "status": Status.FAILED,
            "error_code": "NO_IMAGE",
            "error_message": "The device reported success but uploaded no image.",
        }
    _transition(
        generation,
        OPEN,
        reply_text=reply_text,
        finished_at=now,
        started_at=generation.started_at or now,
        **fields,
    )


def on_failed(device_id: int, job_id, code="", message="") -> None:
    generation = _job_for(device_id, job_id)
    _transition(
        generation,
        OPEN,
        status=Status.FAILED,
        error_code=str(code or "EXT_ERROR")[:32],
        error_message=str(message or "")[:MAX_ERROR_MESSAGE],
        finished_at=timezone.now(),
    )


def cancel(generation: Generation) -> bool:
    """Cancel an open job. Returns False when it had already finished."""
    sent_to = generation.device.channel_name if generation.device and generation.status != Status.QUEUED else ""
    if not _transition(generation, OPEN, status=Status.CANCELLED, finished_at=timezone.now()):
        return False
    if sent_to:
        _send(sent_to, {"type": "job.cancel", "job": generation.pk})
    return True


def expire_offline(owner_id: int) -> int:
    """Fail open web jobs whose device has been offline too long (or was deleted).

    Runs lazily when the user reads their generations, so no scheduler is needed.
    """
    now = timezone.now()
    cutoff = now - timedelta(seconds=settings.PAB_JOB_OFFLINE_TIMEOUT)
    online_cutoff = now - timedelta(seconds=settings.PAB_DEVICE_ONLINE_GRACE)
    candidates = Generation.objects.filter(owner_id=owner_id, source=Generation.Source.WEB, status__in=OPEN)
    # Offline = no live link, or a link that has been silent past the grace period.
    offline_devices = Device.objects.filter(owner_id=owner_id).filter(
        Q(channel_name="") | Q(last_seen_at__lt=online_cutoff)
    )
    stale = candidates.filter(
        Q(device__isnull=True, created_at__lt=cutoff)
        | Q(
            device__in=offline_devices,
            created_at__lt=cutoff,
        )
        & (Q(device__last_seen_at__isnull=True) | Q(device__last_seen_at__lt=cutoff))
    )
    expired = list(stale.values_list("pk", flat=True))
    if not expired:
        return 0
    Generation.objects.filter(pk__in=expired, status__in=OPEN).update(
        status=Status.FAILED,
        error_code="DEVICE_OFFLINE",
        error_message="The PC was offline, so the job could not run. Start PAB on the PC and try again.",
        finished_at=now,
    )
    for generation in Generation.objects.filter(pk__in=expired):
        broadcast_generation(generation)
    log.info("expired %d web jobs of user %s (device offline)", len(expired), owner_id)
    return len(expired)
