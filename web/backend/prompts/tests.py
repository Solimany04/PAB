from rest_framework.test import APITestCase

from accounts.models import User

from .models import Prompt


class PromptApiTests(APITestCase):
    def setUp(self):
        self.user = User.objects.create_user(username="alice", email="alice@example.com", password="x")
        self.client.force_authenticate(self.user)

    def test_crud(self):
        res = self.client.post(
            "/api/v1/prompts/",
            {"title": " Fox ", "text": "a red fox", "provider": "", "tags": ["animals", " Animals ", "red", ""]},
            format="json",
        )
        self.assertEqual(res.status_code, 201, res.data)
        self.assertEqual((res.data["title"], res.data["tags"]), ("Fox", ["animals", "red"]))
        pid = res.data["id"]
        res = self.client.patch(f"/api/v1/prompts/{pid}/", {"provider": "grok"}, format="json")
        self.assertEqual(res.data["provider"], "grok")
        listed = self.client.get("/api/v1/prompts/").data
        self.assertEqual(listed["count"], 1)
        self.assertEqual(self.client.delete(f"/api/v1/prompts/{pid}/").status_code, 204)

    def test_validation(self):
        for body in (
            {"title": " ", "text": "x"},
            {"title": "t", "text": " "},
            {"title": "t", "text": "x", "provider": "midjourney"},
            {"title": "t", "text": "x", "tags": [str(i) for i in range(21)]},
            {"title": "t", "text": "x" * 8001},
        ):
            self.assertEqual(self.client.post("/api/v1/prompts/", body, format="json").status_code, 400, body)

    def test_filters_and_scoping(self):
        Prompt.objects.create(owner=self.user, title="Fox", text="a red fox", tags=["animals"])
        Prompt.objects.create(owner=self.user, title="City", text="night skyline", provider="grok")
        other = User.objects.create_user(username="bob", email="bob@example.com", password="x")
        bobs = Prompt.objects.create(owner=other, title="Fox", text="bob")
        self.assertEqual(self.client.get("/api/v1/prompts/?search=fox").data["count"], 1)
        self.assertEqual(self.client.get("/api/v1/prompts/?search=SKYLINE").data["count"], 1)
        self.assertEqual(self.client.get("/api/v1/prompts/?tag=animals").data["count"], 1)
        self.assertEqual(self.client.get("/api/v1/prompts/?provider=grok").data["count"], 1)
        self.assertEqual(self.client.get(f"/api/v1/prompts/{bobs.pk}/").status_code, 404)
