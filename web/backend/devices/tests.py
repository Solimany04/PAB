import re
from pathlib import Path

from django.test import TestCase
from rest_framework.authtoken.models import Token
from rest_framework.test import APITestCase

from accounts.models import User

from . import tokens
from .authentication import DeviceTokenAuthentication, parse_device_header
from .models import Device
from .providers import Provider

REPO_ROOT = Path(__file__).resolve().parents[3]


def make_user(name="alice"):
    return User.objects.create_user(username=name, email=f"{name}@example.com", password="x")


class TokenTests(TestCase):
    def test_token_shape_and_hash(self):
        token = tokens.generate_token()
        self.assertTrue(token.startswith("pabd_"))
        self.assertGreaterEqual(len(token), 40)
        self.assertNotEqual(tokens.generate_token(), token)
        self.assertEqual(len(tokens.hash_token(token)), 64)

    def test_only_hash_and_prefix_are_stored(self):
        device, token = Device.create_with_token(make_user(), "Laptop")
        self.assertEqual(device.token_hash, tokens.hash_token(token))
        self.assertEqual(device.token_prefix, token[:12])
        self.assertNotIn(token, str(Device.objects.filter(pk=device.pk).values().get()))

    def test_from_token(self):
        device, token = Device.create_with_token(make_user(), "Laptop")
        self.assertEqual(Device.from_token(token), device)
        self.assertIsNone(Device.from_token(token + "x"))
        self.assertIsNone(Device.from_token("not-a-token"))
        self.assertIsNone(Device.from_token(""))

    def test_inactive_owner_disables_token(self):
        user = make_user()
        _, token = Device.create_with_token(user, "Laptop")
        User.objects.filter(pk=user.pk).update(is_active=False)
        self.assertIsNone(Device.from_token(token))

    def test_parse_header(self):
        self.assertEqual(parse_device_header(b"Device pabd_abc"), "pabd_abc")
        self.assertIsNone(parse_device_header("Token abc"))
        self.assertIsNone(parse_device_header("Device"))
        self.assertIsNone(parse_device_header(None))


class ProviderListTests(TestCase):
    def test_matches_node_server(self):
        """web/backend must offer the same provider IDs as server/src/providers.js."""
        source = (REPO_ROOT / "server" / "src" / "providers.js").read_text(encoding="utf-8")
        node_ids = re.findall(r'\{\s*id:\s*"([a-z0-9-]+)"', source)
        self.assertTrue(node_ids)
        self.assertEqual(sorted(node_ids), sorted(Provider.values))


class DeviceApiTests(APITestCase):
    def setUp(self):
        self.user = make_user()
        self.client.force_authenticate(self.user)

    def create(self, name="Laptop"):
        res = self.client.post("/api/v1/devices/", {"name": name})
        self.assertEqual(res.status_code, 201, res.data)
        return res.data

    def test_requires_auth(self):
        self.client.force_authenticate(None)
        self.assertEqual(self.client.get("/api/v1/devices/").status_code, 401)

    def test_create_returns_token_once(self):
        data = self.create()
        self.assertTrue(data["token"].startswith(data["device"]["token_prefix"]))
        self.assertFalse(data["device"]["online"])
        self.assertEqual(data["device"]["providers"], [])
        listed = self.client.get("/api/v1/devices/").data
        self.assertEqual(len(listed), 1)
        self.assertNotIn("token", listed[0])

    def test_names_are_unique_per_user_ignoring_case(self):
        self.create("Laptop")
        res = self.client.post("/api/v1/devices/", {"name": " laptop "})
        self.assertEqual(res.status_code, 400)
        other = make_user("bob")
        Device.create_with_token(other, "Laptop")  # other users may reuse it

    def test_blank_name_is_rejected(self):
        self.assertEqual(self.client.post("/api/v1/devices/", {"name": "  "}).status_code, 400)

    def test_rename(self):
        device = self.create()["device"]
        res = self.client.patch(f"/api/v1/devices/{device['id']}/", {"name": "Desktop"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.data["name"], "Desktop")

    def test_other_users_devices_are_invisible(self):
        other_device, _ = Device.create_with_token(make_user("bob"), "Bob PC")
        url = f"/api/v1/devices/{other_device.pk}/"
        self.assertEqual(self.client.get("/api/v1/devices/").data, [])
        self.assertEqual(self.client.get(url).status_code, 404)
        self.assertEqual(self.client.patch(url, {"name": "mine"}).status_code, 404)
        self.assertEqual(self.client.delete(url).status_code, 404)
        self.assertEqual(self.client.post(url + "rotate-token/").status_code, 404)

    def test_rotate_token_invalidates_old_one(self):
        data = self.create()
        res = self.client.post(f"/api/v1/devices/{data['device']['id']}/rotate-token/")
        self.assertEqual(res.status_code, 200)
        self.assertNotEqual(res.data["token"], data["token"])
        self.assertIsNone(Device.from_token(data["token"]))
        self.assertIsNotNone(Device.from_token(res.data["token"]))

    def test_delete(self):
        data = self.create()
        self.assertEqual(self.client.delete(f"/api/v1/devices/{data['device']['id']}/").status_code, 204)
        self.assertIsNone(Device.from_token(data["token"]))


class DeviceAuthenticationTests(APITestCase):
    def test_device_token_authenticates_as_owner(self):
        user = make_user()
        device, token = Device.create_with_token(user, "Laptop")
        request = type("R", (), {"META": {"HTTP_AUTHORIZATION": f"Device {token}"}})()
        authed_user, authed_device = DeviceTokenAuthentication().authenticate(request)
        self.assertEqual((authed_user, authed_device), (user, device))
        device.refresh_from_db()
        self.assertIsNotNone(device.last_seen_at)

    def test_device_token_is_not_a_user_token(self):
        """A device token must not open the user API (only device endpoints accept it)."""
        _, token = Device.create_with_token(make_user(), "Laptop")
        self.client.credentials(HTTP_AUTHORIZATION=f"Device {token}")
        self.assertEqual(self.client.get("/api/v1/devices/").status_code, 401)
        self.client.credentials(HTTP_AUTHORIZATION=f"Token {token}")
        self.assertEqual(self.client.get("/api/v1/auth/me/").status_code, 401)

    def test_user_token_still_works(self):
        user = make_user()
        token = Token.objects.create(user=user)
        self.client.credentials(HTTP_AUTHORIZATION=f"Token {token.key}")
        self.assertEqual(self.client.get("/api/v1/devices/").status_code, 200)
