from rest_framework import viewsets

from .models import Prompt
from .serializers import PromptSerializer


class PromptViewSet(viewsets.ModelViewSet):
    """The user's prompt library. `?search=` matches title and text; `?tag=` one tag."""

    serializer_class = PromptSerializer
    http_method_names = ["get", "post", "patch", "delete", "head", "options"]

    def get_queryset(self):
        qs = Prompt.objects.filter(owner=self.request.user)
        params = self.request.query_params
        if params.get("search"):
            term = params["search"].strip()
            qs = qs.filter(title__icontains=term) | qs.filter(text__icontains=term)
        if params.get("tag"):
            qs = qs.filter(tags__contains=[params["tag"].strip()])
        if params.get("provider"):
            qs = qs.filter(provider=params["provider"])
        return qs

    def perform_create(self, serializer):
        serializer.save(owner=self.request.user)
