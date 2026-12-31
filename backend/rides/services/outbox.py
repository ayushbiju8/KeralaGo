import json
import urllib.request
import urllib.error
from datetime import timedelta
from django.conf import settings
from django.db import transaction
from django.utils import timezone
from rides.models import TelemetryEvent, RideOffer, OfferStatus, RideStatus


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def transmit(path, payload):
    secret = getattr(settings, 'TELEMETRY_INTERNAL_SECRET', '')
    if not secret:
        return False
    base_url = settings.TELEMETRY_ENGINE_URL.rstrip('/')
    if not settings.DEBUG and not base_url.startswith('https://'):
        return False
    try:
        req = urllib.request.Request(base_url + path, data=json.dumps(payload).encode(),
            headers={'Content-Type': 'application/json', 'X-Telemetry-Secret': secret}, method='POST')
        with urllib.request.build_opener(NoRedirect).open(req, timeout=2) as response:
            return 200 <= response.status < 300
    except (OSError, ValueError, urllib.error.URLError):
        return False


def deliver_due(limit=30):
    for _ in range(limit):
        now = timezone.now()
        with transaction.atomic():
            event = TelemetryEvent.objects.select_for_update(skip_locked=True).filter(delivered_at=None,
                expires_at__gt=now, next_attempt_at__lte=now).order_by('created_at').first()
            if not event:
                return
            event.attempts += 1
            event.next_attempt_at = now + timedelta(seconds=min(60, 2**min(event.attempts, 6)))
            event.save(update_fields=['attempts', 'next_attempt_at'])
        if event.path == 'push:ride-offer':
            sent = transmit_offer_push(event.payload)
        else:
            sent = transmit(event.path, {**event.payload, 'eventId': str(event.pk)})
        if sent:
            TelemetryEvent.objects.filter(pk=event.pk, delivered_at__isnull=True).update(delivered_at=timezone.now())


def transmit_offer_push(payload):
    from api.notifications import notify_user
    from rides.services.dispatch import validate_current_offer
    offer = RideOffer.objects.select_related('attempt__ride','attempt__ride__vehicle_category','driver').filter(
        pk=payload.get('offerId'),status=OfferStatus.OPEN,expires_at__gt=timezone.now(),
        attempt__closed_at__isnull=True,attempt__ride__status=RideStatus.REQUESTED,
    ).first()
    if not offer:
        return True  # expired/closed events need no delivery
    profile = getattr(offer.driver,'driver_profile',None)
    if not validate_current_offer(profile,offer.attempt.ride,offer):
        return True
    if not getattr(getattr(offer.driver,'profile',None),'push_token',None):
        return True
    return notify_user(offer.driver,'New nearby ride request','Open Tazki to review your offer.',
        data={'type':'NEW_RIDE_OFFER','rideId':str(offer.attempt.ride_id),'offerId':offer.pk},
        channel_id='ride-offers',sound='default')

def prune_transport_events(now=None):
    """Outbox payloads are transport copies, not historical ride/financial records."""
    cutoff = (now or timezone.now()) - timedelta(days=1)
    ids = list(TelemetryEvent.objects.filter(expires_at__lt=cutoff).values_list('pk',flat=True)[:500])
    if ids:
        TelemetryEvent.objects.filter(pk__in=ids).delete()
