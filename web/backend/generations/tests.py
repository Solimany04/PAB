import tempfile

from django.core.files.base import ContentFile
from django.test import TestCase, override_settings

from accounts.models import User
from devices.models import Device
from prompts.models import Prompt

from .models import GeneratedImage, Generation

PNG_1x1 = bytes.fromhex(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000"
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082"
)


@override_settings(MEDIA_ROOT=tempfile.mkdtemp(prefix="pab-test-media-"))
class GenerationModelTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(username="alice", email="alice@example.com", password="x")
        self.device, _ = Device.create_with_token(self.user, "Laptop")

    def make_generation(self, **kwargs):
        defaults = {"owner": self.user, "device": self.device, "provider": "gemini", "prompt": "a red fox"}
        return Generation.objects.create(**{**defaults, **kwargs})

    def add_image(self, generation, name="evil/../../name.PNG"):
        image = GeneratedImage(generation=generation, mime_type="image/png", width=1, height=1, method="download")
        image.file.save(name, ContentFile(PNG_1x1), save=False)
        image.size_bytes = image.file.size
        image.save()
        return image

    def test_defaults(self):
        generation = self.make_generation()
        self.assertEqual((generation.source, generation.status), ("web", "queued"))
        self.assertFalse(generation.is_final)
        generation.status = Generation.Status.CANCELLED
        self.assertTrue(generation.is_final)

    def test_newest_first(self):
        first, second = self.make_generation(), self.make_generation()
        self.assertEqual(list(Generation.objects.all()), [second, first])

    def test_upload_path_ignores_client_file_name(self):
        image = self.add_image(self.make_generation())
        parts = image.file.name.split("/")
        self.assertEqual(parts[:2], ["generations", str(self.user.pk)])
        self.assertNotIn("..", image.file.name)
        self.assertTrue(image.file.name.endswith(".png"))
        self.assertEqual(image.size_bytes, len(PNG_1x1))

    def test_image_file_is_removed_with_its_row(self):
        image = self.add_image(self.make_generation())
        storage, name = image.file.storage, image.file.name
        self.assertTrue(storage.exists(name))
        with self.captureOnCommitCallbacks(execute=True):
            image.generation.delete()  # cascade, not Model.delete on the image
        self.assertFalse(storage.exists(name))

    def test_deleting_device_keeps_history(self):
        generation = self.make_generation()
        self.device.delete()
        generation.refresh_from_db()
        self.assertIsNone(generation.device)

    def test_deleting_prompt_keeps_history(self):
        prompt = Prompt.objects.create(owner=self.user, title="Fox", text="a red fox", tags=["animals"])
        generation = self.make_generation(prompt_template=prompt)
        prompt.delete()
        generation.refresh_from_db()
        self.assertIsNone(generation.prompt_template)

    def test_deleting_user_removes_everything(self):
        self.add_image(self.make_generation())
        Prompt.objects.create(owner=self.user, title="Fox", text="a red fox")
        self.user.delete()
        self.assertFalse(Generation.objects.exists())
        self.assertFalse(GeneratedImage.objects.exists())
        self.assertFalse(Prompt.objects.exists())
        self.assertFalse(Device.objects.exists())
