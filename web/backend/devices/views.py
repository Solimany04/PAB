from django.db import transaction
from rest_framework import mixins, status, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from . import link
from .models import Device
from .serializers import DeviceSerializer


class DeviceViewSet(
    mixins.ListModelMixin,
    mixins.RetrieveModelMixin,
    mixins.UpdateModelMixin,
    mixins.DestroyModelMixin,
    viewsets.GenericViewSet,
):
    """The user's PCs. Creating or rotating returns the clear-text token once."""

    serializer_class = DeviceSerializer
    pagination_class = None  # a user has a handful of devices
    http_method_names = ["get", "post", "patch", "delete", "head", "options"]

    def get_queryset(self):
        return Device.objects.filter(owner=self.request.user).prefetch_related("provider_statuses")

    def create(self, request):
        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        device, token = Device.create_with_token(request.user, serializer.validated_data["name"])
        return Response({"device": self.get_serializer(device).data, "token": token}, status=status.HTTP_201_CREATED)

    @action(detail=True, methods=["post"], url_path="rotate-token")
    def rotate_token(self, request, pk=None):
        device = self.get_object()
        with transaction.atomic():
            token = device.set_token()
            device.save(update_fields=["token_hash", "token_prefix"])
        link.disconnect(device, code=link.CLOSE_TOKEN_ROTATED)
        return Response({"device": self.get_serializer(device).data, "token": token})

    def perform_destroy(self, instance):
        link.disconnect(instance, code=link.CLOSE_REVOKED)
        instance.delete()
