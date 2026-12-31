"""Persistent, bounded dispatch. The database, not websocket messages, owns offers."""
import hashlib
import hmac
import math
import secrets
from datetime import timedelta
from decimal import Decimal

from django.conf import settings
from django.db import transaction
from django.db.models import Max
from django.utils import timezone

from accounts.models import UserRole
from drivers.models import DriverProfile, ApprovalStatus
from rides.models import (DispatchAttempt, RideOffer, OfferStatus, Ride, RideStatus,
                          RideCancellation, CancelledBy, StopType, TelemetryEvent)
from vehicles.models import Vehicle

ACTIVE_ASSIGNED = (RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS)
GPS_TTL_SECONDS = 30
ROUND_INTERVAL = 8
SEARCH_SECONDS = 30
MAX_PER_ROUND = 10


def within_service_area(latitude, longitude):
    # Boundaries are deployment-owned; no inferred legal operating area.
    raw = getattr(settings, 'DISPATCH_SERVICE_BOUNDS', '')
    if not raw:
        return bool(settings.DEBUG)
    try:
        lo_lat, lo_lng, hi_lat, hi_lng = map(float, raw.split(','))
        if not all(math.isfinite(v) for v in (lo_lat,lo_lng,hi_lat,hi_lng)):
            return False
        return -90 <= lo_lat <= float(latitude) <= hi_lat <= 90 and -180 <= lo_lng <= float(longitude) <= hi_lng <= 180
    except (TypeError,ValueError):
        return False


def distance_km(lat1, lon1, lat2, lon2):
    values = [float(v) for v in (lat1, lon1, lat2, lon2)]
    a_lat, a_lng, b_lat, b_lng = values
    if not all(math.isfinite(v) for v in values) or not (
        -90 <= a_lat <= 90 and -90 <= b_lat <= 90 and -180 <= a_lng <= 180 and -180 <= b_lng <= 180
    ):
        raise ValueError("Invalid coordinates")
    d_lat, d_lon = map(math.radians, (b_lat - a_lat, b_lng - a_lng))
    a = math.sin(d_lat / 2)**2 + math.cos(math.radians(a_lat))*math.cos(math.radians(b_lat))*math.sin(d_lon/2)**2
    return 6371 * 2 * math.asin(math.sqrt(max(0, min(1, a))))


def approved_profile(profile):
    # Import lazily so migrations don't depend on the compliance service initialization.
    from drivers.services.compliance import driver_is_eligible
    return bool(profile and profile.user.is_active and profile.user.role == UserRole.DRIVER
                and profile.approval_status == ApprovalStatus.APPROVED and driver_is_eligible(profile))


def eligible_vehicle(profile, category_id=None):
    qs = Vehicle.objects.filter(driver=profile, is_active=True, category__is_active=True)
    if category_id:
        qs = qs.filter(category_id=category_id)
    return qs.select_related('category').first()


def driver_match(profile, pickup_lat, pickup_lng, *, category_id=None, women_only=False, radius=5, now=None):
    now = now or timezone.now()
    if not approved_profile(profile) or not profile.is_online:
        return None
    if women_only and getattr(getattr(profile.user, 'profile', None), 'gender', None) != 'FEMALE':
        return None
    if not eligible_vehicle(profile, category_id):
        return None
    if Ride.objects.filter(driver_id=profile.user_id, status__in=ACTIVE_ASSIGNED).exists():
        return None
    loc = getattr(profile, 'current_location', None)
    gps_clock = getattr(profile,'gps_clock',None)
    if not gps_clock or not now-timedelta(seconds=GPS_TTL_SECONDS) <= gps_clock.last_fix_at <= now+timedelta(seconds=2):
        return None
    if not loc or not now - timedelta(seconds=GPS_TTL_SECONDS) <= loc.recorded_at <= now + timedelta(seconds=2):
        return None
    if loc.accuracy_meters is None or not 0 <= loc.accuracy_meters <= 100:
        return None
    if not within_service_area(pickup_lat,pickup_lng) or not within_service_area(loc.latitude,loc.longitude):
        return None
    try:
        dist = distance_km(pickup_lat, pickup_lng, loc.latitude, loc.longitude)
    except (TypeError, ValueError):
        return None
    return dist if dist <= radius else None


def find_candidates(pickup_lat, pickup_lng, *, category_id=None, women_only=False, radius=5, excluded_ids=(), now=None):
    now = now or timezone.now()
    radius = min(5, max(0, radius))
    # Latitude-box prefilter before exact geodesic scoring.
    profiles = DriverProfile.objects.filter(
        is_online=True, approval_status=ApprovalStatus.APPROVED, user__is_active=True,
        current_location__recorded_at__gte=now-timedelta(seconds=GPS_TTL_SECONDS),
        gps_clock__last_fix_at__gte=now-timedelta(seconds=GPS_TTL_SECONDS),
        current_location__latitude__range=(float(pickup_lat)-radius/109, float(pickup_lat)+radius/109),
    ).exclude(user_id__in=list(excluded_ids)).select_related('user', 'user__profile', 'current_location','gps_clock')
    results = []
    for profile in profiles:
        dist = driver_match(profile, pickup_lat, pickup_lng, category_id=category_id,
                            women_only=women_only, radius=radius, now=now)
        if dist is not None:
            results.append((profile, dist))
    return sorted(results, key=lambda item: (item[1], str(item[0].user_id)))


def coarse_driver_id(viewer_id, driver_id, now):
    # Rotate daily; customer discovery never exposes actual driver identity.
    return hmac.new(settings.SECRET_KEY.encode(), f'{viewer_id}:{driver_id}:{now.date()}'.encode(),
                    hashlib.sha256).hexdigest()[:24]


def queue_event(path, payload, expires_at=None):
    now = timezone.now()
    return TelemetryEvent.objects.create(path=path, payload=payload,
        expires_at=expires_at or now + timedelta(minutes=10))


def offer_payload(offer):
    ride = offer.attempt.ride
    pickup = ride.stops.get(stop_type=StopType.PICKUP)
    dest = ride.stops.get(stop_type=StopType.DESTINATION)
    # Before assignment, no passenger name, address, identifying PIN or exact GPS.
    gross = ride.estimated_fare or Decimal('0')
    from payments.services.fare_service import driver_net_for_ride
    driver_net = driver_net_for_ride(ride)
    payment = ride.payments.order_by('-created_at').first()
    return {
        'rideId': str(ride.id), 'dbId': str(ride.id), 'displayId': f'KL-TRIP-{str(ride.id)[:6].upper()}',
        'offerId': offer.pk, 'attempt': offer.attempt.number, 'expiresAt': offer.expires_at.isoformat(),
        'pickup': {'title': 'Approximate pickup', 'address': '', 'lat': round(float(pickup.latitude), 3), 'lng': round(float(pickup.longitude), 3)},
        'destination': {'title': 'Approximate destination', 'address': '', 'lat': round(float(dest.latitude), 3), 'lng': round(float(dest.longitude), 3)},
        'fare': float(gross), 'grossFare': float(gross), 'driverNetEarnings': float(driver_net),
        'distanceToCustomerKm': round(float(offer.distance_km), 2), 'distanceKm': float(ride.estimated_distance_km or 0),
        'tripDistanceKm': float(ride.estimated_distance_km or 0), 'durationMins': ride.estimated_duration_minutes or 0,
        'category': ride.vehicle_category.code.lower(), 'categoryName': ride.vehicle_category.name,
        'paymentMethod': payment.payment_method if payment else 'CASH', 'createdAt': offer.created_at.isoformat(),
    }


def start_attempt(ride, *, previous_driver=None, reason='', now=None):
    now = now or timezone.now()
    number = (ride.dispatch_attempts.aggregate(last=Max('number'))['last'] or 0) + 1
    return DispatchAttempt.objects.create(ride=ride, number=number, started_at=now,
        deadline_at=now+timedelta(seconds=SEARCH_SECONDS), next_round_at=now,
        previous_driver=previous_driver, reason=str(reason)[:300])


def close_attempt(ride, *, accepted_offer=None, reason='closed', now=None, expired=False):
    now = now or timezone.now()
    attempt = ride.dispatch_attempts.filter(closed_at__isnull=True).first()
    if not attempt:
        return
    others = attempt.offers.filter(status=OfferStatus.OPEN)
    if accepted_offer:
        others = others.exclude(pk=accepted_offer.pk)
        accepted_offer.status = OfferStatus.ACCEPTED
        accepted_offer.closed_at = now
        accepted_offer.save(update_fields=['status', 'closed_at'])
    targets = [str(x) for x in others.values_list('driver_id', flat=True)]
    others.update(status=OfferStatus.EXPIRED if expired else OfferStatus.CLOSED, closed_at=now, reason=reason)
    attempt.closed_at = now
    attempt.save(update_fields=['closed_at'])
    if targets:
        queue_event('/api/rides/offers-closed', {'rideId': str(ride.id), 'driverIds': targets,
                    'status': 'ACCEPTED' if accepted_offer else 'CANCELLED','attempt':attempt.number})


@transaction.atomic
def advance_attempt(attempt_id, now=None):
    now = now or timezone.now()
    # Lock ride before attempt; accept/cancel use the same lock order.
    attempt_ref = DispatchAttempt.objects.filter(pk=attempt_id).values('ride_id').first()
    if not attempt_ref:
        return 0
    ride = Ride.objects.select_for_update().get(pk=attempt_ref['ride_id'])
    attempt = DispatchAttempt.objects.select_for_update().filter(pk=attempt_id, closed_at__isnull=True).first()
    if not attempt or ride.status != RideStatus.REQUESTED or ride.driver_id:
        return 0
    if now >= attempt.deadline_at:
        close_attempt(ride, reason='No eligible driver accepted', now=now, expired=True)
        ride.status = RideStatus.CANCELLED
        ride.save(update_fields=['status', 'updated_at'])
        RideCancellation.objects.get_or_create(ride=ride, defaults={
            'cancelled_by': CancelledBy.SYSTEM, 'reason': 'NO_DRIVER_AVAILABLE', 'cancellation_charge': 0})
        queue_event('/api/rides/status-update', {'rideId': str(ride.id), 'status': 'CANCELLED',
                    'version': ride.updated_at.isoformat(), 'reason': 'NO_DRIVER_AVAILABLE'})
        return 0
    if attempt.next_round_at > now:
        return 0
    elapsed = max(0, (now-attempt.started_at).total_seconds())
    radius = min(5, 2 + int(elapsed // ROUND_INTERVAL))
    pickup = ride.stops.filter(stop_type=StopType.PICKUP).first()
    offered = 0
    if pickup:
        prior = list(attempt.offers.values_list('driver_id', flat=True))
        prior += list(ride.dispatch_attempts.exclude(previous_driver=None).values_list('previous_driver_id', flat=True))
        prior += list(RideOffer.objects.filter(attempt__ride=ride,status=OfferStatus.DECLINED).values_list('driver_id',flat=True))
        candidates = find_candidates(pickup.latitude, pickup.longitude, category_id=ride.vehicle_category_id,
            women_only=ride.vehicle_category.is_womens_only, radius=radius, excluded_ids=prior, now=now)
        for profile, distance in candidates[:MAX_PER_ROUND]:
            offer, created = RideOffer.objects.get_or_create(attempt=attempt, driver=profile.user,
                defaults={'distance_km': Decimal(str(round(distance, 3))), 'created_at': now,
                          'expires_at': attempt.deadline_at})
            if created:
                offered += 1
                queue_event('/api/rides/dispatch', {**offer_payload(offer), 'driverIds': [str(profile.user_id)]},
                            expires_at=attempt.deadline_at)
                if getattr(getattr(profile.user,'profile',None),'push_token',None):
                    queue_event('push:ride-offer', {'offerId':offer.pk},
                                expires_at=attempt.deadline_at)
    attempt.next_round_at = min(attempt.deadline_at, attempt.started_at+timedelta(seconds=(int(elapsed//ROUND_INTERVAL)+1)*ROUND_INTERVAL))
    attempt.save(update_fields=['next_round_at'])
    return offered


def advance_due(now=None, limit=30):
    now = now or timezone.now()
    attempts = list(DispatchAttempt.objects.filter(closed_at__isnull=True,
        next_round_at__lte=now).order_by('next_round_at').values_list('pk', flat=True)[:limit])
    return sum(advance_attempt(pk, now) for pk in attempts)


def open_offers(driver, now=None):
    now = now or timezone.now()
    return RideOffer.objects.filter(driver=driver, status=OfferStatus.OPEN, expires_at__gt=now,
        attempt__closed_at__isnull=True, attempt__ride__status=RideStatus.REQUESTED,
        attempt__ride__driver__isnull=True).select_related('attempt__ride__vehicle_category')


def current_offer(driver, ride, now=None):
    return open_offers(driver, now).filter(attempt__ride=ride).first()


def validate_current_offer(profile, ride, offer, now=None):
    now = now or timezone.now()
    if not offer or offer.expires_at <= now or offer.status != OfferStatus.OPEN:
        return False
    pickup = ride.stops.filter(stop_type=StopType.PICKUP).first()
    radius = min(5, 2 + int(max(0, (now-offer.attempt.started_at).total_seconds()) // ROUND_INTERVAL))
    return bool(pickup and driver_match(profile, pickup.latitude, pickup.longitude,
        category_id=ride.vehicle_category_id, women_only=ride.vehicle_category.is_womens_only,
        radius=radius, now=now) is not None)


@transaction.atomic
def expire_legacy_requests(now=None):
    """Retain old requests and every payment/history row rather than deletion."""
    now = now or timezone.now()
    ids = list(Ride.objects.filter(status=RideStatus.REQUESTED, driver__isnull=True,
        dispatch_attempts__isnull=True, created_at__lte=now-timedelta(seconds=SEARCH_SECONDS)).values_list('pk', flat=True)[:100])
    for ride in Ride.objects.select_for_update().filter(pk__in=ids, status=RideStatus.REQUESTED):
        ride.status = RideStatus.CANCELLED
        ride.save(update_fields=['status', 'updated_at'])
        RideCancellation.objects.get_or_create(ride=ride, defaults={
            'cancelled_by': CancelledBy.SYSTEM, 'reason': 'NO_DRIVER_AVAILABLE', 'cancellation_charge': 0})
    return len(ids)


def new_pin():
    return f'{secrets.randbelow(10000):04d}'
