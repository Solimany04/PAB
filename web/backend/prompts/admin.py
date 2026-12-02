from django.contrib import admin

from .models import Prompt


@admin.register(Prompt)
class PromptAdmin(admin.ModelAdmin):
    list_display = ["title", "owner", "provider", "updated_at"]
    list_filter = ["provider"]
    search_fields = ["title", "text", "owner__username"]
