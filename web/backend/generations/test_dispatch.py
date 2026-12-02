"""End-to-end job flow over the real ASGI app: REST create -> device link -> upload -> done."""

import io
import tempfile

from asgiref.sync import sync_to_async
from channels.testing import WebsocketCommunicator
from django.test import TransactionTestCase, override_settings
from rest_framework.test import APIClient

from accounts import tickets
from accounts.models import User
from devices.models import Device
from pab_web.asgi import application

from .models import Generation
from .test_api import png_bytes

SETTINGS = {
    "CHANNEL_LAYERS": {"default": {"BACKEND": "channels.layers.InMemoryChannelLayer"}},
    "MEDIA_ROOT": tempfile.mkdtemp(prefix="pab-test-media-"),
}


@override_settings(**SETTINGS)
class JobFlowTests(TransactionTestCase):
    def setUp(self):
        self.user = User.objects.create_user(username="alice", email="alice@example.com", password="x")
        self.device, self.token = Device.create_with_token(self.user, "Laptop")

    # helpers (sync, wrapped below)

    def _create(self, **body):
        client = APIClient()
        client.force_authenticate(self.user)
        data = {"device": self.device.pk, "provider": "gemini", "prompt": "a red fox", **body}
        res = client.post("/api/v1/generations/", data, format="json")
        assert res.status_code == 201, res.data
        return res.data

    def _cancel(self, gid):
        client = APIClient()
        client.force_authenticate(self.user)
        return client.post(f"/api/v1/generations/{gid}/cancel/").data

    def _upload(self, gid):
        client = APIClient()
        client.credentials(HTTP_AUTHORIZATION=f"Device {self.token}")
        res = client.post(
            f"/api/v1/device/generations/{gid}/images/",
            {"file": io.BytesIO(png_bytes()), "method": "download"},
            format="multipart",
        )
        assert res.status_code == 201, res.data

    async def connect(self):
        comm = WebsocketCommunicator(
            application, "/ws/device/", headers=[(b"authorization", f"Device {self.token}".encode())]
        )
        await comm.connect()
        await comm.send_json_to({"type": "hello", "version": "2.3.0", "providers": []})
        self.assertEqual((await comm.receive_json_from(timeout=3))["type"], "welcome")
        return comm

    async def status(self, gid):
        return (await Generation.objects.aget(pk=gid)).status

    async def test_full_job_flow(self):
        ticket = await sync_to_async(tickets.issue)(self.user)
        events = WebsocketCommunicator(application, f"/ws/events/?ticket={ticket}")
        await events.connect()
        comm = await self.connect()
        while not await events.receive_nothing(0.2):  # drain device.updated from the connect
            await events.receive_json_from()

        created = await sync_to_async(self._create)(aspect_ratio="4:5")
        gid = created["id"]
        self.assertEqual(created["status"], "sent")
        frame = await comm.receive_json_from(timeout=3)
        self.assertEqual(
            frame,
            {"type": "job.submit", "job": gid, "provider": "gemini", "prompt": "a red fox", "aspect_ratio": "4:5"},
        )

        await comm.send_json_to({"type": "job.accepted", "job": gid})
        await comm.send_json_to({"type": "job.progress", "job": gid, "stage": "Gemini is generating"})
        await comm.receive_nothing(0.2)
        self.assertEqual(await self.status(gid), "running")

        await sync_to_async(self._upload)(gid)
        await comm.send_json_to({"type": "job.done", "job": gid, "reply_text": "Here you go"})
        await comm.receive_nothing(0.2)
        generation = await Generation.objects.aget(pk=gid)
        self.assertEqual((generation.status, generation.reply_text), ("succeeded", "Here you go"))
        self.assertIsNotNone(generation.started_at)

        seen = []
        while not await events.receive_nothing(0.2):
            event = await events.receive_json_from()
            if event["type"] == "generation.updated":
                seen.append(event["generation"]["status"])
        self.assertEqual(seen[0], "sent")
        self.assertEqual(seen[-1], "succeeded")
        self.assertIn("running", seen)
        last_images = event["generation"]["images"]
        self.assertEqual(len(last_images), 1)

        # a repeated final frame (outbox after a reconnect) changes nothing
        await comm.send_json_to({"type": "job.failed", "job": gid, "code": "TIMEOUT"})
        await comm.receive_nothing(0.2)
        self.assertEqual(await self.status(gid), "succeeded")
        await comm.disconnect()
        await events.disconnect()

    async def test_queued_jobs_are_sent_after_hello_and_open_ones_resent(self):
        queued = await sync_to_async(self._create)()
        self.assertEqual(queued["status"], "queued")
        running = await Generation.objects.acreate(
            owner=self.user, device=self.device, provider="grok", prompt="b", status="running"
        )
        await Generation.objects.acreate(
            owner=self.user, device=self.device, provider="grok", prompt="c", status="succeeded"
        )
        comm = await self.connect()
        frames = [await comm.receive_json_from(timeout=3) for _ in range(2)]
        self.assertEqual({f["job"] for f in frames}, {queued["id"], running.pk})
        self.assertTrue(all(f["type"] == "job.submit" for f in frames))
        self.assertTrue(await comm.receive_nothing(0.2))
        self.assertEqual(await self.status(queued["id"]), "sent")
        self.assertEqual(await self.status(running.pk), "running")
        await comm.disconnect()

    async def test_cancel_reaches_the_device(self):
        comm = await self.connect()
        gid = (await sync_to_async(self._create)())["id"]
        await comm.receive_json_from(timeout=3)  # job.submit
        result = await sync_to_async(self._cancel)(gid)
        self.assertEqual(result["status"], "cancelled")
        self.assertEqual(await comm.receive_json_from(timeout=3), {"type": "job.cancel", "job": gid})
        # the device's late failure answer does not overwrite the cancel
        await comm.send_json_to({"type": "job.failed", "job": gid, "code": "CANCELLED"})
        await comm.receive_nothing(0.2)
        self.assertEqual(await self.status(gid), "cancelled")
        await comm.disconnect()

    async def test_job_failed_is_recorded(self):
        comm = await self.connect()
        gid = (await sync_to_async(self._create)())["id"]
        await comm.receive_json_from(timeout=3)
        await comm.send_json_to({"type": "job.failed", "job": gid, "code": "SIGNED_OUT", "message": "Sign in"})
        await comm.receive_nothing(0.2)
        generation = await Generation.objects.aget(pk=gid)
        self.assertEqual(
            (generation.status, generation.error_code, generation.error_message), ("failed", "SIGNED_OUT", "Sign in")
        )
        await comm.disconnect()
