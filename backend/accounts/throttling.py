"""Persistent, tenant-independent safety limits without trusting forwarded IPs."""
import hashlib
import hmac
from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from .models import AuthThrottleBucket


def consume_limit(scope, identifier, limit, minutes):
    key = hmac.new(settings.SECRET_KEY.encode(), f'{scope}:{identifier}'.encode(), hashlib.sha256).hexdigest()
    now = timezone.now()
    with transaction.atomic():
        bucket, _ = AuthThrottleBucket.objects.select_for_update().get_or_create(
            key=key, defaults={'window_started_at': now})
        if bucket.window_started_at <= now - timedelta(minutes=minutes):
            bucket.window_started_at = now
            bucket.count = 0
        if bucket.count >= limit:
            return False
        bucket.count += 1
        bucket.save(update_fields=['count', 'window_started_at'])
        return True


def address(request):
    # Trust a normalized IP only if the server/proxy supplies REMOTE_ADDR.
    # Never trust arbitrary user-supplied X-Forwarded-For.
    return request.META.get('REMOTE_ADDR') or 'unknown'
