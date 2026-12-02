from django.contrib import admin

from .models import GeneratedImage, Generation


class GeneratedImageInline(admin.TabularInline):
    model = GeneratedImage
    extra = 0
    readonly_fields = ["file", "mime_type", "width", "height", "size_bytes", "method", "created_at"]


@admin.register(Generation)
class GenerationAdmin(admin.ModelAdmin):
    list_display = ["id", "owner", "provider", "source", "status", "created_at"]
    list_filter = ["provider", "source", "status"]
    search_fields = ["prompt", "owner__username"]
    inlines = [GeneratedImageInline]
