from django.urls import path
from rest_framework.routers import SimpleRouter

from . import views

router = SimpleRouter()
router.register("generations", views.GenerationViewSet, basename="generation")

urlpatterns = [
    *router.urls,
    path("images/<int:pk>/file/", views.ImageFileView.as_view(), name="image-file"),
    path("device/generations/", views.DeviceGenerationView.as_view(), name="device-generations"),
    path("device/generations/<int:pk>/images/", views.DeviceImageUploadView.as_view(), name="device-images"),
]
