"""Pushes generation changes to the owner's open dashboards (sync code)."""

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer

from devices.link import user_group


def broadcast_generation(generation) -> None:
    from .serializers import GenerationSerializer

    generation = type(generation).objects.prefetch_related("images").get(pk=generation.pk)
    payload = {"type": "generation.updated", "generation": GenerationSerializer(generation, context={}).data}
    async_to_sync(get_channel_layer().group_send)(user_group(generation.owner_id), {"type": "event", "event": payload})
