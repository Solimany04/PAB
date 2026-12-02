"""WebSocket tests for the device link and browser events (Channels in-memory layer)."""

import asyncio

from asgiref.sync import sync_to_async
from channels.testing import WebsocketCommunicator
from django.test import TransactionTestCase, override_settings

from accounts import tickets
from accounts.models import User
from pab_web.asgi import application

from . import link
from .models import Device, ProviderStatus

CHANNEL_LAYERS = {"default": {"BACKEND": "channels.layers.InMemoryChannelLayer"}}


def device_socket(token: str | None):
    headers = [(b"authorization", f"Device {token}".encode())] if token else []
    return WebsocketCommunicator(application, "/ws/device/", headers=headers)


async def expect_close(comm, code):
    message = await comm.receive_output(timeout=3)
    assert message["type"] == "websocket.close", message
    assert message.get("code") == code, message


@override_settings(CHANNEL_LAYERS=CHANNEL_LAYERS)
class DeviceLinkTests(TransactionTestCase):
    def setUp(self):
        self.user = User.objects.create_user(username="alice", email="alice@example.com", password="x")
        self.device, self.token = Device.create_with_token(self.user, "Laptop")

    async def hello(self, comm, **extra):
        await comm.send_json_to({"type": "hello", "version": "2.3.0", "protocol": 1, **extra})
        return await comm.receive_json_from(timeout=3)

    async def test_missing_or_bad_token_closes_4401(self):
        for token in (None, "pabd_wrong-token-value-xxxxxxxxxxxxxxxx"):
            comm = device_socket(token)
            connected, _ = await comm.connect()
            self.assertTrue(connected)
            await expect_close(comm, link.CLOSE_BAD_TOKEN)

    async def test_hello_gets_welcome_and_saves_state(self):
        comm = device_socket(self.token)
        self.assertTrue((await comm.connect())[0])
        reply = await self.hello(
            comm,
            providers=[
                {"provider": "gemini", "state": "ready"},
                {"provider": "chatgpt", "state": "signed_out", "detail": "Sign in"},
                {"provider": "grok", "state": "weird"},
            ],
        )
        self.assertEqual(reply, {"type": "welcome", "device": self.device.pk, "protocol": 1})
        device = await Device.objects.aget(pk=self.device.pk)
        self.assertTrue(device.online)
        self.assertEqual(device.client_version, "2.3.0")
        states = {s.provider: (s.state, s.detail) async for s in ProviderStatus.objects.filter(device=device)}
        self.assertEqual(
            states,
            {"gemini": ("ready", ""), "chatgpt": ("signed_out", "Sign in"), "grok": ("unknown", "")},
        )
        await comm.disconnect()
        device = await Device.objects.aget(pk=self.device.pk)
        self.assertEqual(device.channel_name, "")
        self.assertFalse(device.online)

    async def test_status_updates_providers(self):
        comm = device_socket(self.token)
        await comm.connect()
        await self.hello(comm, providers=[{"provider": "gemini", "state": "ready"}])
        await comm.send_json_to({"type": "status", "providers": [{"provider": "gemini", "state": "busy"}]})
        await comm.send_json_to({"type": "pong"})
        await asyncio.sleep(0.2)
        status = await ProviderStatus.objects.aget(device=self.device, provider="gemini")
        self.assertEqual(status.state, "busy")
        self.assertTrue(await comm.receive_nothing(0.1))
        await comm.disconnect()

    async def test_frames_before_hello_and_bad_frames_get_errors(self):
        comm = device_socket(self.token)
        await comm.connect()
        await comm.send_json_to({"type": "status", "providers": []})
        self.assertEqual((await comm.receive_json_from())["code"], "BAD_FRAME")
        await comm.send_to(text_data="not json")
        self.assertEqual((await comm.receive_json_from())["code"], "BAD_FRAME")
        await comm.send_json_to({"type": "hello", "providers": [{"provider": "midjourney"}]})
        self.assertEqual((await comm.receive_json_from())["code"], "BAD_FRAME")
        await self.hello(comm)
        await comm.send_json_to({"type": "job.done", "job": 1})
        self.assertEqual((await comm.receive_json_from())["code"], "UNSUPPORTED")
        await comm.send_json_to({"type": "nope"})
        self.assertEqual((await comm.receive_json_from())["code"], "BAD_FRAME")
        await comm.disconnect()

    async def test_second_connection_replaces_first(self):
        first = device_socket(self.token)
        await first.connect()
        second = device_socket(self.token)
        await second.connect()
        await expect_close(first, link.CLOSE_REPLACED)
        await first.disconnect()  # the old socket's cleanup must not clear the new link
        device = await Device.objects.aget(pk=self.device.pk)
        self.assertTrue(device.channel_name)
        self.assertEqual((await self.hello(second))["type"], "welcome")
        await second.disconnect()

    async def test_rotating_token_closes_live_link(self):
        comm = device_socket(self.token)
        await comm.connect()
        await self.hello(comm)
        device = await Device.objects.aget(pk=self.device.pk)
        await sync_to_async(link.disconnect)(device, link.CLOSE_TOKEN_ROTATED)
        await expect_close(comm, link.CLOSE_BAD_TOKEN)

    @override_settings(PAB_DEVICE_PING_INTERVAL=0.05, PAB_DEVICE_ONLINE_GRACE=60)
    async def test_server_pings(self):
        comm = device_socket(self.token)
        await comm.connect()
        await self.hello(comm)
        self.assertEqual(await comm.receive_json_from(timeout=2), {"type": "ping"})
        await comm.disconnect()

    @override_settings(PAB_DEVICE_PING_INTERVAL=0.05, PAB_DEVICE_ONLINE_GRACE=0.1)
    async def test_silent_link_is_closed(self):
        comm = device_socket(self.token)
        await comm.connect()
        await self.hello(comm)
        while True:
            message = await comm.receive_output(timeout=2)
            if message["type"] == "websocket.close":
                self.assertEqual(message["code"], link.CLOSE_TIMEOUT)
                break


@override_settings(CHANNEL_LAYERS=CHANNEL_LAYERS)
class EventsTests(TransactionTestCase):
    def setUp(self):
        self.user = User.objects.create_user(username="alice", email="alice@example.com", password="x")
        self.device, self.token = Device.create_with_token(self.user, "Laptop")

    async def test_bad_ticket_closes_4401(self):
        comm = WebsocketCommunicator(application, "/ws/events/?ticket=nope")
        await comm.connect()
        await expect_close(comm, link.CLOSE_BAD_TOKEN)

    async def test_dashboard_sees_device_come_online_and_go_offline(self):
        ticket = await sync_to_async(tickets.issue)(self.user)
        events = WebsocketCommunicator(application, f"/ws/events/?ticket={ticket}")
        self.assertTrue((await events.connect())[0])

        dev = device_socket(self.token)
        await dev.connect()
        event = await events.receive_json_from(timeout=3)
        self.assertEqual(event["type"], "device.updated")
        self.assertEqual(event["device"]["id"], self.device.pk)
        self.assertTrue(event["device"]["online"])

        await dev.send_json_to(
            {"type": "hello", "version": "2.3.0", "providers": [{"provider": "gemini", "state": "ready"}]}
        )
        event = await events.receive_json_from(timeout=3)
        self.assertEqual(event["device"]["providers"][0]["state"], "ready")

        await dev.disconnect()
        event = await events.receive_json_from(timeout=3)
        self.assertFalse(event["device"]["online"])
        await events.disconnect()

    async def test_other_users_events_are_not_delivered(self):
        bob = await sync_to_async(User.objects.create_user)(username="bob", email="bob@example.com", password="x")
        ticket = await sync_to_async(tickets.issue)(bob)
        events = WebsocketCommunicator(application, f"/ws/events/?ticket={ticket}")
        await events.connect()
        dev = device_socket(self.token)
        await dev.connect()
        await greet(dev)
        self.assertTrue(await events.receive_nothing(0.3))
        await dev.disconnect()
        await events.disconnect()


async def greet(comm):
    await comm.send_json_to({"type": "hello"})
    await comm.receive_json_from(timeout=3)
