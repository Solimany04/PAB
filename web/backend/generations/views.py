import hashlib

from django.conf import settings
from django.db import transaction
from django.http import FileResponse, Http404
from django.utils import timezone
from PIL import Image, UnidentifiedImageError
from rest_framework import mixins, permissions, status, viewsets
from rest_framework.decorators import action
from rest_framework.parsers import FormParser, MultiPartParser
from rest_framework.response import Response
from rest_framework.views import APIView

from devices.authentication import DeviceTokenAuthentication, IsDevice

from . import dispatch, signing
from .events import broadcast_generation
from .models import GeneratedImage, Generation
from .serializers import (
    GeneratedImageSerializer,
    GenerationCreateSerializer,
    GenerationSerializer,
    ImageUploadSerializer,
    LocalGenerationSerializer,
)

# Pillow format -> MIME type the dashboard accepts (docs/DASHBOARD.md).
ALLOWED_FORMATS = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp", "GIF": "image/gif"}


class GenerationViewSet(
    mixins.ListModelMixin,
    mixins.RetrieveModelMixin,
    mixins.CreateModelMixin,
    mixins.DestroyModelMixin,
    viewsets.GenericViewSet,
):
    """The user's history: web jobs and jobs reported by their PCs."""

    serializer_class = GenerationSerializer

    def get_queryset(self):
        qs = Generation.objects.filter(owner=self.request.user).prefetch_related("images")
        params = self.request.query_params
        for field in ("provider", "status", "source"):
            if params.get(field):
                qs = qs.filter(**{field: params[field]})
        if params.get("device"):
            try:
                qs = qs.filter(device_id=int(params["device"]))
            except ValueError:
                return qs.none()
        if params.get("search"):
            qs = qs.filter(prompt__icontains=params["search"].strip())
        return qs

    def list(self, request, *args, **kwargs):
        dispatch.expire_offline(request.user.pk)
        return super().list(request, *args, **kwargs)

    def retrieve(self, request, *args, **kwargs):
        dispatch.expire_offline(request.user.pk)
        return super().retrieve(request, *args, **kwargs)

    def create(self, request, *args, **kwargs):
        serializer = GenerationCreateSerializer(data=request.data, context={"request": request})
        serializer.is_valid(raise_exception=True)
        with transaction.atomic():
            generation = serializer.save()
            transaction.on_commit(lambda: dispatch.dispatch(generation.pk))
        generation.refresh_from_db()  # status may already be `sent` once the commit hook ran
        body = GenerationSerializer(generation, context=self.get_serializer_context()).data
        return Response(body, status=status.HTTP_201_CREATED)

    @action(detail=True, methods=["post"])
    def cancel(self, request, pk=None):
        generation = self.get_object()
        if not dispatch.cancel(generation):
            generation.refresh_from_db()
            return Response(
                {"detail": f"This job already ended ({generation.status})."}, status=status.HTTP_409_CONFLICT
            )
        generation.refresh_from_db()
        return Response(self.get_serializer(generation).data)

    def perform_destroy(self, instance):
        dispatch.cancel(instance)  # stop it on the PC if it is still open
        instance.delete()


class ImageFileView(APIView):
    """`GET /images/{id}/file/?e=&s=`: the image bytes, for a signed URL (no auth header needed)."""

    authentication_classes = []
    permission_classes = [permissions.AllowAny]

    def get(self, request, pk: int):
        if not signing.check(pk, request.query_params.get("e"), request.query_params.get("s")):
            raise Http404
        image = GeneratedImage.objects.filter(pk=pk).first()
        if image is None or not image.file:
            raise Http404
        try:
            handle = image.file.open("rb")
        except FileNotFoundError as exc:
            raise Http404 from exc
        response = FileResponse(handle, content_type=image.mime_type)
        response["Cache-Control"] = "private, max-age=3600"
        response["X-Content-Type-Options"] = "nosniff"
        response["Content-Security-Policy"] = "default-src 'none'"  # an image never runs anything
        return response


class DeviceGenerationView(APIView):
    """`POST /device/generations/`: the PC reports a job that ran from Claude (source `local`)."""

    authentication_classes = [DeviceTokenAuthentication]
    permission_classes = [IsDevice]

    def post(self, request):
        serializer = LocalGenerationSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        generation = serializer.save(
            owner=request.user,
            device=request.auth,
            source=Generation.Source.LOCAL,
            finished_at=timezone.now(),
        )
        broadcast_generation(generation)
        return Response({"id": generation.pk}, status=status.HTTP_201_CREATED)


class DeviceImageUploadView(APIView):
    """`POST /device/generations/{id}/images/`: multipart `file` + `method`, one image per call."""

    authentication_classes = [DeviceTokenAuthentication]
    permission_classes = [IsDevice]
    parser_classes = [MultiPartParser, FormParser]

    def post(self, request, pk: int):
        generation = Generation.objects.filter(pk=pk, device=request.auth).first()
        if generation is None:
            raise Http404
        if generation.status == Generation.Status.CANCELLED:
            return Response({"detail": "This job was cancelled."}, status=status.HTTP_409_CONFLICT)
        if generation.images.count() >= settings.PAB_MAX_IMAGES_PER_GENERATION:
            return Response({"detail": "Too many images for one job."}, status=status.HTTP_409_CONFLICT)

        serializer = ImageUploadSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        upload = serializer.validated_data["file"]
        if upload.size > settings.PAB_MAX_IMAGE_BYTES:
            return Response(
                {"file": ["The image is larger than 25 MB."]}, status=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE
            )
        info = _inspect(upload)
        if info is None:
            return Response({"file": ["Not a PNG, JPEG, WebP or GIF image."]}, status=status.HTTP_400_BAD_REQUEST)

        mime, width, height, digest = info
        image = GeneratedImage(
            generation=generation,
            mime_type=mime,
            width=width,
            height=height,
            size_bytes=upload.size,
            sha256=digest,
            method=serializer.validated_data.get("method", ""),
        )
        extension = {"image/jpeg": ".jpg"}.get(mime, "." + mime.split("/")[1])
        image.file.save("upload" + extension, upload, save=False)  # the client's file name is never used
        image.save()
        broadcast_generation(generation)
        return Response(GeneratedImageSerializer(image, context={"request": request}).data, status=201)


def _inspect(upload):
    """(mime, width, height, sha256) from the file's own bytes, or None if it is not an allowed image."""
    try:
        upload.seek(0)
        with Image.open(upload) as img:
            fmt, (width, height) = img.format, img.size
            img.verify()
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
        return None
    if fmt not in ALLOWED_FORMATS:
        return None
    upload.seek(0)
    digest = hashlib.sha256()
    for chunk in upload.chunks():
        digest.update(chunk)
    upload.seek(0)
    return ALLOWED_FORMATS[fmt], width, height, digest.hexdigest()
