"""Read-only operational audit, no provider requests or private identifiers in output."""
import json
from django.core.management.base import BaseCommand
from django.db.models import Sum
from payments.models import PaymentIntent, IntentStatus, MoneyPosting, CustomerWallet, PaymentPurpose
from rides.models import RideSettlement


class Command(BaseCommand):
    help = "Report unreconciled financial records before enabling financial features."

    def handle(self, *args, **options):
        missing_posts = []
        captured = PaymentIntent.objects.filter(status__in=[IntentStatus.CAPTURED, IntentStatus.REFUNDED])
        for intent in captured.iterator():
            source = f'ride-settled:{intent.ride_id}' if intent.purpose == PaymentPurpose.RIDE else f'captured:{intent.pk}'
            if not MoneyPosting.objects.filter(intent=intent, source_key=source).exists():
                missing_posts.append(intent.pk)
        wallet_mismatches = 0
        for wallet in CustomerWallet.objects.filter(reconciliation_required=False).iterator():
            ledger = MoneyPosting.objects.filter(owner=wallet.user).aggregate(total=Sum('wallet_delta'))['total'] or 0
            if wallet.balance != ledger:
                wallet_mismatches += 1
        result = {
            'creating_orders':PaymentIntent.objects.filter(status=IntentStatus.CREATING).count(),
            'pending_orders':PaymentIntent.objects.filter(status=IntentStatus.PENDING).count(),
            'quarantined_wallets':CustomerWallet.objects.filter(reconciliation_required=True).count(),
            'legacy_settlements':RideSettlement.objects.filter(ride__fare_quote__isnull=True).count(),
            'missing_capture_postings':len(missing_posts),
            'wallet_balance_mismatches':wallet_mismatches,
        }
        self.stdout.write(json.dumps(result, sort_keys=True))
