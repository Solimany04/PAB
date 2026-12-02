from rest_framework import serializers

from .models import Prompt

MAX_TAGS = 20
MAX_TAG_LENGTH = 40


class PromptSerializer(serializers.ModelSerializer):
    tags = serializers.ListField(
        child=serializers.CharField(max_length=MAX_TAG_LENGTH, allow_blank=True), required=False, max_length=MAX_TAGS
    )

    class Meta:
        model = Prompt
        fields = ["id", "title", "text", "provider", "tags", "created_at", "updated_at"]
        read_only_fields = ["id", "created_at", "updated_at"]

    def validate_title(self, value: str) -> str:
        value = value.strip()
        if not value:
            raise serializers.ValidationError("The title cannot be blank.")
        return value

    def validate_text(self, value: str) -> str:
        if not value.strip():
            raise serializers.ValidationError("The prompt cannot be blank.")
        if len(value) > 8000:
            raise serializers.ValidationError("The prompt can be at most 8000 characters.")
        return value

    def validate_tags(self, value: list[str]) -> list[str]:
        seen, tags = set(), []
        for tag in (t.strip() for t in value):
            if tag and tag.lower() not in seen:
                seen.add(tag.lower())
                tags.append(tag)
        return tags
