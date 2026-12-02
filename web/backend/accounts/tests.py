from django.core.cache import cache
from django.test import override_settings
from rest_framework.authtoken.models import Token
from rest_framework.test import APITestCase

from . import tickets
from .models import User

STRONG = "correct-horse-battery-9"


def make_user(username="alice", email="alice@example.com", password=STRONG):
    return User.objects.create_user(username=username, email=email, password=password)


class RegisterTests(APITestCase):
    url = "/api/v1/auth/register/"

    def test_register_returns_token_and_user(self):
        res = self.client.post(self.url, {"username": "alice", "email": "Alice@Example.com", "password": STRONG})
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual(res.data["user"]["username"], "alice")
        self.assertEqual(res.data["user"]["email"], "Alice@example.com")  # domain lower-cased
        self.assertEqual(Token.objects.get(user__username="alice").key, res.data["token"])
        self.assertNotIn("password", res.data["user"])

    def test_email_is_unique_ignoring_case(self):
        make_user()
        res = self.client.post(self.url, {"username": "bob", "email": "ALICE@example.com", "password": STRONG})
        self.assertEqual(res.status_code, 400)
        self.assertIn("email", res.data)

    def test_weak_password_is_rejected(self):
        res = self.client.post(self.url, {"username": "alice", "email": "a@example.com", "password": "12345678"})
        self.assertEqual(res.status_code, 400)
        self.assertIn("password", res.data)  # under the field, so the form shows it there
        self.assertFalse(User.objects.exists())

    def test_email_is_required(self):
        res = self.client.post(self.url, {"username": "alice", "password": STRONG})
        self.assertEqual(res.status_code, 400)
        self.assertIn("email", res.data)


class LoginTests(APITestCase):
    url = "/api/v1/auth/login/"

    def setUp(self):
        cache.clear()  # throttle counters
        self.user = make_user()

    def test_login_with_username_or_email(self):
        for login in ("alice", "ALICE@example.com"):
            res = self.client.post(self.url, {"username": login, "password": STRONG})
            self.assertEqual(res.status_code, 200, login)
            self.assertEqual(res.data["user"]["id"], self.user.pk)
        # Both logins share the user's one token.
        self.assertEqual(Token.objects.filter(user=self.user).count(), 1)

    def test_wrong_password_and_unknown_user_look_the_same(self):
        wrong = self.client.post(self.url, {"username": "alice", "password": "nope"})
        unknown = self.client.post(self.url, {"username": "zed", "password": "nope"})
        self.assertEqual(wrong.status_code, 400)
        self.assertEqual(wrong.data, unknown.data)

    def test_inactive_user_cannot_log_in(self):
        self.user.is_active = False
        self.user.save()
        res = self.client.post(self.url, {"username": "alice", "password": STRONG})
        self.assertEqual(res.status_code, 400)

    def test_login_is_throttled(self):
        statuses = [self.client.post(self.url, {"username": "alice", "password": "x"}).status_code for _ in range(11)]
        self.assertEqual(statuses[-1], 429)


class SessionTests(APITestCase):
    def setUp(self):
        self.user = make_user()
        self.token = Token.objects.create(user=self.user)
        self.client.credentials(HTTP_AUTHORIZATION=f"Token {self.token.key}")

    def test_me_requires_auth(self):
        self.client.credentials()
        self.assertEqual(self.client.get("/api/v1/auth/me/").status_code, 401)

    def test_me_get_and_patch(self):
        res = self.client.get("/api/v1/auth/me/")
        self.assertEqual(res.data["username"], "alice")
        res = self.client.patch("/api/v1/auth/me/", {"display_name": "Alice", "username": "hacker"})
        self.assertEqual(res.status_code, 200)
        self.user.refresh_from_db()
        self.assertEqual((self.user.display_name, self.user.username), ("Alice", "alice"))

    def test_me_patch_rejects_taken_email(self):
        make_user("bob", "bob@example.com")
        res = self.client.patch("/api/v1/auth/me/", {"email": "BOB@example.com"})
        self.assertEqual(res.status_code, 400)

    def test_logout_deletes_token(self):
        self.assertEqual(self.client.post("/api/v1/auth/logout/").status_code, 204)
        self.assertFalse(Token.objects.filter(key=self.token.key).exists())
        self.assertEqual(self.client.get("/api/v1/auth/me/").status_code, 401)

    def test_password_change_replaces_token(self):
        res = self.client.post(
            "/api/v1/auth/password/", {"current_password": STRONG, "new_password": "another-good-pass-7"}
        )
        self.assertEqual(res.status_code, 200, res.data)
        self.assertNotEqual(res.data["token"], self.token.key)
        self.assertFalse(Token.objects.filter(key=self.token.key).exists())
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password("another-good-pass-7"))

    def test_password_change_checks_current_password(self):
        res = self.client.post(
            "/api/v1/auth/password/", {"current_password": "bad", "new_password": "another-good-pass-7"}
        )
        self.assertEqual(res.status_code, 400)
        self.assertIn("current_password", res.data)


class TicketTests(APITestCase):
    def setUp(self):
        cache.clear()
        self.user = make_user()

    def test_ticket_endpoint(self):
        self.client.force_authenticate(self.user)
        res = self.client.post("/api/v1/auth/ws-ticket/")
        self.assertEqual(res.status_code, 201)
        self.assertEqual(res.data["expires_in"], 60)
        self.assertEqual(tickets.redeem(res.data["ticket"]), self.user)

    def test_ticket_works_once(self):
        ticket = tickets.issue(self.user)
        self.assertEqual(tickets.redeem(ticket), self.user)
        self.assertIsNone(tickets.redeem(ticket))

    def test_tampered_ticket_is_rejected(self):
        ticket = tickets.issue(self.user)
        self.assertIsNone(tickets.redeem(ticket[:-2] + "xx"))
        self.assertIsNone(tickets.redeem("garbage"))

    @override_settings(PAB_WS_TICKET_TTL=-1)
    def test_expired_ticket_is_rejected(self):
        self.assertIsNone(tickets.redeem(tickets.issue(self.user)))

    def test_inactive_user_ticket_is_rejected(self):
        ticket = tickets.issue(self.user)
        User.objects.filter(pk=self.user.pk).update(is_active=False)
        self.assertIsNone(tickets.redeem(ticket))
