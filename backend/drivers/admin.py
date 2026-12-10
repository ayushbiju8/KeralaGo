from django.contrib import admin
from django.utils import timezone
from .models import DriverProfile, DriverCurrentLocation, DriverDocument, ApprovalStatus


class DriverDocumentInline(admin.TabularInline):
    model = DriverDocument
    extra = 0
    fields = ("document_type", "document_number", "file_url", "review_status", "is_current")
    readonly_fields = ("created_at",)


class DriverCurrentLocationInline(admin.StackedInline):
    model = DriverCurrentLocation
    can_delete = False
    max_num = 1
    readonly_fields = ("recorded_at", "created_at", "updated_at")


@admin.register(DriverProfile)
class DriverProfileAdmin(admin.ModelAdmin):
    list_display = (
        "user",
        "license_number",
        "aadhaar_last4",
        "is_aadhaar_verified",
        "is_dl_verified",
        "approval_status",
        "needs_manual_review",
        "scheduled_approval_at",
        "is_online",
        "created_at",
    )
    list_filter = ("approval_status", "needs_manual_review", "is_aadhaar_verified", "is_dl_verified", "is_online", "created_at")
    search_fields = ("user__mobile_number", "user__full_name", "license_number", "aadhaar_last4")
    ordering = ("-created_at",)
    readonly_fields = ("id", "created_at", "updated_at")
    inlines = [DriverCurrentLocationInline, DriverDocumentInline]
    actions = ["approve_selected_drivers", "suspend_selected_drivers"]

    @admin.action(description="Approve selected drivers for hailing")
    def approve_selected_drivers(self, request, queryset):
        queryset.update(
            approval_status=ApprovalStatus.APPROVED,
            approved_by=request.user,
            approved_at=timezone.now()
        )

    @admin.action(description="Reject / Suspend selected drivers")
    def suspend_selected_drivers(self, request, queryset):
        queryset.update(approval_status=ApprovalStatus.REJECTED, is_online=False)


@admin.register(DriverCurrentLocation)
class DriverCurrentLocationAdmin(admin.ModelAdmin):
    list_display = ("driver", "latitude", "longitude", "accuracy_meters", "recorded_at")
    search_fields = ("driver__user__mobile_number", "driver__license_number")
    readonly_fields = ("id", "recorded_at", "created_at", "updated_at")


@admin.register(DriverDocument)
class DriverDocumentAdmin(admin.ModelAdmin):
    list_display = ("driver", "document_type", "document_number", "verification_provider", "review_status", "is_current", "reviewed_by", "created_at")
    list_filter = ("document_type", "review_status", "verification_provider", "is_current")
    search_fields = ("driver__user__mobile_number", "document_number")
    readonly_fields = ("id", "created_at", "updated_at")
    ordering = ("-created_at",)
    actions = ["approve_selected_documents", "reject_selected_documents"]

    @admin.action(description="Approve selected KYC documents")
    def approve_selected_documents(self, request, queryset):
        queryset.update(
            review_status=ApprovalStatus.APPROVED,
            reviewed_by=request.user,
            reviewed_at=timezone.now()
        )

    @admin.action(description="Reject selected KYC documents")
    def reject_selected_documents(self, request, queryset):
        queryset.update(
            review_status=ApprovalStatus.REJECTED,
            reviewed_by=request.user,
            reviewed_at=timezone.now(),
            rejection_reason="Admin manual review rejected"
        )
