"""Provider IDs. Must match server/src/providers.js (a test checks this)."""

from django.db import models


class Provider(models.TextChoices):
    GEMINI = "gemini", "Google Gemini"
    CHATGPT = "chatgpt", "ChatGPT"
    COPILOT = "copilot", "Microsoft Copilot"
    GROK = "grok", "Grok"
