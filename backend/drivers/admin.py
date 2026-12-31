from django.contrib import admin
from .models import DriverProfile, DriverCurrentLocation, DriverDocument


class ReadOnlyAdmin(admin.ModelAdmin):
    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(DriverProfile)
class DriverProfileAdmin(ReadOnlyAdmin):
    list_display = ("id", "approval_status", "needs_manual_review", "is_online", "created_at")
    list_filter = ("approval_status", "needs_manual_review", "is_online")
    fields = list_display
    readonly_fields = list_display


@admin.register(DriverDocument)
class DriverDocumentAdmin(ReadOnlyAdmin):
    list_display = ("id", "document_type", "verification_provider", "review_status", "is_current", "created_at")
    list_filter = ("document_type", "review_status")
    fields = list_display
    readonly_fields = list_display


@admin.register(DriverCurrentLocation)
class DriverCurrentLocationAdmin(ReadOnlyAdmin):
    # Avoid exposing exact GPS via a general Django admin listing.
    list_display = ("id", "recorded_at")
    fields = list_display
    readonly_fields = list_display
