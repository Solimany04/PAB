from rest_framework import serializers

from .models import Device, ProviderStatus


class ProviderStatusSerializer(serializers.ModelSerializer):
    class Meta:
        model = ProviderStatus
        fields = ["provider", "state", "detail", "updated_at"]


class DeviceSerializer(serializers.ModelSerializer):
    online = serializers.BooleanField(read_only=True)
    providers = ProviderStatusSerializer(source="provider_statuses", many=True, read_only=True)

    class Meta:
        model = Device
        fields = ["id", "name", "token_prefix", "created_at", "last_seen_at", "online", "client_version", "providers"]
        read_only_fields = ["id", "token_prefix", "created_at", "last_seen_at", "client_version"]

    def validate_name(self, value: str) -> str:
        value = value.strip()
        if not value:
            raise serializers.ValidationError("Name cannot be blank.")
        owner = self.context["request"].user
        clash = Device.objects.filter(owner=owner, name__iexact=value)
        if self.instance is not None:
            clash = clash.exclude(pk=self.instance.pk)
        if clash.exists():
            raise serializers.ValidationError("You already have a device with this name.")
        return value
