from rest_framework.routers import SimpleRouter

from .views import PromptViewSet

router = SimpleRouter()
router.register("prompts", PromptViewSet, basename="prompt")

urlpatterns = router.urls
