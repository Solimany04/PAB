from django.urls import path

from .consumers import DeviceConsumer, EventsConsumer
from .middleware import DeviceAuthMiddleware, TicketAuthMiddleware

websocket_urlpatterns = [
    path("ws/device/", DeviceAuthMiddleware(DeviceConsumer.as_asgi())),
    path("ws/events/", TicketAuthMiddleware(EventsConsumer.as_asgi())),
]
