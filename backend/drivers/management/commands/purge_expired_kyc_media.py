from django.core.management.base import BaseCommand
from django.db import transaction
from django.utils import timezone
from drivers.models import DriverDocumentEvidence


class Command(BaseCommand):
    help = "Report expired encrypted evidence, or purge ciphertext with an explicit --apply authorization. Metadata remains."

    def add_arguments(self, parser):
        parser.add_argument("--apply", action="store_true")

    def handle(self, *args, **options):
        now = timezone.now()
        with transaction.atomic():
            expired = DriverDocumentEvidence.objects.filter(expires_at__lte=now, deleted_at__isnull=True)
            count = expired.count()
            if options["apply"]:
                expired.update(ciphertext=b"", deleted_at=now)
            self.stdout.write(f"{count} expired private evidence record(s); " + ("purged" if options["apply"] else "dry-run only"))
