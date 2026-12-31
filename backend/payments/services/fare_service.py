"""Server-owned fare snapshots and route verification."""
import math
import re
from datetime import timedelta
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

import requests
from django.conf import settings
from django.db import models
from django.utils import timezone

from payments.models import FareQuote
from rides.models import Coupon, RideFare
from vehicles.models import VehicleCategory

CENT = Decimal("0.01")
COORD = Decimal("0.000001")
ACTIVE_TYPES = ('STANDARD', 'AUTO', 'BIKE', 'PINK')
ALIASES = {'ride': 'STANDARD', 'car': 'STANDARD', 'cab': 'STANDARD', 'sedan': 'STANDARD',
           'standard': 'STANDARD', 'auto': 'AUTO', 'bike': 'BIKE', 'pink': 'PINK',
           'pink_cab': 'PINK', 'pink_ride': 'PINK', 'she': 'PINK', 'women': 'PINK'}


class FareError(ValueError):
    pass


def money(value):
    return Decimal(value).quantize(CENT, rounding=ROUND_HALF_UP)


def coordinates(*values):
    if len(values) != 4:
        raise FareError("Pickup and destination coordinates are required.")
    result = []
    for val, limit in zip(values, (90, 180, 90, 180)):
        try:
            dec = Decimal(str(val))
            if not dec.is_finite() or abs(dec) > limit:
                raise ValueError()
            result.append(dec.quantize(COORD))
        except (TypeError, ValueError, InvalidOperation):
            raise FareError("Invalid pickup or destination coordinates.") from None
    if result[:2] == result[2:]:
        raise FareError("Pickup and destination must be different.")
    return tuple(result)


def server_route(coords):
    """Google Routes server key, with explicit synthetic estimator for development only."""
    plat, plng, dlat, dlng = (float(v) for v in coords)
    key = getattr(settings, 'TAZKI_ROUTES_API_KEY', '')
    if key:
        try:
            response = requests.post(
                'https://routes.googleapis.com/directions/v2:computeRoutes',
                headers={'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration'},
                json={'origin': {'location': {'latLng': {'latitude': plat, 'longitude': plng}}},
                      'destination': {'location': {'latLng': {'latitude': dlat, 'longitude': dlng}}},
                      'travelMode': 'DRIVE', 'routingPreference': 'TRAFFIC_UNAWARE'},
                timeout=(3, 6),
            )
            response.raise_for_status()
            route = response.json()['routes'][0]
            meters = Decimal(str(route['distanceMeters']))
            duration = str(route['duration'])
            if not re.fullmatch(r'\d+(?:\.\d+)?s', duration) or not meters.is_finite() or not 0 < meters <= 1000000:
                raise ValueError()
            seconds = Decimal(duration[:-1])
            if not 0 < seconds <= 172800:
                raise ValueError()
            return max(CENT, money(meters / 1000)), max(1, math.ceil(seconds / 60)), 'GOOGLE_ROUTES'
        except (requests.RequestException, KeyError, IndexError, TypeError, ValueError, InvalidOperation):
            raise FareError("Route pricing is temporarily unavailable. Please retry.") from None
    if getattr(settings, 'TAZKI_ALLOW_ESTIMATED_ROUTES', False):
        a1, a2 = math.radians(plat), math.radians(dlat)
        dphi, dlam = a2-a1, math.radians(dlng-plng)
        a = math.sin(dphi/2)**2 + math.cos(a1)*math.cos(a2)*math.sin(dlam/2)**2
        km = max(CENT, money(Decimal(str(6371 * 2 * math.asin(math.sqrt(min(1, max(0, a))))))))
        if km > 1000:
            raise FareError("Ride route is not supported.")
        return km, max(1, math.ceil(km * Decimal("2.8"))), 'ESTIMATED_DEV'
    raise FareError("Server route pricing has not been configured.")


def resolve_category(raw):
    code = str(raw or '').strip().lower()
    qs = VehicleCategory.objects.filter(is_active=True, service_type__in=ACTIVE_TYPES)
    category = qs.filter(code__iexact=code).first()
    if category:
        # Preserve exclusion of Pink-only vehicles from ordinary service codes.
        if category.is_womens_only and code not in ALIASES_PINK:
            return None
        if code in ALIASES and category.service_type != ALIASES[code]:
            return None
        return category
    mapped = ALIASES.get(code)
    if not mapped:
        return None
    return qs.filter(service_type=mapped, is_womens_only=(mapped=='PINK')).order_by('display_order', 'id').first()


ALIASES_PINK = {k for k, v in ALIASES.items() if v == 'PINK'}


def active_coupon(raw, now):
    if not raw:
        return None
    coupon = Coupon.objects.filter(code__iexact=str(raw).strip(), is_active=True,
        valid_from__lte=now).filter(models.Q(valid_to__gt=now) | models.Q(valid_to__isnull=True)).first()
    if not coupon:
        raise FareError("Coupon is invalid or expired.")
    return coupon


def issue_quotes(customer, coords, requested_category=None, coupon_code=None):
    now = timezone.now()
    coupon = active_coupon(coupon_code, now)
    distance, duration, source = server_route(coords)
    if requested_category:
        cat = resolve_category(requested_category)
        if not cat:
            raise FareError("Requested vehicle category is unavailable.")
        categories = [cat]
    else:
        categories = VehicleCategory.objects.filter(is_active=True, service_type__in=ACTIVE_TYPES).order_by('display_order')
    results = []
    for cat in categories:
        cfg = cat.fare_configs.filter(effective_from__lte=now).filter(
            models.Q(effective_to__isnull=True) | models.Q(effective_to__gt=now)).order_by('-effective_from', '-created_at').first()
        if not cfg:
            continue
        dist = money(distance * cfg.per_km_rate)
        time = money(Decimal(duration) * cfg.per_minute_rate)
        base = max(cfg.base_fare, cfg.minimum_fare - dist - time)
        pre_discount = money(base + dist + time)
        discount = Decimal('0.00')
        if coupon:
            if coupon.flat_discount_amount > 0:
                discount = coupon.flat_discount_amount
            else:
                discount = min(money(pre_discount * coupon.discount_percent / 100), coupon.max_discount_amount)
            # Current collection flow requires a positive amount.
            discount = max(Decimal('0'), min(discount, pre_discount-CENT))
        gross = money(pre_discount-discount)
        if not CENT <= gross < Decimal('10000000000'):
            continue
        comm = money(gross * cfg.platform_commission_percent / 100)
        quote = FareQuote.objects.create(customer=customer, category=cat, fare_config=cfg,
            coupon=coupon, pickup_lat=coords[0], pickup_lng=coords[1], dest_lat=coords[2], dest_lng=coords[3],
            distance_km=distance, duration_minutes=duration, route_source=source, base_fare=base,
            distance_charge=dist, duration_charge=time, discount=discount, gross_fare=gross,
            platform_commission=comm, driver_net=gross-comm,
            expires_at=now+timedelta(minutes=5))
        results.append((cat, quote))
    if not results:
        raise FareError("No approved fare tariff is configured for this service.")
    return distance, duration, results


def lock_quote(customer, quote_id, category, coords, coupon_code):
    """Caller must be in transaction; check all immutable quote bindings before booking."""
    try:
        q = FareQuote.objects.select_for_update().filter(pk=quote_id, customer=customer).first()
    except (ValueError, TypeError, InvalidOperation):
        q = None
    except Exception as exc:
        from django.core.exceptions import ValidationError
        if isinstance(exc, ValidationError):
            q = None
        else:
            raise
    if not q or q.ride_id or q.expires_at <= timezone.now():
        raise FareError("Fare quote missing, expired or already used. Get a new quote.")
    if q.category_id != category.id or (q.pickup_lat,q.pickup_lng,q.dest_lat,q.dest_lng) != coords:
        raise FareError("Quote location or vehicle changed. Get a new quote.")
    expected_coupon = q.coupon.code.lower() if q.coupon else ''
    if expected_coupon != str(coupon_code or '').strip().lower():
        raise FareError("Coupon changed. Get a new quote.")
    return q


def consume_quote(quote, ride):
    quote.ride = ride
    quote.save(update_fields=['ride'])
    RideFare.objects.create(ride=ride, base_fare=quote.base_fare,
        distance_charge=quote.distance_charge, duration_charge=quote.duration_charge,
        discount=quote.discount, gross_fare=quote.gross_fare)


def driver_net_for_ride(ride):
    # Legacy data may be displayed, but never credited without a reviewed quote.
    settlement = getattr(ride, 'settlement', None)
    if settlement:
        return settlement.driver_net_earnings
    quote = getattr(ride, 'fare_quote', None)
    if quote:
        return quote.driver_net
    return Decimal('0.00')
