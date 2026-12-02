"""WebSocket consumers: the device link (PAB on the user's PC) and browser events."""

import asyncio
import logging

from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncJsonWebsocketConsumer
from django.conf import settings
from django.db import transaction
from django.utils import timezone

from generations import dispatch

from . import link
from .models import Device, ProviderStatus
from .providers import Provider

log = logging.getLogger(__name__)

PROVIDER_IDS = set(Provider.values)
STATES = set(ProviderStatus.State.values)
JOB_FRAMES = {"job.accepted", "job.progress", "job.done", "job.failed"}


class FrameError(ValueError):
    pass


def clean_provider_statuses(items) -> list[dict]:
    """Validate the `providers` list of a hello or status frame."""
    if not isinstance(items, list) or len(items) > len(PROVIDER_IDS):
        raise FrameError("providers must be a list of provider states")
    cleaned = {}
    for item in items:
        if not isinstance(item, dict) or item.get("provider") not in PROVIDER_IDS:
            raise FrameError("unknown provider in providers")
        state = item.get("state")
        cleaned[item["provider"]] = {
            "provider": item["provider"],
            "state": state if state in STATES else ProviderStatus.State.UNKNOWN,
            "detail": str(item.get("detail") or "")[:255],
        }
    return list(cleaned.values())


class DeviceConsumer(AsyncJsonWebsocketConsumer):
    """One live link per device. Day 1: auth, hello/welcome, provider status, heartbeats."""

    device: Device | None = None
    greeted = False

    async def connect(self):
        device = self.scope.get("device")
        await self.accept()
        if device is None:
            await self.close(code=link.CLOSE_BAD_TOKEN)
            return
        self.device = device
        self.last_traffic = asyncio.get_running_loop().time()
        previous = await self._claim_link()
        if previous and previous != self.channel_name:
            await self.channel_layer.send(previous, {"type": "link.close", "code": link.CLOSE_REPLACED})
        self.heartbeat = asyncio.create_task(self._heartbeat())
        log.info("device %s connected", device.pk)

    async def disconnect(self, code):
        task = getattr(self, "heartbeat", None)
        if task:
            task.cancel()
        if self.device is not None:
            await self._release_link()
            log.info("device %s disconnected (%s)", self.device.pk, code)

    async def receive_json(self, content, **kwargs):
        self.last_traffic = asyncio.get_running_loop().time()
        if not isinstance(content, dict) or not isinstance(content.get("type"), str):
            await self._error("BAD_FRAME", "Each frame must be a JSON object with a string 'type'.")
            return
        kind = content["type"]
        try:
            if kind == "hello":
                await self._on_hello(content)
            elif not self.greeted:
                raise FrameError("Send 'hello' first.")
            elif kind == "status":
                await self._save_status(clean_provider_statuses(content.get("providers")))
            elif kind == "pong":
                await self._touch()
            elif kind in JOB_FRAMES:
                await self._on_job_frame(kind, content)
            else:
                raise FrameError(f"Unknown frame type '{kind}'.")
        except FrameError as exc:
            await self._error("BAD_FRAME", str(exc))

    async def decode_json(self, text_data):
        try:
            return await super().decode_json(text_data)
        except ValueError:
            return None

    # Channel-layer handlers

    async def link_close(self, message):
        await self.close(code=message["code"])

    async def job_frame(self, message):
        """job.submit / job.cancel from a REST view (generations.dispatch), forwarded to the PC."""
        await self.send_json(message["frame"])

    # Frames

    async def _on_hello(self, content):
        version = str(content.get("version") or "")[:32]
        statuses = clean_provider_statuses(content.get("providers") or [])
        await self._save_hello(version, statuses)
        self.greeted = True
        await self.send_json({"type": "welcome", "device": self.device.pk, "protocol": link.PROTOCOL})
        # Open web jobs: new ones start now; ones sent before a reconnect are asked about again.
        for frame in await database_sync_to_async(dispatch.frames_after_welcome)(self.device.pk):
            await self.send_json(frame)

    async def _on_job_frame(self, kind, content):
        job = content.get("job")
        try:
            if kind == "job.accepted":
                await database_sync_to_async(dispatch.on_accepted)(self.device.pk, job)
            elif kind == "job.done":
                await database_sync_to_async(dispatch.on_done)(self.device.pk, job, content.get("reply_text"))
            elif kind == "job.failed":
                await database_sync_to_async(dispatch.on_failed)(
                    self.device.pk, job, content.get("code"), content.get("message")
                )
            # job.progress: the stage is shown on the PC; the dashboard only tracks status for now.
        except dispatch.UnknownJob:
            await self._error("UNKNOWN_JOB", f"Job {job!r} is not a dashboard job of this device.")

    async def _error(self, code, message):
        await self.send_json({"type": "error", "code": code, "message": message})

    async def _heartbeat(self):
        interval = settings.PAB_DEVICE_PING_INTERVAL
        grace = settings.PAB_DEVICE_ONLINE_GRACE
        loop = asyncio.get_running_loop()
        try:
            while True:
                await asyncio.sleep(interval)
                if loop.time() - self.last_traffic > grace:
                    await self.close(code=link.CLOSE_TIMEOUT)
                    return
                await self.send_json({"type": "ping"})
        except asyncio.CancelledError:
            pass

    # Database

    @database_sync_to_async
    def _claim_link(self) -> str:
        with transaction.atomic():
            device = Device.objects.select_for_update().get(pk=self.device.pk)
            previous = device.channel_name
            device.channel_name = self.channel_name
            device.last_seen_at = timezone.now()
            device.save(update_fields=["channel_name", "last_seen_at"])
        link.broadcast_device(device)
        return previous

    @database_sync_to_async
    def _release_link(self) -> None:
        released = Device.objects.filter(pk=self.device.pk, channel_name=self.channel_name).update(channel_name="")
        if released:
            device = Device.objects.filter(pk=self.device.pk).first()
            if device:
                link.broadcast_device(device)

    @database_sync_to_async
    def _touch(self) -> None:
        Device.objects.filter(pk=self.device.pk).update(last_seen_at=timezone.now())

    @database_sync_to_async
    def _save_hello(self, version: str, statuses: list[dict]) -> None:
        Device.objects.filter(pk=self.device.pk).update(client_version=version, last_seen_at=timezone.now())
        self._upsert_statuses(statuses)

    @database_sync_to_async
    def _save_status(self, statuses: list[dict]) -> None:
        Device.objects.filter(pk=self.device.pk).update(last_seen_at=timezone.now())
        self._upsert_statuses(statuses)

    def _upsert_statuses(self, statuses: list[dict]) -> None:
        for item in statuses:
            ProviderStatus.objects.update_or_create(
                device_id=self.device.pk,
                provider=item["provider"],
                defaults={"state": item["state"], "detail": item["detail"]},
            )
        device = Device.objects.prefetch_related("provider_statuses").get(pk=self.device.pk)
        link.broadcast_device(device)


class EventsConsumer(AsyncJsonWebsocketConsumer):
    """Read-only stream of the signed-in user's events for the dashboard."""

    group = None

    async def connect(self):
        user = self.scope.get("user")
        await self.accept()
        if user is None:
            await self.close(code=link.CLOSE_BAD_TOKEN)
            return
        self.group = link.user_group(user.pk)
        await self.channel_layer.group_add(self.group, self.channel_name)

    async def disconnect(self, code):
        if self.group:
            await self.channel_layer.group_discard(self.group, self.channel_name)

    async def receive_json(self, content, **kwargs):
        pass  # the browser only listens

    async def event(self, message):
        await self.send_json(message["event"])
