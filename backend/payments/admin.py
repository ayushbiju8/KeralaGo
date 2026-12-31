from django.contrib import admin
from .models import (
    Payment, Payout, DriverLedgerEntry, CustomerWallet, CustomerWalletTransaction,
    FareQuote, MoneyPosting, PaymentIntent, PaymentWebhookEvent, PaymentRefund,
)


class FinancialHistoryAdmin(admin.ModelAdmin):
    """Financial records are append-only via domain services; admin is a review surface."""
    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(Payment)
class PaymentAdmin(FinancialHistoryAdmin):
    list_display = ("id", "ride", "amount", "payment_method", "status", "gateway_reference", "paid_at", "created_at")
    list_filter = ("status", "payment_method", "created_at")


@admin.register(Payout)
class PayoutAdmin(FinancialHistoryAdmin):
    list_display = ("id", "driver", "amount", "status", "gateway_reference", "processed_at", "created_at")


@admin.register(DriverLedgerEntry)
class DriverLedgerEntryAdmin(FinancialHistoryAdmin):
    list_display = ("id", "driver", "entry_type", "amount", "ride", "payout", "created_at")


for model in (CustomerWallet, CustomerWalletTransaction, FareQuote, MoneyPosting, PaymentIntent, PaymentWebhookEvent, PaymentRefund):
    admin.site.register(model, FinancialHistoryAdmin)
