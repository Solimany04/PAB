import io
import tempfile
import time
from datetime import timedelta

from django.test import override_settings
from django.utils import timezone
from PIL import Image
from rest_framework.test import APITestCase

from accounts.models import User
from devices.models import Device
from prompts.models import Prompt

from . import dispatch, signing
from .models import GeneratedImage, Generation

MEDIA = tempfile.mkdtemp(prefix="pab-test-media-")


def png_bytes(size=(4, 3), fmt="PNG") -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, (200, 30, 30)).save(buf, format=fmt)
    return buf.getvalue()


def make_user(name="alice"):
    return User.objects.create_user(username=name, email=f"{name}@example.com", password="x")


@override_settings(MEDIA_ROOT=MEDIA)
class GenerationApiTests(APITestCase):
    def setUp(self):
        self.user = make_user()
        self.device, self.token = Device.create_with_token(self.user, "Laptop")
        self.client.force_authenticate(self.user)

    def create(self, **body):
        data = {"device": self.device.pk, "provider": "gemini", "prompt": "a red fox", **body}
        return self.client.post("/api/v1/generations/", data, format="json")

    def test_create_offline_device_stays_queued(self):
        res = self.create(aspect_ratio="4:5")
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual((res.data["status"], res.data["source"]), ("queued", "web"))
        self.assertEqual(res.data["aspect_ratio"], "4:5")
        self.assertEqual(res.data["images"], [])

    def test_create_validation(self):
        other_device, _ = Device.create_with_token(make_user("bob"), "Bob PC")
        self.assertIn("device", self.create(device=other_device.pk).data)
        self.assertIn("provider", self.create(provider="midjourney").data)
        self.assertIn("prompt", self.create(prompt="   ").data)
        self.assertIn("prompt", self.create(prompt="x" * 8001).data)
        self.assertIn("aspect_ratio", self.create(aspect_ratio="7:1").data)
        bob_prompt = Prompt.objects.create(owner=other_device.owner, title="t", text="t")
        self.assertIn("prompt_template", self.create(prompt_template=bob_prompt.pk).data)

    def test_create_with_own_prompt_template(self):
        prompt = Prompt.objects.create(owner=self.user, title="Fox", text="a red fox")
        res = self.create(prompt_template=prompt.pk)
        self.assertEqual(res.status_code, 201)
        self.assertEqual(Generation.objects.get().prompt_template, prompt)

    def test_list_filters_and_scoping(self):
        self.create()
        self.create(provider="grok", prompt="a blue whale")
        Generation.objects.create(owner=make_user("bob"), provider="gemini", prompt="bob's fox")
        res = self.client.get("/api/v1/generations/")
        self.assertEqual(res.data["count"], 2)
        self.assertEqual(res.data["results"][0]["prompt"], "a blue whale")  # newest first
        self.assertEqual(self.client.get("/api/v1/generations/?provider=grok").data["count"], 1)
        self.assertEqual(self.client.get("/api/v1/generations/?search=FOX").data["count"], 1)
        self.assertEqual(self.client.get("/api/v1/generations/?status=queued&source=web").data["count"], 2)
        self.assertEqual(self.client.get(f"/api/v1/generations/?device={self.device.pk}").data["count"], 2)
        self.assertEqual(self.client.get("/api/v1/generations/?device=abc").data["count"], 0)

    def test_other_users_generation_is_404(self):
        bobs = Generation.objects.create(owner=make_user("bob"), provider="gemini", prompt="x")
        self.assertEqual(self.client.get(f"/api/v1/generations/{bobs.pk}/").status_code, 404)
        self.assertEqual(self.client.post(f"/api/v1/generations/{bobs.pk}/cancel/").status_code, 404)
        self.assertEqual(self.client.delete(f"/api/v1/generations/{bobs.pk}/").status_code, 404)

    def test_cancel(self):
        gid = self.create().data["id"]
        res = self.client.post(f"/api/v1/generations/{gid}/cancel/")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.data["status"], "cancelled")
        self.assertIsNotNone(res.data["finished_at"])
        self.assertEqual(self.client.post(f"/api/v1/generations/{gid}/cancel/").status_code, 409)

    def test_delete_removes_files(self):
        gid = self.create().data["id"]
        image = self.upload(gid)
        path = GeneratedImage.objects.get(pk=image["id"]).file.path
        with self.captureOnCommitCallbacks(execute=True):
            self.assertEqual(self.client.delete(f"/api/v1/generations/{gid}/").status_code, 204)
        self.assertFalse(Generation.objects.exists())
        import os

        self.assertFalse(os.path.exists(path))

    def test_offline_job_expires(self):
        gid = self.create().data["id"]
        Generation.objects.filter(pk=gid).update(created_at=timezone.now() - timedelta(minutes=11))
        res = self.client.get(f"/api/v1/generations/{gid}/")
        self.assertEqual((res.data["status"], res.data["error_code"]), ("failed", "DEVICE_OFFLINE"))

    def test_recent_or_online_jobs_do_not_expire(self):
        gid = self.create().data["id"]
        self.assertEqual(self.client.get(f"/api/v1/generations/{gid}/").data["status"], "queued")
        Generation.objects.filter(pk=gid).update(created_at=timezone.now() - timedelta(minutes=30), status="running")
        Device.objects.filter(pk=self.device.pk).update(channel_name="specific.x", last_seen_at=timezone.now())
        self.assertEqual(self.client.get(f"/api/v1/generations/{gid}/").data["status"], "running")

    # device side

    def device_client(self):
        self.client.force_authenticate(None)
        self.client.credentials(HTTP_AUTHORIZATION=f"Device {self.token}")

    def upload(self, gid, data=None, method="download", name="x.png"):
        self.device_client()
        res = self.client.post(
            f"/api/v1/device/generations/{gid}/images/",
            {"file": io.BytesIO(data or png_bytes()), "method": method} | ({} if name is None else {}),
            format="multipart",
        )
        self.client.credentials()
        self.client.force_authenticate(self.user)
        self.assertEqual(res.status_code, 201, getattr(res, "data", res))
        return res.data

    def test_upload_and_signed_url(self):
        gid = self.create().data["id"]
        image = self.upload(gid, png_bytes((40, 30)), method="unknown")
        self.assertEqual((image["width"], image["height"], image["mime_type"]), (40, 30, "image/png"))
        self.assertEqual(image["method"], "")  # unknown methods are stored blank
        self.assertTrue(image["url"].startswith("http://testserver/api/v1/images/"))
        stored = GeneratedImage.objects.get(pk=image["id"])
        self.assertEqual(len(stored.sha256), 64)

        self.client.force_authenticate(None)  # a plain <img> has no credentials
        res = self.client.get(image["url"])
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res["Content-Type"], "image/png")
        self.assertEqual(b"".join(res.streaming_content), png_bytes((40, 30)))
        self.assertEqual(self.client.get(image["url"].replace("s=", "s=x")).status_code, 404)
        self.assertEqual(self.client.get(f"/api/v1/images/{image['id']}/file/").status_code, 404)

    def test_signed_url_expires_and_is_stable(self):
        now = time.time()
        self.assertEqual(signing.signed_path(5, now), signing.signed_path(5, now + 1))
        path = signing.signed_path(5, now)
        query = dict(p.split("=") for p in path.split("?")[1].split("&"))
        self.assertTrue(signing.check(5, query["e"], query["s"], now))
        self.assertFalse(signing.check(6, query["e"], query["s"], now))
        self.assertFalse(signing.check(5, query["e"], query["s"], int(query["e"]) + 1))

    @override_settings(PAB_WEB_PUBLIC_URL="https://pab.example.com/")
    def test_public_url_is_used(self):
        gid = self.create().data["id"]
        self.assertTrue(self.upload(gid)["url"].startswith("https://pab.example.com/api/v1/images/"))

    def test_upload_detects_type_from_bytes(self):
        gid = self.create().data["id"]
        image = self.upload(gid, png_bytes(fmt="JPEG"))
        self.assertEqual(image["mime_type"], "image/jpeg")
        self.assertTrue(GeneratedImage.objects.get(pk=image["id"]).file.name.endswith(".jpg"))

    def test_upload_rejects_non_images_and_foreign_jobs(self):
        gid = self.create().data["id"]
        self.device_client()
        res = self.client.post(
            f"/api/v1/device/generations/{gid}/images/", {"file": io.BytesIO(b"<svg></svg>")}, format="multipart"
        )
        self.assertEqual(res.status_code, 400)
        other, other_token = Device.create_with_token(self.user, "Desktop")
        self.client.credentials(HTTP_AUTHORIZATION=f"Device {other_token}")
        res = self.client.post(
            f"/api/v1/device/generations/{gid}/images/", {"file": io.BytesIO(png_bytes())}, format="multipart"
        )
        self.assertEqual(res.status_code, 404)

    @override_settings(PAB_MAX_IMAGE_BYTES=100)
    def test_upload_size_limit(self):
        gid = self.create().data["id"]
        self.device_client()
        res = self.client.post(
            f"/api/v1/device/generations/{gid}/images/", {"file": io.BytesIO(png_bytes((64, 64)))}, format="multipart"
        )
        self.assertEqual(res.status_code, 413)

    def test_upload_to_cancelled_job_is_refused(self):
        gid = self.create().data["id"]
        self.client.post(f"/api/v1/generations/{gid}/cancel/")
        self.device_client()
        res = self.client.post(
            f"/api/v1/device/generations/{gid}/images/", {"file": io.BytesIO(png_bytes())}, format="multipart"
        )
        self.assertEqual(res.status_code, 409)

    def test_user_token_cannot_upload(self):
        from rest_framework.authtoken.models import Token

        gid = self.create().data["id"]
        self.client.force_authenticate(None)
        self.client.credentials(HTTP_AUTHORIZATION=f"Token {Token.objects.create(user=self.user).key}")
        res = self.client.post(
            f"/api/v1/device/generations/{gid}/images/", {"file": io.BytesIO(png_bytes())}, format="multipart"
        )
        self.assertEqual(res.status_code, 401)

    def test_report_local_job_then_upload(self):
        self.device_client()
        res = self.client.post(
            "/api/v1/device/generations/",
            {"provider": "chatgpt", "prompt": "a cat", "status": "succeeded", "reply_text": "Here it is"},
            format="json",
        )
        self.assertEqual(res.status_code, 201, res.data)
        generation = Generation.objects.get(pk=res.data["id"])
        self.assertEqual((generation.source, generation.device, generation.owner), ("local", self.device, self.user))
        self.assertIsNotNone(generation.finished_at)
        self.upload(generation.pk)
        listed = self.client.get("/api/v1/generations/?source=local").data["results"]
        self.assertEqual(len(listed[0]["images"]), 1)

    def test_report_local_job_validation(self):
        self.device_client()
        res = self.client.post(
            "/api/v1/device/generations/", {"provider": "chatgpt", "prompt": "a", "status": "running"}, format="json"
        )
        self.assertEqual(res.status_code, 400)
        res = self.client.post(
            "/api/v1/device/generations/",
            {"provider": "chatgpt", "prompt": "a", "status": "failed", "error_code": "TIMEOUT"},
            format="json",
        )
        self.assertEqual(res.status_code, 201)


class DispatchUnitTests(APITestCase):
    def setUp(self):
        self.user = make_user()
        self.device, _ = Device.create_with_token(self.user, "Laptop")
        self.generation = Generation.objects.create(
            owner=self.user, device=self.device, provider="gemini", prompt="fox", status="running"
        )

    def test_final_state_is_never_overwritten(self):
        dispatch.on_failed(self.device.pk, self.generation.pk, "TIMEOUT", "slow")
        dispatch.on_done(self.device.pk, self.generation.pk, "late")
        dispatch.on_accepted(self.device.pk, self.generation.pk)
        self.generation.refresh_from_db()
        self.assertEqual((self.generation.status, self.generation.error_code), ("failed", "TIMEOUT"))

    def test_done_without_images_fails(self):
        dispatch.on_done(self.device.pk, self.generation.pk)
        self.generation.refresh_from_db()
        self.assertEqual((self.generation.status, self.generation.error_code), ("failed", "NO_IMAGE"))

    def test_unknown_jobs(self):
        other, _ = Device.create_with_token(self.user, "Desktop")
        local = Generation.objects.create(
            owner=self.user, device=self.device, provider="gemini", prompt="x", source="local"
        )
        for device_id, job in (
            (other.pk, self.generation.pk),
            (self.device.pk, local.pk),
            (self.device.pk, "1"),
            (self.device.pk, True),
        ):
            with self.assertRaises(dispatch.UnknownJob):
                dispatch.on_accepted(device_id, job)
