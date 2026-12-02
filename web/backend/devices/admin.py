from django.contrib import admin

from .models import Device, ProviderStatus


class ProviderStatusInline(admin.TabularInline):
    model = ProviderStatus
    extra = 0
    readonly_fields = ["provider", "state", "detail", "updated_at"]


@admin.register(Device)
class DeviceAdmin(admin.ModelAdmin):
    list_display = ["name", "owner", "token_prefix", "client_version", "last_seen_at", "created_at"]
    list_filter = ["client_version"]
    search_fields = ["name", "owner__username", "token_prefix"]
    readonly_fields = ["token_prefix", "last_seen_at", "client_version", "created_at"]
    inlines = [ProviderStatusInline]
