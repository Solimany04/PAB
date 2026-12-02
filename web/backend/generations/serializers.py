from django.conf import settings
from rest_framework import serializers

from devices.models import Device
from prompts.models import Prompt

from . import signing
from .models import GeneratedImage, Generation

MAX_PROMPT = 8000  # same limit as the Node cloud link
ASPECT_RATIOS = ["1:1", "4:5", "3:4", "2:3", "9:16", "5:4", "4:3", "3:2", "16:9", "21:9"]


def absolute(path: str, request=None) -> str:
    """Image URLs are absolute so they work from the frontend's origin."""
    if settings.PAB_WEB_PUBLIC_URL:
        return settings.PAB_WEB_PUBLIC_URL.rstrip("/") + path
    if request is not None:
        return request.build_absolute_uri(path)
    return path  # no request (a pushed event): relative to the API origin


class GeneratedImageSerializer(serializers.ModelSerializer):
    url = serializers.SerializerMethodField()

    class Meta:
        model = GeneratedImage
        fields = ["id", "url", "width", "height", "mime_type", "size_bytes", "method", "created_at"]

    def get_url(self, image) -> str:
        return absolute(signing.signed_path(image.pk), self.context.get("request"))


class GenerationSerializer(serializers.ModelSerializer):
    images = GeneratedImageSerializer(many=True, read_only=True)

    class Meta:
        model = Generation
        fields = [
            "id",
            "device",
            "provider",
            "prompt",
            "aspect_ratio",
            "source",
            "status",
            "error_code",
            "error_message",
            "reply_text",
            "created_at",
            "started_at",
            "finished_at",
            "images",
        ]
        read_only_fields = fields


class GenerationCreateSerializer(serializers.ModelSerializer):
    """`POST /generations/`: a web job for one of the user's devices."""

    device = serializers.PrimaryKeyRelatedField(queryset=Device.objects.none())
    prompt = serializers.CharField(max_length=MAX_PROMPT)
    aspect_ratio = serializers.ChoiceField(choices=ASPECT_RATIOS, required=False, allow_blank=True)
    prompt_template = serializers.PrimaryKeyRelatedField(
        queryset=Prompt.objects.none(), required=False, allow_null=True
    )

    class Meta:
        model = Generation
        fields = ["device", "provider", "prompt", "aspect_ratio", "prompt_template"]

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        user = self.context["request"].user
        # Another user's device or prompt is "does not exist", never "forbidden".
        self.fields["device"].queryset = Device.objects.filter(owner=user)
        self.fields["prompt_template"].queryset = Prompt.objects.filter(owner=user)

    def validate_prompt(self, value: str) -> str:
        if not value.strip():
            raise serializers.ValidationError("The prompt cannot be blank.")
        return value

    def create(self, validated_data):
        return Generation.objects.create(
            owner=self.context["request"].user, source=Generation.Source.WEB, **validated_data
        )


class LocalGenerationSerializer(serializers.ModelSerializer):
    """`POST /device/generations/`: a job that ran from Claude on the PC, reported when it ended."""

    prompt = serializers.CharField(max_length=MAX_PROMPT, allow_blank=True)
    status = serializers.ChoiceField(
        choices=[Generation.Status.SUCCEEDED, Generation.Status.FAILED, Generation.Status.CANCELLED]
    )
    aspect_ratio = serializers.CharField(max_length=16, required=False, allow_blank=True)
    error_code = serializers.CharField(max_length=32, required=False, allow_blank=True)
    error_message = serializers.CharField(max_length=4000, required=False, allow_blank=True)
    reply_text = serializers.CharField(max_length=20000, required=False, allow_blank=True)

    class Meta:
        model = Generation
        fields = ["provider", "prompt", "aspect_ratio", "status", "error_code", "error_message", "reply_text"]


class ImageUploadSerializer(serializers.Serializer):
    file = serializers.FileField()
    method = serializers.CharField(max_length=16, required=False, allow_blank=True)

    def validate_method(self, value: str) -> str:
        # "unknown" and anything new are stored blank rather than refused: the image matters more.
        return value if value in GeneratedImage.Method.values else ""
