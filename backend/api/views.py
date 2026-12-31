import json
import uuid
import math
import random
import re
import urllib.request
from datetime import datetime, timedelta
from decimal import Decimal, InvalidOperation
from django.conf import settings
from django.utils.timesince import timesince
from django.utils import timezone
from django.http import HttpResponse
from django.db import IntegrityError, models, transaction
from django.utils.dateparse import parse_date
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework import status

from accounts.models import User, UserProfile, UserRole, UserSavedLocation, EmergencyContact, RideShareGrant
from drivers.models import DriverProfile, DriverCurrentLocation, ApprovalStatus, DriverDocument, DocumentType
from drivers.services.validators import (
    normalize_and_validate_rc,
    normalize_and_validate_dl,
)
from drivers.services.compliance import driver_is_eligible, suspend_if_ineligible, invalidate_approval, document_is_verified, effective_approval_status
from drivers.views import (
    driver_documents_view, admin_verify_document, kyc_aadhaar_send_otp, kyc_aadhaar_verify_otp,
    kyc_verify_rc, kyc_verify_dl, admin_driver_kyc_list, admin_review_driver_kyc,
)

from vehicles.models import VehicleCategory, Vehicle, VehicleOwnershipType
from rides.models import (
    Ride, RideStop, RideStatus, StopType, RideFare, RideSettlement,
    RideCancellation, CancelledBy, Coupon, FareConfig, RideChatMessage, ShareTaxiPool
)
from payments.models import (
    CustomerWallet, CustomerWalletTransaction,
    UserSavedPaymentMethod, SavedMethodType, Payment, PaymentMethod, PaymentStatus,
)
from support.views import submit_sos
from support.models import SupportTicket, TicketCategory, SOSAlert, SOSStatus, Review
from accounts.authentication import generate_jwt_token, reissue_access_token, digest_secret
from accounts.throttling import consume_limit, address
from .notifications import notify_user, send_push_notification
from rides.services import dispatch
from rides.services.outbox import transmit
from rides.models import DriverGPSClock, OfferStatus

from payments.services.fare_service import (
    FareError, coordinates, resolve_category, issue_quotes, lock_quote, consume_quote, driver_net_for_ride,
    active_coupon,
)
from payments.services.earnings_service import period_totals, posting_rows, bounds, IST
from payments.services.razorpay_service import is_razorpay_configured
from .payment_views import (create_payment_order_view, verify_payment_view, confirm_cash_payment_view,
    customer_pay_cash_view, payment_webhook_view)


def _purge_expired_unaccepted_rides(minutes=10):
    """Compatibility name: advance durable searches; never delete a ride or payment."""
    dispatch.advance_due()
    return dispatch.expire_legacy_requests()


def get_request_customer(request):
    """Resolves authenticated customer from JWT token. Returns None if unauthenticated."""
    if getattr(request, 'user', None) and request.user.is_authenticated:
        return request.user if request.user.is_customer else None
    return None


def get_request_driver(request):
    """Resolves authenticated driver from JWT token. Returns None if unauthenticated or not a driver."""
    if getattr(request, 'user', None) and request.user.is_authenticated:
        if request.user.is_driver:
            return request.user
    return None


def get_request_approved_driver(request):
    user = get_request_driver(request)
    if user and user.role == UserRole.DRIVER and hasattr(user, 'driver_profile'):
        from drivers.services.compliance import driver_is_eligible
        if driver_is_eligible(user.driver_profile):
            return user
    return None


def get_request_admin(request):
    """Resolves authenticated admin user from JWT token."""
    user = getattr(request, 'user', None)
    if user and user.is_authenticated and user.is_admin_user:
        return user
    return None


def _sync_driver_approval_status(profile):
    """
    Admin-only approval policy: drivers remain in their current status
    until explicitly approved or rejected by an admin.
    """
    return suspend_if_ineligible(profile)


def push_telemetry_event(path, payload):
    """Persist committed ride/chat events for delivery; GPS is latest-only."""
    dispatch.queue_event(path, payload)


def haversine_distance_km(lat1, lon1, lat2, lon2):
    """Calculate the great-circle distance between two GPS coordinates in kilometers."""
    try:
        R = 6371.0
        d_lat = math.radians(float(lat2) - float(lat1))
        d_lon = math.radians(float(lon2) - float(lon1))
        a = (
            math.sin(d_lat / 2) ** 2 +
            math.cos(math.radians(float(lat1))) *
            math.cos(math.radians(float(lat2))) *
            math.sin(d_lon / 2) ** 2
        )
        c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
        return round(R * c, 2)
    except Exception:
        return 5.0


# ─────────────────────────────────────────────────────────────────────────────
# 1. System Health Check
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
@permission_classes([AllowAny])
def health_check(request):
    """
    Health check endpoint to verify backend connectivity from Expo app.
    """
    from django.db import connection
    try:
        with connection.cursor() as cursor:
            cursor.execute('SELECT 1')
    except Exception:
        return Response({'status': 'unavailable'}, status=status.HTTP_503_SERVICE_UNAVAILABLE)
    return Response({
        'status': 'online',
        'message': 'Tazki Backend API is running smoothly',
        'database': 'connected',
        'version': '2.4.0',
        'timestamp': timezone.now().isoformat()
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 2. Authentication & Session
# ─────────────────────────────────────────────────────────────────────────────
# ─────────────────────────────────────────────────────────────────────────────
# 3. Customer Dashboard & Aggregated Initial State
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
def customer_dashboard(request):
    """
    Returns full database-backed dataset for customer view (profile, wallet, saved places, categories).
    """
    customer = get_request_customer(request)

    if not customer:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    # 1. Profile & Preferences
    profile, _ = UserProfile.objects.get_or_create(user=customer)
    contacts = EmergencyContact.objects.filter(user=customer)

    # Calculate real customer rating from reviews
    revs = Review.objects.filter(reviewee=customer)
    avg_r = revs.aggregate(models.Avg('rating'))['rating__avg']
    customer_rating = round(float(avg_r), 1) if avg_r else None

    profile_data = {
        'name': customer.full_name or 'Tazki User',
        'phone': customer.mobile_number,
        'email': customer.email or '',
        'gender': profile.gender,
        'avatar': profile.profile_photo,
        'rating': customer_rating,
        'totalRides': Ride.objects.filter(customer=customer).count(),
        'greenKm': float(profile.green_km or 0.0),
        'preferences': {
            'quietRide': profile.quiet_ride,
            'acPreferred': profile.ac_preferred,
            'cashlessOnly': profile.cashless_only,
        },
        'emergencyContacts': [
            {'name': c.name, 'phone': c.mobile_number, 'relation': c.relationship}
            for c in contacts
        ]
    }

    # 2. Saved Locations
    saved_locations = UserSavedLocation.objects.filter(user=customer)
    saved_locs_data = [
        {
            'id': str(loc.id),
            'label': loc.label,
            'title': loc.title,
            'subtitle': loc.address,
            'iconName': loc.icon_name,
            'latitude': float(loc.latitude) if loc.latitude else None,
            'longitude': float(loc.longitude) if loc.longitude else None,
        }
        for loc in saved_locations
    ]

    # 3. Wallet & Payment Options
    wallet, _ = CustomerWallet.objects.get_or_create(user=customer)
    saved_methods = UserSavedPaymentMethod.objects.filter(user=customer)
    txs = CustomerWalletTransaction.objects.filter(wallet=wallet).order_by('-created_at')[:5]

    wallet_data = {
        'balance': float(wallet.balance) if not wallet.reconciliation_required else 0.0,
        'reconciliationRequired': wallet.reconciliation_required,
        'topUpEnabled': bool(getattr(settings, 'TAZKI_WALLET_ENABLED', False) and getattr(settings, 'TAZKI_ONLINE_PAYMENTS_ENABLED', False) and is_razorpay_configured() and not wallet.reconciliation_required),
        'cashbackEarned': float(wallet.cashback_earned),
        'greenEcoKm': int(profile.green_km or 0),
        'paymentOptions': [
            {
                'id': m.method_type.lower(),
                'title': m.title,
                'subtitle': m.subtitle,
                'iconName': 'flash-outline' if m.method_type == 'UPI' else ('wallet-outline' if m.method_type == 'WALLET' else ('card-outline' if m.method_type == 'CARD' else 'cash-outline')),
                'recommended': m.is_default,
            }
            for m in saved_methods
        ],
        'transactions': [
            {
                'id': str(t.id),
                'title': t.title,
                'date': t.created_at.strftime('%d %b, %I:%M %p'),
                'amount': f"{'+' if t.is_credit else '-'}₹{t.amount:.2f}",
                'isCredit': t.is_credit,
                'type': t.get_transaction_type_display(),
            }
            for t in txs
        ]
    }

    # 4. Active Vehicle Categories
    categories = VehicleCategory.objects.filter(is_active=True).order_by('display_order', 'name')
    categories_data = [
        {
            'id': cat.code,
            'label': cat.name,
            'serviceType': cat.service_type,
            'description': cat.description,
            'iconName': cat.icon_name,
            'iconLibrary': cat.icon_library,
            'capacity': cat.capacity,
            'womensOnly': cat.is_womens_only,
            'displayOrder': cat.display_order,
        }
        for cat in categories
    ]

    # 5. Trips
    trips_response = customer_trips(request._request).data

    return Response({
        'profile': profile_data,
        'wallet': wallet_data,
        'savedLocations': saved_locs_data,
        'categories': categories_data,
        'trips': trips_response,
        'source': 'PostgreSQL/SQLite Live Database',
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 4. Customer Trips & History
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
def customer_trips(request):
    """
    Fetch customer trips from database with filters (?status=all|completed|cancelled).
    Filtered strictly for the requesting customer.
    """
    customer = get_request_customer(request)
    if not customer:
        return Response([], status=status.HTTP_200_OK)

    filter_status = request.GET.get('status', 'all').upper()

    rides = (
        Ride.objects.filter(customer=customer)
        .select_related('driver', 'vehicle_category', 'vehicle')
        .prefetch_related('stops', 'fare_breakdown')
        .order_by('-created_at')
    )

    if filter_status in ['COMPLETED', 'CANCELLED']:
        rides = rides.filter(status=filter_status)

    trips = []
    for ride in rides:
        pickup_stop = ride.stops.filter(stop_type=StopType.PICKUP).first()
        dest_stop = ride.stops.filter(stop_type=StopType.DESTINATION).first()
        fare_obj = getattr(ride, 'fare_breakdown', None)
        gross_fare = fare_obj.gross_fare if fare_obj else (ride.final_fare or ride.estimated_fare or 0)

        time_diff = timesince(ride.created_at, timezone.now())
        time_ago = f"{time_diff.split(',')[0]} ago"

        driver_rating = None
        if ride.driver:
            driver_revs = Review.objects.filter(reviewee=ride.driver)
            d_avg = driver_revs.aggregate(models.Avg('rating'))['rating__avg']
            driver_rating = round(float(d_avg), 1) if d_avg else None

        trips.append({
            'id': f"KL-TRIP-{str(ride.id)[:6].upper()}",
            'db_id': str(ride.id),
            'timeAgo': time_ago,
            'pickup': pickup_stop.address if pickup_stop else 'Pickup Point',
            'dropoff': dest_stop.address if dest_stop else 'Destination',
            'fare': f"₹{int(gross_fare)}",
            'status': ride.status.lower(),
            'vehicleType': ride.vehicle_category.name if ride.vehicle_category else 'Tazki Ride',
            'driverName': ride.driver.full_name if ride.driver else 'Unassigned',
            'distance': f"{ride.actual_distance_km or ride.estimated_distance_km or 0.0} km",
            'duration': f"{ride.actual_duration_minutes or ride.estimated_duration_minutes or 0} mins",
            'carPlate': ride.vehicle.registration_number if ride.vehicle else 'Pending',
            'driverRating': driver_rating,
            'paymentMethod': 'UPI',
        })

    return Response(trips, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 5. Customer Profile Update
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['PATCH'])
def update_customer_profile(request):
    """
    Updates customer profile names and preferences.
    """
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Customer not found'}, status=status.HTTP_404_NOT_FOUND)

    name = request.data.get('name')
    email = request.data.get('email')
    gender = request.data.get('gender')
    quiet_ride = request.data.get('quietRide')
    ac_preferred = request.data.get('acPreferred')
    cashless_only = request.data.get('cashlessOnly')

    if email is not None and str(email).strip().lower() != (customer.email or '').lower():
        return Response({'error': 'Email changes require verification.'}, status=status.HTTP_400_BAD_REQUEST)
    if name and hasattr(customer, 'driver_profile') and str(name).strip() != customer.full_name:
        return Response({'error': 'Driver name changes require a fresh compliance application.'}, status=status.HTTP_400_BAD_REQUEST)
    if name:
        customer.full_name = str(name).strip()[:150]
        customer.save(update_fields=['full_name', 'updated_at'])

    profile, _ = UserProfile.objects.get_or_create(user=customer)
    if gender:
        profile.gender = gender.strip().upper()
    if quiet_ride is not None:
        profile.quiet_ride = bool(quiet_ride)
    if ac_preferred is not None:
        profile.ac_preferred = bool(ac_preferred)
    if cashless_only is not None:
        profile.cashless_only = bool(cashless_only)
    profile.save()

    return Response({
        'success': True,
        'message': 'Profile updated successfully',
        'name': customer.full_name,
        'email': customer.email,
        'gender': getattr(profile, 'gender', None),
        'profile': {
            'name': customer.full_name,
            'email': customer.email,
            'quietRide': profile.quiet_ride,
            'acPreferred': profile.ac_preferred,
            'cashlessOnly': profile.cashless_only,
        }
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 6. Wallet Top-up
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def wallet_top_up(request):
    if not get_request_customer(request):
        return Response({'error': 'Authentication required'}, status=401)
    return Response({'error': 'Direct wallet credit is not supported. Use verified checkout.'}, status=410)


# ─────────────────────────────────────────────────────────────────────────────
# 7. Fare Estimation Engine
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def estimate_fare(request):
    """Issue customer-bound and expiring server quotes for an available route."""
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Authentication required'}, status=401)
    try:
        coords = coordinates(*(request.data.get(k) for k in ('pickup_lat','pickup_lng','dest_lat','dest_lng')))
        distance, duration, quotes = issue_quotes(customer, coords,
            request.data.get('category'), request.data.get('couponCode'))
    except FareError as exc:
        return Response({'error': str(exc)}, status=400)
    return Response({'distanceKm': float(distance), 'durationMinutes': duration, 'estimates': [
        {'categoryId': cat.code, 'categoryName': cat.name, 'description': cat.description,
         'capacity': cat.capacity, 'iconName': cat.icon_name, 'iconLibrary': cat.icon_library,
         'womensOnly': cat.is_womens_only, 'priceMin': float(q.gross_fare),
         'priceMax': float(q.gross_fare), 'estimatedFare': float(q.gross_fare),
         'discount': float(q.discount), 'quoteId': str(q.id), 'expiresAt': q.expires_at.isoformat(),
         'routeSource': q.route_source}
        for cat, q in quotes]})


# ─────────────────────────────────────────────────────────────────────────────
# 8. Apply Coupon Code
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def apply_coupon(request):
    """
    Verifies promo coupon code (e.g. KERALAGO50) and returns discount amount.
    Body: { "code": "KERALAGO50", "fare": 120 }
    """
    code = str(request.data.get('code') or '').strip().upper()
    try:
        gross_fare = Decimal(str(request.data.get('fare', 100)))
        if not gross_fare.is_finite() or gross_fare <= 0:
            raise ValueError()
        coupon = active_coupon(code, timezone.now())
    except (FareError, InvalidOperation, TypeError, ValueError):
        coupon = None

    if not coupon:
        return Response({
            'valid': False,
            'message': f"Coupon code '{code}' is invalid or expired."
        }, status=status.HTTP_400_BAD_REQUEST)

    discount = Decimal('0.00')
    if coupon.flat_discount_amount > 0:
        discount = min(coupon.flat_discount_amount, gross_fare)
    elif coupon.discount_percent > 0:
        calculated = (gross_fare * (coupon.discount_percent / Decimal('100.00'))).quantize(Decimal('0.01'))
        discount = min(calculated, coupon.max_discount_amount, gross_fare)

    final_fare = gross_fare - discount

    return Response({
        'valid': True,
        'code': coupon.code,
        'title': coupon.title,
        'discount': float(discount),
        'finalFare': float(final_fare),
        'message': f"Coupon '{coupon.code}' applied: ₹{discount:.2f} discount!"
    }, status=status.HTTP_200_OK)


def find_nearby_online_drivers(pickup_lat, pickup_lng, is_pink=False, vehicle_category_code=None, max_radius_km=5.0):
    category = _resolve_vehicle_category(vehicle_category_code) if vehicle_category_code else None
    if vehicle_category_code and not category:
        return []
    return dispatch.find_candidates(
        pickup_lat, pickup_lng, women_only=is_pink,
        category_id=category.pk if category else None, radius=max_radius_km,
    )


def find_closest_driver(pickup_lat, pickup_lng, is_pink=False, vehicle_category_code=None, max_radius_km=5.0):
    candidates = find_nearby_online_drivers(pickup_lat, pickup_lng, is_pink, vehicle_category_code, max_radius_km)
    return candidates[0] if candidates else (None, None)


# ─────────────────────────────────────────────────────────────────────────────
# 9. Book Ride Request
# ─────────────────────────────────────────────────────────────────────────────
def _resolve_vehicle_category(raw_cat):
    """Explicit category lookup only. Unavailable classes never fall through."""
    return resolve_category(raw_cat)


@api_view(['POST'])
@transaction.atomic
def request_ride(request):
    """
    Creates a new ride with Geospatial Driver Matching.
    Body: {
      "category": "auto",
      "pickup": { "address": "MACE, Kothamangalam", "lat": 10.054, "lng": 76.618 },
      "destination": { "address": "Lulu Mall, Edappally", "lat": 10.027, "lng": 76.308 },
      "fare": 140,
      "couponCode": "KERALAGO50"
    }
    """
    customer = get_request_customer(request)
    if not customer or customer.role != UserRole.USER:
        return Response({'error': 'Customer account required'}, status=status.HTTP_400_BAD_REQUEST)

    customer = User.objects.select_for_update().get(pk=customer.pk)
    if not customer.is_active or customer.role != UserRole.USER or not customer.is_customer:
        return Response({'error': 'Customer mode is no longer available'}, status=status.HTTP_403_FORBIDDEN)

    raw_cat = request.data.get('category', 'auto')
    cat_code = str(raw_cat if raw_cat is not None else 'auto').strip().lower() or 'auto'
    category = _resolve_vehicle_category(cat_code)
    if not category:
        return Response({'error': 'Requested vehicle category is unavailable'}, status=status.HTTP_400_BAD_REQUEST)

    customer_profile, _ = UserProfile.objects.get_or_create(user=customer)

    # ── Pink Cab / Women-Only Safety Enforcement (Checked against database) ──
    is_pink = (cat_code in ('pink', 'pink_cab', 'pink_ride')) or bool(category and category.is_womens_only)
    if is_pink:
        user_gender = (customer_profile.gender or '').strip().upper()
        if user_gender != 'FEMALE':
            return Response({
                'success': False,
                'code': 'PINK_CAB_WOMEN_ONLY',
                'error': 'Pink Cab is exclusively reserved for women passengers to guarantee maximum safety. Verified female customer profile required in database.',
                'userGender': user_gender or 'UNSET',
            }, status=status.HTTP_403_FORBIDDEN)

    raw_pickup = request.data.get('pickup')
    if raw_pickup is not None and not isinstance(raw_pickup, dict):
        return Response({'error': 'pickup must be a JSON object'}, status=status.HTTP_400_BAD_REQUEST)
    pickup = raw_pickup or {}

    raw_dest = request.data.get('destination')
    if raw_dest is not None and not isinstance(raw_dest, dict):
        return Response({'error': 'destination must be a JSON object'}, status=status.HTTP_400_BAD_REQUEST)
    dest = raw_dest or {}

    for loc_name, loc_obj in (('pickup', pickup), ('destination', dest)):
        for req_key in ('lat', 'lng', 'title', 'address'):
            if req_key in loc_obj and loc_obj[req_key] is None:
                return Response(
                    {'error': f'{loc_name}.{req_key} cannot be null'},
                    status=status.HTTP_400_BAD_REQUEST,
                )

    coupon_code = request.data.get('couponCode') or request.data.get('appliedCoupon')
    try:
        coord_tuple = coordinates(pickup.get('lat'), pickup.get('lng'), dest.get('lat'), dest.get('lng'))
        quote = lock_quote(customer, request.data.get('quoteId'), category, coord_tuple, coupon_code)
    except FareError as exc:
        return Response({'error': str(exc)}, status=400)
    p_stop_lat, p_stop_lng, d_stop_lat, d_stop_lng = coord_tuple
    p_lat, p_lng, d_lat, d_lng = (float(v) for v in coord_tuple)
    if not dispatch.within_service_area(p_lat, p_lng) or not dispatch.within_service_area(d_lat, d_lng):
        return Response({'error': 'Requested pickup or destination is outside the configured service area'}, status=400)
    est_fare, dist_km, duration_mins = quote.gross_fare, quote.distance_km, quote.duration_minutes
    applied_coupon = quote.coupon
    p_title = str(pickup.get('title') or 'Pickup Location')[:150]
    p_addr = str(pickup.get('address') or p_title)[:500]
    d_title = str(dest.get('title') or 'Destination')[:150]
    d_addr = str(dest.get('address') or d_title)[:500]

    # Check if customer already has an in-flight ride (enforces unique_active_ride_per_customer)
    in_flight = Ride.objects.filter(
        customer=customer,
        status__in=[RideStatus.REQUESTED, RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
    ).first()
    if in_flight and in_flight.status == RideStatus.REQUESTED:
        attempt = in_flight.dispatch_attempts.filter(closed_at__isnull=True).first()
        if attempt and attempt.deadline_at <= timezone.now():
            dispatch.advance_attempt(attempt.pk)
            in_flight.refresh_from_db()
            if in_flight.status == RideStatus.CANCELLED:
                in_flight = None
    if in_flight:
        return Response(
            {'error': 'You already have an active ride in progress.', 'rideId': str(in_flight.id)},
            status=status.HTTP_409_CONFLICT,
        )

    raw_payment_method = str(
        request.data.get('payment_method')
        or request.data.get('paymentMethod')
        or 'CASH'
    ).strip().upper()
    if raw_payment_method not in (PaymentMethod.CASH, PaymentMethod.UPI):
        return Response({'error': 'Unsupported payment method'}, status=400)
    if raw_payment_method == PaymentMethod.UPI and not (getattr(settings, 'TAZKI_ONLINE_PAYMENTS_ENABLED', False) and is_razorpay_configured()):
        return Response({'error': 'Online payments are currently unavailable. Choose cash.'}, status=503)
    payment_method = raw_payment_method

    # Use a new PIN unique to this trip/assignment.
    otp_pin = dispatch.new_pin()

    ride = Ride.objects.create(
        customer=customer,
        driver=None,
        vehicle=None,
        vehicle_category=category,
        applied_coupon=applied_coupon,
        status=RideStatus.REQUESTED,
        estimated_distance_km=dist_km,
        estimated_duration_minutes=duration_mins,
        estimated_fare=est_fare,
        accepted_at=None,
    )
    ride.set_trip_pin(otp_pin)
    ride.save()
    consume_quote(quote, ride)

    Payment.objects.create(
        ride=ride,
        amount=est_fare,
        payment_method=payment_method,
        status=PaymentStatus.PENDING,
    )

    # Create Stops
    RideStop.objects.create(
        ride=ride,
        stop_type=StopType.PICKUP,
        title=p_title,
        address=p_addr,
        latitude=p_stop_lat,
        longitude=p_stop_lng,
    )
    RideStop.objects.create(
        ride=ride,
        stop_type=StopType.DESTINATION,
        title=d_title,
        address=d_addr,
        latitude=d_stop_lat,
        longitude=d_stop_lng,
    )

    attempt = dispatch.start_attempt(ride)
    offered_count = dispatch.advance_attempt(attempt.pk)
    display_id = f"KL-TRIP-{str(ride.id)[:6].upper()}"
    driver_eta_mins = None  # no implied driver until the server commits acceptance

    return Response({
        'success': True,
        'rideId': display_id,
        'dbId': str(ride.id),
        'status': ride.status,
        'otpPin': None,
        'availableDriversCount': offered_count,
        'searchDeadlineAt': attempt.deadline_at.isoformat(),
        'driver': None,
        'fare': float(est_fare),
        'etaMinutes': driver_eta_mins,
        'paymentMethod': payment_method,
    }, status=status.HTTP_201_CREATED)


# ─────────────────────────────────────────────────────────────────────────────
# 10. Driver Dashboard & Duty
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
def driver_dashboard(request):
    """
    Returns duty screen stats for driver partner.
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({
            'isDriver': False,
            'message': 'No registered driver partner profile found.'
        }, status=status.HTTP_200_OK)

    profile = getattr(driver_user, 'driver_profile', None)
    if profile:
        profile = _sync_driver_approval_status(profile)
    active_vehicle = profile.vehicles.filter(is_active=True).first() if profile else None
    loc = getattr(profile, 'current_location', None)
    if loc and (loc.recorded_at < timezone.now() - timedelta(seconds=dispatch.GPS_TTL_SECONDS)):
        loc = None

    # Real driver rating
    revs = Review.objects.filter(reviewee=driver_user)
    avg_r = revs.aggregate(models.Avg('rating'))['rating__avg']
    driver_rating = round(float(avg_r), 1) if avg_r else None

    # Calendar day in IST; do not treat unverified historical settlement history as earned.
    start, _, _, end = bounds()
    today_completed=Ride.objects.filter(driver=driver_user,status=RideStatus.COMPLETED,
        completed_at__gte=start,completed_at__lt=end).count()
    total_driver_trips=Ride.objects.filter(driver=driver_user,status=RideStatus.COMPLETED).count()
    metrics=period_totals(driver_user, include_buckets=False)
    today_net_float=float(metrics['today'])

    online_seconds_today = _get_driver_online_seconds_today(profile) if profile else 0
    online_hours_display = _format_online_duration(online_seconds_today)
    target_earnings_val = 2000
    progress_pct = max(0, min(100, int((today_net_float / target_earnings_val) * 100))) if target_earnings_val > 0 else 0
    remaining_val = max(0.0, float(target_earnings_val) - today_net_float)

    vehicle_data = None
    if active_vehicle:
        vehicle_data = {
            'plate': active_vehicle.registration_number,
            'model': f"{active_vehicle.make} {active_vehicle.model}",
            'color': active_vehicle.color,
            'category': active_vehicle.category.name if active_vehicle.category else 'Vehicle',
        }

    return Response({
        'isDriver': True,
        'approvalStatus': effective_approval_status(profile) if profile else ApprovalStatus.PENDING,
        'isOnline': profile.is_online if profile else False,
        'driver': {
            'name': driver_user.full_name,
            'phone': driver_user.mobile_number,
            'license': profile.license_number if profile else None,
            'isOnline': profile.is_online if profile else False,
            'rating': driver_rating,
            'totalTrips': total_driver_trips,
            'autoAccept': profile.auto_accept_rides if profile else False,
            'bankAccount': profile.bank_account_number if profile and profile.bank_account_number else None,
            'bankIfsc': profile.bank_ifsc if profile and profile.bank_ifsc else None,
        },
        'vehicle': vehicle_data,
        'stats': {
            'todayEarnings': f"₹{today_net_float:.2f}",
            'todayNet': today_net_float,
            'completedTrips': today_completed,
            'onlineHours': online_hours_display,
            'onlineSecondsToday': online_seconds_today,
            'acceptanceRate': '—',
            'withdrawableEarnings': f"₹{metrics['available']:.2f}",
            'cashCollectedToday': f"₹{metrics['cash']:.2f}",
            'commissionOwed': f"₹{metrics['debt']:.2f}",
            'legacySettlementCount': metrics['legacy_count'],
            'dailyTarget': {
                'targetEarnings': target_earnings_val,
                'currentEarnings': today_net_float,
                'progressPercent': progress_pct,
                'remainingAmount': remaining_val,
                'goal': 10,
                'completed': today_completed,
                'bonusAmount': 0,
            }
        },
        'currentLocation': {
            'latitude': float(loc.latitude) if loc and loc.latitude is not None else None,
            'longitude': float(loc.longitude) if loc and loc.longitude is not None else None,
        }
    }, status=status.HTTP_200_OK)


def _get_driver_online_seconds_today(profile, now=None):
    """Return total accumulated online seconds for the current local date."""
    if not profile:
        return 0
    now = now or timezone.now()
    today = timezone.localdate(now, timezone=IST)
    base_seconds = int(profile.online_seconds_today or 0) if profile.online_date == today else 0
    if profile.is_online and profile.online_since:
        start_of_today = timezone.make_aware(
            datetime.combine(today, datetime.min.time()),
            IST,
        )
        effective_start = max(profile.online_since, start_of_today)
        base_seconds += max(0, int((now - effective_start).total_seconds()))
    return base_seconds


def _format_online_duration(total_seconds):
    """Format accumulated online seconds into a readable duration string."""
    secs = max(0, int(total_seconds or 0))
    if secs == 0:
        return "0 min"
    if secs < 60:
        return f"{secs}s"
    mins = secs // 60
    if mins < 60:
        return f"{mins} min"
    hours = round(secs / 3600.0, 1)
    return f"{hours} hrs"


@api_view(['POST'])
@transaction.atomic
def toggle_driver_duty(request):
    """
    Toggle driver availability between ONLINE and OFFLINE,
    accumulating real online time for today.
    """
    driver_user = get_request_driver(request)
    if not driver_user or not hasattr(driver_user, 'driver_profile'):
        return Response({'error': 'Driver profile not found'}, status=status.HTTP_404_NOT_FOUND)

    profile = _sync_driver_approval_status(DriverProfile.objects.select_for_update().get(user=driver_user))
    if profile.user.role != UserRole.DRIVER:
        return Response({'error': 'Switch to driver mode before going online.', 'isOnline': False}, status=403)
    if not driver_is_eligible(profile):
        return Response({
            'success': False,
            'error': 'Driver account requires current issuer-verified documents and staff approval.',
            'approvalStatus': effective_approval_status(profile),
            'scheduledApprovalAt': profile.scheduled_approval_at.isoformat() if profile.scheduled_approval_at else None,
        }, status=status.HTTP_403_FORBIDDEN)

    now = timezone.now()
    today = timezone.localdate(now, timezone=IST)

    if profile.is_online:
        # Turning OFFLINE: flush active online session into today's accumulated seconds
        total_today = _get_driver_online_seconds_today(profile, now=now)
        profile.online_seconds_today = total_today
        profile.online_date = today
        profile.online_since = None
        profile.is_online = False
    else:
        # Turning ONLINE: reset counter if date rolled over and start session timer
        if profile.online_date != today:
            profile.online_seconds_today = 0
            profile.online_date = today
        profile.online_since = now
        profile.is_online = True

    profile.save(update_fields=['is_online', 'online_since', 'online_seconds_today', 'online_date'])
    current_seconds = _get_driver_online_seconds_today(profile, now=now)

    return Response({
        'success': True,
        'isOnline': profile.is_online,
        'status': 'ONLINE' if profile.is_online else 'OFFLINE',
        'onlineSecondsToday': current_seconds,
        'onlineHours': _format_online_duration(current_seconds),
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 11. Safety SOS & Support
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET', 'POST', 'DELETE'])
@permission_classes([AllowAny])
def ride_public_track(request, ride_id):
    """A short-lived bearer capability for the current ride assignment only."""
    import secrets
    from urllib.parse import quote
    from django.urls import reverse

    def reply(payload, code=status.HTTP_200_OK):
        response = Response(payload, status=code)
        response['Cache-Control'] = 'no-store, private'
        response['Referrer-Policy'] = 'no-referrer'
        response['X-Robots-Tag'] = 'noindex, nofollow'
        return response

    denied = {'error': 'Shared ride not found or expired.'}
    try:
        ride_uid = uuid.UUID(ride_id)
    except (ValueError, TypeError, AttributeError):
        return reply(denied, status.HTTP_404_NOT_FOUND)

    active_statuses = (RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS)
    now = timezone.now()
    if request.method in ('POST', 'DELETE'):
        user = request.user
        if not user.is_authenticated:
            return reply({'error': 'Authentication required.'}, status.HTTP_401_UNAUTHORIZED)
        with transaction.atomic():
            ride = Ride.objects.select_for_update().filter(pk=ride_uid, customer=user).first()
            if not ride:
                return reply(denied, status.HTTP_404_NOT_FOUND)
            if request.method == 'DELETE':
                RideShareGrant.objects.filter(ride=ride, revoked_at__isnull=True).update(revoked_at=now)
                return reply({'success': True})
            if not ride.driver_id or not ride.accepted_at or ride.status not in active_statuses:
                return reply(denied, status.HTTP_404_NOT_FOUND)
            if not consume_limit('ride-share-create', str(user.pk), 20, 10):
                return reply({'error': 'Please wait before creating another share link.'}, status.HTTP_429_TOO_MANY_REQUESTS)
            # One active capability per ride; creating a new one revokes the old.
            RideShareGrant.objects.filter(ride=ride, revoked_at__isnull=True).update(revoked_at=now)
            raw = secrets.token_urlsafe(32)
            grant = RideShareGrant.objects.create(
                ride=ride, passenger=user, driver=ride.driver, accepted_at=ride.accepted_at,
                token_hash=digest_secret(raw), expires_at=now + timedelta(hours=2),
            )
            return reply({
                'trackingPath': reverse('ride_public_track', args=[ride_uid]) + '?token=' + quote(raw),
                'expiresAt': grant.expires_at.isoformat(),
            }, status.HTTP_201_CREATED)

    if not consume_limit('ride-share-read-ip', address(request), 250, 10):
        return reply({'error': 'Please wait before refreshing.'}, status.HTTP_429_TOO_MANY_REQUESTS)
    token = request.query_params.get('token', '')
    if len(token) != 43:
        return reply(denied, status.HTTP_404_NOT_FOUND)
    grant = RideShareGrant.objects.select_related('ride', 'ride__driver', 'ride__vehicle').filter(
        ride_id=ride_uid, token_hash=digest_secret(token), expires_at__gt=now,
        revoked_at__isnull=True,
    ).first()
    if not grant:
        return reply(denied, status.HTTP_404_NOT_FOUND)
    ride = grant.ride
    if (ride.status not in active_statuses or ride.driver_id != grant.driver_id
            or ride.accepted_at != grant.accepted_at or ride.customer_id != grant.passenger_id
            or not ride.driver.is_active):
        # Invalidations are durable when observed, even if the same driver returns.
        RideShareGrant.objects.filter(pk=grant.pk, revoked_at__isnull=True).update(revoked_at=now)
        return reply(denied, status.HTTP_404_NOT_FOUND)
    loc = DriverCurrentLocation.objects.filter(
        driver__user_id=grant.driver_id, recorded_at__gte=now - timedelta(minutes=1),
    ).first()
    driver_location = None
    if loc:
        driver_location = {'lat': round(float(loc.latitude), 3), 'lng': round(float(loc.longitude), 3)}
    return reply({
        'status': ride.status,
        'vehicleModel': f'{ride.vehicle.make} {ride.vehicle.model}' if ride.vehicle else None,
        'driverLocation': driver_location,
        'expiresAt': grant.expires_at.isoformat(),
    })


@api_view(['POST'])
def submit_support_ticket(request):
    """
    Report driver misconduct or file support complaint.
    Body: { "subject": "Rash Driving", "category": "RECKLESS_DRIVING", "description": "Driver was overspeeding." }
    """
    user = request.user if request.user.is_authenticated else None
    if not user:
        return Response({'error': 'Sign in to contact support.'}, status=status.HTTP_401_UNAUTHORIZED)
    category = request.data.get('category', TicketCategory.GENERAL)
    subject = request.data.get('subject', 'Customer Support Inquiry')
    description = request.data.get('description', '')

    ticket = SupportTicket.objects.create(
        user=user,
        subject=subject,
        category=category,
        description=description,
    )

    return Response({
        'success': True,
        'ticketId': f"TICK-{str(ticket.id)[:6].upper()}",
        'message': 'Your ticket has been recorded.'
    }, status=status.HTTP_201_CREATED)


# ─────────────────────────────────────────────────────────────────────────────
# 12. Saved Locations (CRUD)
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET', 'POST'])
def saved_locations_view(request):
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Customer not found'}, status=status.HTTP_404_NOT_FOUND)

    if request.method == 'GET':
        locs = UserSavedLocation.objects.filter(user=customer)
        return Response([
            {
                'id': str(loc.id),
                'label': loc.label,
                'title': loc.title,
                'subtitle': loc.address,
                'iconName': loc.icon_name,
                'latitude': float(loc.latitude) if loc.latitude else None,
                'longitude': float(loc.longitude) if loc.longitude else None,
            }
            for loc in locs
        ], status=status.HTTP_200_OK)

    elif request.method == 'POST':
        label = request.data.get('label', 'Saved Place')
        title = request.data.get('title', 'Location')
        address = request.data.get('address', '')
        icon = request.data.get('icon', 'location-outline')
        lat = request.data.get('latitude')
        lng = request.data.get('longitude')

        loc = UserSavedLocation.objects.create(
            user=customer,
            label=label,
            title=title,
            address=address,
            icon_name=icon,
            latitude=Decimal(str(lat)) if lat else None,
            longitude=Decimal(str(lng)) if lng else None,
        )
        return Response({
            'success': True,
            'id': str(loc.id),
            'label': loc.label,
            'title': loc.title,
        }, status=status.HTTP_201_CREATED)


@api_view(['GET', 'PUT', 'PATCH', 'DELETE'])
def saved_location_detail(request, location_id):
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Customer not found'}, status=status.HTTP_404_NOT_FOUND)

    try:
        uuid.UUID(str(location_id))
    except (ValueError, AttributeError):
        if request.method == 'DELETE':
            return Response({'success': True, 'message': 'Location deleted'}, status=status.HTTP_200_OK)
        return Response({'error': 'Location not found'}, status=status.HTTP_404_NOT_FOUND)

    loc = UserSavedLocation.objects.filter(id=location_id, user=customer).first()
    if not loc:
        return Response({'error': 'Location not found'}, status=status.HTTP_404_NOT_FOUND)

    if request.method == 'DELETE':
        loc.delete()
        return Response({'success': True, 'message': 'Location deleted'}, status=status.HTTP_200_OK)
    elif request.method == 'GET':
        return Response({
            'id': str(loc.id),
            'label': loc.label,
            'title': loc.title,
            'subtitle': loc.address,
            'iconName': loc.icon_name,
        }, status=status.HTTP_200_OK)
    else:
        # PUT or PATCH
        if 'label' in request.data:
            loc.label = request.data['label'].strip()
        if 'title' in request.data:
            loc.title = request.data['title'].strip()
        if 'address' in request.data:
            loc.address = request.data['address'].strip()
        if 'iconName' in request.data:
            loc.icon_name = request.data['iconName'].strip()
        loc.save()
        return Response({
            'success': True,
            'message': 'Location updated successfully',
            'location': {
                'id': str(loc.id),
                'label': loc.label,
                'title': loc.title,
                'subtitle': loc.address,
                'iconName': loc.icon_name,
            }
        }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 13. Ride Details & Tracking
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
def ride_detail(request, ride_id):
    """
    Returns full live metadata, vehicle details, driver pin, stops and status for a ride.
    """
    user = getattr(request, 'user', None)
    if not user or not user.is_authenticated:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    clean_id = ride_id.replace('KL-TRIP-', '').replace('#', '').strip()
    qs = (
        Ride.objects.filter(models.Q(customer=user) | models.Q(driver=user))
        .select_related('customer', 'driver', 'vehicle_category', 'vehicle')
        .prefetch_related('stops', 'fare_breakdown')
    )
    ride = None
    if clean_id.lower() == 'latest':
        ride = qs.order_by('-created_at').first()
    else:
        try:
            val = uuid.UUID(clean_id)
            ride = qs.filter(id=val).first()
        except (ValueError, TypeError, AttributeError):
            if len(clean_id) >= 4:
                ride = next(
                    (r for r in qs.order_by('-created_at') if str(r.id).replace('-', '').lower().startswith(clean_id.lower())),
                    None,
                )

    if not ride:
        return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)

    if ride.status == RideStatus.REQUESTED:
        attempt = ride.dispatch_attempts.filter(closed_at__isnull=True).first()
        if attempt and attempt.next_round_at <= timezone.now():
            dispatch.advance_attempt(attempt.pk)
            ride.refresh_from_db()
    pickup = ride.stops.filter(stop_type=StopType.PICKUP).first()
    dest = ride.stops.filter(stop_type=StopType.DESTINATION).first()
    fare = getattr(ride, 'fare_breakdown', None)
    latest_payment = ride.payments.order_by('-created_at').first()

    is_customer = (ride.customer_id == user.id)
    is_driver = (ride.driver_id == user.id)

    customer_ride_pin = None
    if is_customer and ride.status in (RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED) and ride.customer:
        customer_ride_pin = ride.start_pin or None

    completion_otp = (
        (ride.completion_pin or None)
        if (is_customer and ride.status == RideStatus.IN_PROGRESS)
        else None
    )

    gross_fare_val = (
        float(fare.gross_fare)
        if fare
        else (float(ride.final_fare if ride.final_fare is not None else ride.estimated_fare)
              if ride.final_fare is not None or ride.estimated_fare is not None else None)
    )
    driver_net_val = float(driver_net_for_ride(ride))

    live = ride.status in (RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS)
    driver_obj = None
    if ride.driver:
        d_avg = Review.objects.filter(reviewee=ride.driver).aggregate(models.Avg('rating'))['rating__avg']
        d_loc = getattr(getattr(ride.driver, 'driver_profile', None), 'current_location', None) if live else None
        if ride.status not in dispatch.ACTIVE_ASSIGNED or (d_loc and d_loc.recorded_at < timezone.now()-timedelta(seconds=dispatch.GPS_TTL_SECONDS)):
            d_loc = None
        driver_obj = {
            'id': str(ride.driver.id),
            'name': ride.driver.full_name,
            'phone': ride.driver.mobile_number if live else None,
            'rating': round(float(d_avg), 1) if d_avg else None,
            'totalTrips': Ride.objects.filter(driver=ride.driver, status=RideStatus.COMPLETED).count(),
            'vehiclePlate': ride.vehicle.registration_number if ride.vehicle else '',
            'vehicleModel': f"{ride.vehicle.make} {ride.vehicle.model}" if ride.vehicle else '',
            'vehicleColor': ride.vehicle.color if ride.vehicle else '',
            'lat': float(d_loc.latitude) if (d_loc and d_loc.latitude is not None) else None,
            'lng': float(d_loc.longitude) if (d_loc and d_loc.longitude is not None) else None,
        }

    return Response({
        'id': f"KL-TRIP-{str(ride.id)[:6].upper()}",
        'dbId': str(ride.id),
        'status': ride.status,
        'cancellationReason': getattr(getattr(ride, 'cancellation', None), 'reason', None),
        'searchDeadlineAt': (ride.dispatch_attempts.filter(closed_at__isnull=True).values_list('deadline_at',flat=True).first()),
        'version': ride.updated_at.isoformat(),
        'otpPin': customer_ride_pin,
        'completionOtp': completion_otp,
        'otpRequired': bool(ride.trip_pin_hash),
        'paymentMethod': latest_payment.payment_method if latest_payment else PaymentMethod.CASH,
        'paymentStatus': latest_payment.status if latest_payment else PaymentStatus.PENDING,
        'vehicle': {
            'plate': ride.vehicle.registration_number,
            'model': f"{ride.vehicle.make} {ride.vehicle.model}",
            'color': ride.vehicle.color,
            'category': ride.vehicle_category.name if ride.vehicle_category else '',
        } if ride.vehicle else None,
        'driver': driver_obj,
        'customer': {
            'name': ride.customer.full_name or 'Passenger',
            'phone': (ride.customer.mobile_number or '') if live else '',
        } if (is_driver and ride.customer) else None,
        'pickup': {
            'title': pickup.title if pickup else 'Pickup Point',
            'address': pickup.address if pickup else '',
            'lat': float(pickup.latitude) if pickup and pickup.latitude is not None else None,
            'lng': float(pickup.longitude) if pickup and pickup.longitude is not None else None,
        },
        'destination': {
            'title': dest.title if dest else 'Destination',
            'address': dest.address if dest else '',
            'lat': float(dest.latitude) if dest and dest.latitude is not None else None,
            'lng': float(dest.longitude) if dest and dest.longitude is not None else None,
        },
        'fare': gross_fare_val,
        'driverNetEarnings': driver_net_val,
        'distanceKm': float(ride.actual_distance_km if ride.actual_distance_km is not None else ride.estimated_distance_km) if ride.actual_distance_km is not None or ride.estimated_distance_km is not None else None,
        'durationMinutes': int(ride.actual_duration_minutes if ride.actual_duration_minutes is not None else ride.estimated_duration_minutes) if ride.actual_duration_minutes is not None or ride.estimated_duration_minutes is not None else None,
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 14. Cancel Ride
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def cancel_ride(request, ride_id):
    """
    Cancels an active ride with cancellation reason.
    Body: { "reason": "Driver arrived late", "cancelled_by": "USER" }
    """
    user = getattr(request, 'user', None)
    if not user or not user.is_authenticated:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    clean_id = ride_id.replace('KL-TRIP-', '').replace('#', '').strip()
    scoped_qs = Ride.objects.filter(models.Q(customer=user) | models.Q(driver=user))
    ride = None
    if clean_id.lower() == 'latest':
        ride = (
            scoped_qs.filter(
                status__in=[RideStatus.REQUESTED, RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS]
            ).order_by('-created_at').first()
            or scoped_qs.order_by('-created_at').first()
        )
    else:
        try:
            val = uuid.UUID(clean_id)
            ride = scoped_qs.filter(id=val).first()
        except (ValueError, TypeError, AttributeError):
            if len(clean_id) >= 4:
                ride = next(
                    (r for r in scoped_qs.order_by('-created_at') if str(r.id).replace('-', '').lower().startswith(clean_id.lower())),
                    None,
                )

    if not ride:
        return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)

    reason = request.data.get('reason', 'Cancelled by customer')
    canceller = CancelledBy.USER if ride.customer_id == user.id else CancelledBy.DRIVER

    with transaction.atomic():
        ride = Ride.objects.select_for_update(of=('self',)).select_related('driver', 'vehicle_category').get(pk=ride.pk)
        if user.id not in (ride.customer_id, ride.driver_id):
            return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)
        canceller = CancelledBy.USER if ride.customer_id == user.id else CancelledBy.DRIVER
        if ride.status == RideStatus.IN_PROGRESS:
            SupportTicket.objects.get_or_create(user=user, ride=ride, subject='Active trip cancellation support',
                defaults={'category': TicketCategory.SAFETY_CONCERN, 'description': str(reason)[:500]})
            return Response({'error': 'Active trip requires support resolution; call 112 in an emergency.'},
                            status=status.HTTP_409_CONFLICT)
        if canceller == CancelledBy.DRIVER and ride.status in (RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED):
            previous = ride.driver
            ride.driver = None
            ride.vehicle = None
            ride.accepted_at = None
            ride.driver_arrived_at = None
            ride.status = RideStatus.REQUESTED
            ride.set_trip_pin(dispatch.new_pin())
            ride.save()
            attempt = dispatch.start_attempt(ride, previous_driver=previous, reason=reason)
            dispatch.advance_attempt(attempt.pk)
            dispatch.queue_event('/api/rides/status-update', {'rideId': str(ride.id), 'status': ride.status,
                'version': ride.updated_at.isoformat(), 'reason': 'DRIVER_REMATCH'})
            return Response({'success': True, 'status': ride.status, 'searchDeadlineAt': attempt.deadline_at.isoformat(),
                'message': 'Driver released; searching for another nearby driver.'})
        if ride.status not in [
            RideStatus.REQUESTED,
            RideStatus.ACCEPTED,
            RideStatus.DRIVER_ARRIVED,
            RideStatus.IN_PROGRESS,
        ]:
            return Response(
                {
                    'error': f'Cannot cancel ride in status {ride.status}.',
                    'currentStatus': ride.status,
                },
                status=status.HTTP_409_CONFLICT,
            )

        # Cancellation collection is not enabled until a reviewed fare policy
        # and matching ledger/payment flow exist. Never claim an uncollected fee.
        cancellation_fee = Decimal('0.00')

        dispatch.close_attempt(ride, reason='Customer cancelled')
        ride.status = RideStatus.CANCELLED
        ride.start_pin = ''
        ride.save(update_fields=['status','start_pin','updated_at'])

        RideCancellation.objects.get_or_create(
            ride=ride,
            defaults={
                'cancelled_by': canceller,
                'actor_user': user,
                'reason': str(reason)[:500],
                'cancellation_charge': cancellation_fee,
            },
        )

        push_telemetry_event('/api/rides/status-update', {
            'rideId': str(ride.id), 'status': RideStatus.CANCELLED,
            'cancelledBy': canceller, 'version': ride.updated_at.isoformat(),
        })

    return Response({
        'success': True,
        'rideId': f"KL-TRIP-{str(ride.id)[:6].upper()}",
        'status': 'CANCELLED',
        'cancellationFee': float(cancellation_fee),
        'message': 'Ride cancelled successfully. No cancellation fee charged.',
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 15. Reviews & Ratings
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def submit_review(request):
    """
    Bilateral rating score (1-5) and comment.
    Body: { "ride_id": "...", "rating": 5, "comment": "Great driving, very polite!" }
    """
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Please sign in to review a ride.'}, status=status.HTTP_401_UNAUTHORIZED)
    ride_id = request.data.get('ride_id')
    if ride_id:
        ride = _resolve_ride_for_user(ride_id, customer)
    else:
        # Older clients omit the ride ID.
        ride = Ride.objects.filter(customer=customer, status=RideStatus.COMPLETED).order_by('-created_at').first()
    if not ride or ride.customer_id != customer.id or ride.status != RideStatus.COMPLETED or not ride.driver_id:
        return Response({'error': 'Completed ride not found'}, status=status.HTTP_404_NOT_FOUND)
    driver = ride.driver
    try:
        rating = int(request.data.get('rating'))
    except (TypeError, ValueError):
        rating = 0
    if not 1 <= rating <= 5:
        return Response({'error': 'Choose a rating from 1 to 5.'}, status=status.HTTP_400_BAD_REQUEST)
    comment = request.data.get('comment') or ''

    review, _ = Review.objects.update_or_create(
        ride=ride,
        reviewer=customer,
        reviewee=driver,
        defaults={
            'rating': rating,
            'comment': comment,
        }
    )

    return Response({
        'success': True,
        'reviewId': str(review.id),
        'rating': review.rating,
        'message': 'Thank you for your rating! It helps keep Tazki safe and reliable.'
    }, status=status.HTTP_201_CREATED)


# ─────────────────────────────────────────────────────────────────────────────
# 16. Available Coupons List
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
def list_coupons(request):
    """
    Returns active promo coupons for passenger view.
    """
    coupons = Coupon.objects.filter(is_active=True, valid_from__lte=timezone.now())
    return Response([
        {
            'code': c.code,
            'title': c.title,
            'discountPercent': float(c.discount_percent),
            'flatDiscount': float(c.flat_discount_amount),
            'maxDiscount': float(c.max_discount_amount),
        }
        for c in coupons
    ], status=status.HTTP_200_OK)



# ─────────────────────────────────────────────────────────────────────────────
# 17. Update Ride Status (Driver Lifecycle Progression)
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def update_ride_status(request, ride_id):
    """
    Transitions ride through lifecycle:
    ACCEPTED -> DRIVER_ARRIVED -> IN_PROGRESS -> COMPLETED
    Body: { "status": "DRIVER_ARRIVED" | "IN_PROGRESS" | "COMPLETED", "pin": "4821", "distance_km": 6.4, "duration_minutes": 18 }
    """
    user = getattr(request, 'user', None)
    if not user or not user.is_authenticated:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    new_status = str(request.data.get('status') or '').strip().upper()
    valid_statuses = [RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS, RideStatus.COMPLETED]
    if new_status not in valid_statuses:
        return Response({
            'error': f"Invalid status '{new_status}'. Must be one of: {valid_statuses}"
        }, status=status.HTTP_400_BAD_REQUEST)

    clean_id = ride_id.replace('KL-TRIP-', '').replace('#', '').strip()

    with transaction.atomic():
        base_qs = Ride.objects.select_for_update(of=('self',)).select_related('customer', 'driver', 'vehicle_category', 'vehicle')
        scoped_qs = base_qs.filter(models.Q(customer=user) | models.Q(driver=user))
        ride = None

        if clean_id.lower() == 'latest':
            ride = (
                scoped_qs.filter(
                    status__in=[RideStatus.REQUESTED, RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS]
                ).order_by('-created_at').first()
                or scoped_qs.order_by('-created_at').first()
            )
        else:
            try:
                val = uuid.UUID(clean_id)
                ride = scoped_qs.filter(id=val).first()
            except (ValueError, TypeError, AttributeError):
                if len(clean_id) >= 4:
                    ride = next(
                        (r for r in scoped_qs.order_by('-created_at') if str(r.id).replace('-', '').lower().startswith(clean_id.lower())),
                        None,
                    )

        if not ride:
            return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)

        # Participant authorization
        if ride.driver_id != user.id or user.role != UserRole.DRIVER:
            return Response({'error': 'Only the assigned driver can update ride status'}, status=status.HTTP_403_FORBIDDEN)

        allowed_next = Ride.LEGAL_TRANSITIONS.get(ride.status, [])
        if new_status not in allowed_next:
            return Response({
                'error': f"Illegal state transition from '{ride.status}' to '{new_status}'.",
                'currentStatus': ride.status,
                'allowedTransitions': allowed_next,
            }, status=status.HTTP_409_CONFLICT)

        # Lock-bound per-assignment PIN attempts (fail closed on missing legacy PIN).
        if new_status == RideStatus.IN_PROGRESS:
            pin = request.data.get('pin')
            if ride.start_pin_attempts >= 5:
                return Response({'error': 'PIN attempts exhausted. Contact support.'}, status=status.HTTP_429_TOO_MANY_REQUESTS)
            if not ride.start_pin or not ride.trip_pin_hash or not pin or not ride.verify_trip_pin(str(pin).strip()):
                ride.start_pin_attempts += 1
                ride.save(update_fields=['start_pin_attempts','updated_at'])
                return Response({'error': 'Invalid 4-digit OTP PIN provided'}, status=status.HTTP_400_BAD_REQUEST)
            ride.start_pin = ''
            ride.started_at = timezone.now()
            ride.set_completion_pin(dispatch.new_pin())

        if new_status == RideStatus.DRIVER_ARRIVED:
            ride.driver_arrived_at = timezone.now()

        # Verify Arrival/Completion OTP, calculate fare and settlement when completing trip
        if new_status == RideStatus.COMPLETED:
            arrival_pin = request.data.get('arrival_pin') or request.data.get('pin')
            if ride.completion_pin_attempts >= 5:
                return Response({'error': 'PIN attempts exhausted. Contact support.'}, status=status.HTTP_429_TOO_MANY_REQUESTS)
            if not ride.completion_pin_hash or not arrival_pin or not ride.verify_completion_pin(str(arrival_pin).strip()):
                ride.completion_pin_attempts += 1
                ride.save(update_fields=['completion_pin_attempts','updated_at'])
                return Response({'error': 'Invalid or missing 4-digit Arrival OTP PIN'}, status=status.HTTP_400_BAD_REQUEST)
            ride.completion_pin = ""

            quote = getattr(ride, 'fare_quote', None)
            ride.completed_at = timezone.now()
            # Actual route distance is not inferred from untrusted driver input.
            # Up-front quote remains the amount owed even if actual duration differs.
            ride.actual_duration_minutes = max(0, int((ride.completed_at - ride.started_at).total_seconds() / 60)) if ride.started_at else None
            # For legacy rides retain the historical fare and transition safely,
            # but do not create a new financial settlement from an unverified quote.
            if quote:
                gross = quote.gross_fare
                ride.final_fare = gross
                RideSettlement.objects.get_or_create(ride=ride, defaults={
                    'gross_fare': gross, 'platform_commission': quote.platform_commission,
                    'driver_net_earnings': quote.driver_net,
                })
            # Earned value (RideSettlement) is distinct from cash receipt / captured digital
            # funds (MoneyPosting). No withdrawable ledger credit at trip completion.

        ride.status = new_status
        ride.save()

        push_telemetry_event('/api/rides/status-update', {
            'rideId': str(ride.id), 'status': ride.status, 'version': ride.updated_at.isoformat(),
            'driverId': str(ride.driver_id) if ride.driver_id else '',
        })

    # Send Push Notifications for key Uber/Rapido ride milestones
    if ride.customer:
        driver_name = (ride.driver.full_name if ride.driver else None) or 'Your driver'
        if ride.status == RideStatus.DRIVER_ARRIVED:
            notify_user(
                ride.customer,
                title="Driver Has Arrived!",
                body=f"{driver_name} is at your pickup point. Open Tazki to see your trip PIN.",
                data={'rideId': str(ride.id), 'type': 'DRIVER_ARRIVED'},
                channel_id="ride-updates",
                sound="default",
            )
        elif ride.status == RideStatus.IN_PROGRESS and ride.completion_pin:
            notify_user(
                ride.customer,
                title="Trip Started!",
                body=f"Your ride is underway. Open Tazki for your arrival OTP.",
                data={'rideId': str(ride.id), 'type': 'TRIP_STARTED'},
                channel_id="ride-updates",
                sound="default",
            )
        elif ride.status == RideStatus.COMPLETED:
            fare_val = float(ride.final_fare or ride.estimated_fare or 0)
            notify_user(
                ride.customer,
                title="Trip Completed",
                body=f"You have arrived safely. Total fare: ₹{fare_val:.0f}. Thank you for riding with Tazki!",
                data={'rideId': str(ride.id), 'type': 'RIDE_COMPLETED'},
                channel_id="ride-updates",
                sound="default",
            )

    return Response({
        'success': True,
        'rideId': f"KL-TRIP-{str(ride.id)[:6].upper()}",
        'status': ride.status,
        'startedAt': ride.started_at.isoformat() if ride.started_at else None,
        'completedAt': ride.completed_at.isoformat() if ride.completed_at else None,
        'message': f"Ride status successfully updated to {ride.status}"
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 17b. Driver Accept / Reject / Incoming Offers
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def driver_accept_ride(request, ride_id):
    """
    Driver explicitly accepts a dispatched ride offer.
    Uses an atomic row lock so two drivers cannot claim the same ride.
    """
    clean_id = ride_id.replace('KL-TRIP-', '').replace('#', '').strip()
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    try:
        with transaction.atomic():
            driver_user = User.objects.select_for_update().get(pk=driver_user.pk)
            if not driver_user.is_active or driver_user.role != UserRole.DRIVER:
                return Response({'error':'Driver mode is no longer available'},status=status.HTTP_403_FORBIDDEN)
            qs = Ride.objects.select_for_update(of=('self',)).select_related('customer', 'driver', 'vehicle_category')
            try:
                ride = qs.filter(id=uuid.UUID(clean_id)).first()
            except (ValueError, TypeError, AttributeError):
                allowed_ids = dispatch.open_offers(driver_user).values('attempt__ride_id')
                matching = list(qs.filter(id__in=allowed_ids, id__istartswith=clean_id)[:2]) if len(clean_id) >= 6 else []
                ride = matching[0] if len(matching) == 1 else None
            if not ride:
                return Response({'error': 'Ride offer not found or already closed'}, status=status.HTTP_404_NOT_FOUND)
            driver_profile = DriverProfile.objects.select_for_update().filter(user=driver_user).first()
            if not dispatch.approved_profile(driver_profile) or not driver_profile.is_online:
                return Response({'error': 'Approved online driver required'}, status=status.HTTP_403_FORBIDDEN)

            if ride.status != RideStatus.REQUESTED:
                return Response(
                    {'error': f'Ride is already {ride.status} and cannot be accepted.'},
                    status=status.HTTP_409_CONFLICT,
                )

            if ride.vehicle_category and ride.vehicle_category.is_womens_only:
                driver_gender = (getattr(getattr(driver_user, 'profile', None), 'gender', None) or '').strip().upper()
                if driver_gender != 'FEMALE':
                    return Response(
                        {
                            'success': False,
                            'code': 'PINK_CAB_WOMEN_ONLY',
                            'error': 'Pink Cab rides can only be accepted by verified female driver partners.',
                        },
                        status=status.HTTP_403_FORBIDDEN,
                    )

            if Ride.objects.filter(
                driver=driver_user,
                status__in=[RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
            ).exists():
                return Response(
                    {'error': 'You already have an active ride in progress.'},
                    status=status.HTTP_409_CONFLICT,
                )

            offer = dispatch.current_offer(driver_user, ride)
            if not dispatch.validate_current_offer(driver_profile, ride, offer):
                return Response({'error': 'No valid active offer for this driver'}, status=status.HTTP_403_FORBIDDEN)
            active_vehicle = dispatch.eligible_vehicle(driver_profile, ride.vehicle_category_id)
            ride.driver = driver_user
            ride.vehicle = active_vehicle
            ride.status = RideStatus.ACCEPTED
            ride.accepted_at = timezone.now()
            if not ride.start_pin:
                ride.set_trip_pin(dispatch.new_pin())
            ride.save()
            dispatch.close_attempt(ride, accepted_offer=offer)
            push_telemetry_event('/api/rides/status-update', {'rideId': str(ride.id), 'status': ride.status,
                'version': ride.updated_at.isoformat(), 'driverId': str(driver_user.id)})
    except IntegrityError:
        return Response(
            {'error': 'Ride already accepted or you already have an active ride in progress.'},
            status=status.HTTP_409_CONFLICT,
        )

    revs = Review.objects.filter(reviewee=driver_user)
    avg_r = revs.aggregate(models.Avg('rating'))['rating__avg']
    driver_payload = {
        'id': str(driver_user.id),
        'name': driver_user.full_name or 'Driver Partner',
        'phone': driver_user.mobile_number or '',
        'rating': round(float(avg_r), 1) if avg_r else 4.9,
        'totalTrips': Ride.objects.filter(driver=driver_user, status=RideStatus.COMPLETED).count(),
        'vehiclePlate': active_vehicle.registration_number if active_vehicle else '',
        'vehicleModel': f"{active_vehicle.make} {active_vehicle.model}" if active_vehicle else 'Cab',
        'vehicleColor': active_vehicle.color if active_vehicle else 'White',
    }

    # Send Push Notification with Driver details + Customer's 4-digit OTP PIN
    if ride.customer:
        vehicle_label = driver_payload['vehicleModel'] or 'Cab'
        plate_label = f" ({driver_payload['vehiclePlate']})" if driver_payload['vehiclePlate'] else ""
        notify_user(
            ride.customer,
            title="Ride Accepted!",
            body=f"{driver_payload['name']} is on the way in {vehicle_label}{plate_label}. Open Tazki for your ride PIN.",
            data={
                'rideId': str(ride.id),
                'type': 'RIDE_ACCEPTED',
                'driverName': driver_payload['name'],
            },
            channel_id="ride-updates",
            sound="default",
        )

    pickup_stop = ride.stops.filter(stop_type=StopType.PICKUP).first()
    dest_stop = ride.stops.filter(stop_type=StopType.DESTINATION).first()
    latest_payment = ride.payments.order_by('-created_at').first()

    gross = ride.estimated_fare or Decimal('0')
    driver_net = driver_net_for_ride(ride)

    cust_rating = 4.9
    cust_trips = 0
    if ride.customer:
        c_revs = Review.objects.filter(reviewee=ride.customer)
        c_avg = c_revs.aggregate(models.Avg('rating'))['rating__avg']
        if c_avg:
            cust_rating = round(float(c_avg), 1)
        cust_trips = Ride.objects.filter(customer=ride.customer, status=RideStatus.COMPLETED).count()

    return Response({
        'success': True,
        'rideId': f"KL-TRIP-{str(ride.id)[:6].upper()}",
        'dbId': str(ride.id),
        'status': ride.status,
        'driver': driver_payload,
        'acceptedAt': ride.accepted_at.isoformat(),
        'pickup': {
            'title': (pickup_stop.title or 'Pickup Point') if pickup_stop else 'Pickup Point',
            'address': (pickup_stop.address or 'Pickup Location') if pickup_stop else 'Pickup Location',
            'lat': float(pickup_stop.latitude) if pickup_stop and pickup_stop.latitude is not None else None,
            'lng': float(pickup_stop.longitude) if pickup_stop and pickup_stop.longitude is not None else None,
        },
        'destination': {
            'title': (dest_stop.title or 'Destination') if dest_stop else 'Destination',
            'address': (dest_stop.address or 'Destination') if dest_stop else 'Destination',
            'lat': float(dest_stop.latitude) if dest_stop and dest_stop.latitude is not None else None,
            'lng': float(dest_stop.longitude) if dest_stop and dest_stop.longitude is not None else None,
        },
        'distanceKm': float(ride.estimated_distance_km) if ride.estimated_distance_km is not None else None,
        'durationMins': int(ride.estimated_duration_minutes) if ride.estimated_duration_minutes is not None else None,
        'fare': float(gross),
        'driverEarnings': float(driver_net),
        'paymentMethod': latest_payment.payment_method if latest_payment else PaymentMethod.CASH,
        'customer': {
            'name': (ride.customer.full_name or 'Passenger') if ride.customer else 'Passenger',
            'phone': (ride.customer.mobile_number or '') if ride.customer else '',
            'rating': cust_rating,
            'totalTrips': cust_trips,
        },
        'message': 'Ride successfully accepted by driver.'
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def driver_reject_ride(request, ride_id):
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver authentication required'}, status=status.HTTP_401_UNAUTHORIZED)
    try:
        ride_uuid = uuid.UUID(ride_id)
    except (ValueError, TypeError):
        return Response({'error': 'Valid ride ID required'}, status=status.HTTP_400_BAD_REQUEST)
    with transaction.atomic():
        ride = Ride.objects.select_for_update().filter(pk=ride_uuid, status=RideStatus.REQUESTED).first()
        offer = dispatch.current_offer(driver_user, ride) if ride else None
        if not offer:
            return Response({'error': 'No active offer'}, status=status.HTTP_404_NOT_FOUND)
        offer.status = OfferStatus.DECLINED
        offer.closed_at = timezone.now()
        offer.reason = 'Driver declined'
        offer.save(update_fields=['status','closed_at','reason'])
    return Response({'success': True, 'message': 'Offer declined'})


@api_view(['GET'])
def driver_incoming_ride(request):
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver authentication required'}, status=status.HTTP_401_UNAUTHORIZED)
    profile = getattr(driver_user,'driver_profile',None)
    if not dispatch.approved_profile(profile) or not profile.is_online:
        return Response({'pendingOffer': None})
    _purge_expired_unaccepted_rides()
    for offer in dispatch.open_offers(driver_user).order_by('distance_km','created_at'):
        if dispatch.validate_current_offer(profile, offer.attempt.ride, offer):
            payload = dispatch.offer_payload(offer)
            payload['rideId'] = payload['displayId']
            return Response({'pendingOffer': payload})
    return Response({'pendingOffer': None})


@api_view(['GET'])
def driver_available_rides(request):
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver authentication required'}, status=status.HTTP_401_UNAUTHORIZED)
    profile = getattr(driver_user,'driver_profile',None)
    if not profile:
        return Response({'error': 'Driver profile not found'}, status=status.HTTP_404_NOT_FOUND)
    _purge_expired_unaccepted_rides()
    busy = Ride.objects.filter(driver=driver_user, status__in=dispatch.ACTIVE_ASSIGNED).exists()
    eligible = dispatch.approved_profile(profile) and profile.is_online
    offers = []
    if eligible and not busy:
        for offer in dispatch.open_offers(driver_user).order_by('distance_km','created_at'):
            if dispatch.validate_current_offer(profile, offer.attempt.ride, offer):
                payload = dispatch.offer_payload(offer)
                payload['rideId'] = payload['displayId']
                offers.append(payload)
    return Response({'isOnline': bool(eligible), 'hasActiveRide': busy, 'count': len(offers), 'rides': offers})


# ─────────────────────────────────────────────────────────────────────────────
# 18. Active Ride Lookup
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
def get_active_ride(request):
    """
    Returns currently active ride (REQUESTED, ACCEPTED, DRIVER_ARRIVED, IN_PROGRESS)
    scoped strictly to the authenticated requesting user.
    """
    user = getattr(request, 'user', None)
    if not user or not user.is_authenticated:
        return Response({'activeRide': None}, status=status.HTTP_200_OK)

    _purge_expired_unaccepted_rides(10)
    active_statuses = [
        RideStatus.REQUESTED,
        RideStatus.ACCEPTED,
        RideStatus.DRIVER_ARRIVED,
        RideStatus.IN_PROGRESS
    ]
    explicit_role = (request.GET.get('role') or '').strip().upper()
    active_role = explicit_role or (getattr(user, 'role', '') or '').strip().upper()

    base_qs = (
        Ride.objects.filter(status__in=active_statuses)
        .select_related('customer', 'driver', 'vehicle_category', 'vehicle')
        .prefetch_related('stops', 'fare_breakdown', 'payments')
        .order_by('-created_at')
    )

    if active_role == UserRole.DRIVER:
        ride = base_qs.filter(driver=user).first()
        if not ride and not explicit_role:
            ride = base_qs.filter(customer=user).first()
    else:
        ride = base_qs.filter(customer=user).first()
        if not ride and not explicit_role:
            ride = base_qs.filter(driver=user).first()

    if not ride:
        return Response({'activeRide': None}, status=status.HTTP_200_OK)

    pickup = ride.stops.filter(stop_type=StopType.PICKUP).first()
    dest = ride.stops.filter(stop_type=StopType.DESTINATION).first()
    latest_payment = ride.payments.order_by('-created_at').first()

    is_customer = (ride.customer_id == user.id)
    customer_ride_pin = None
    if is_customer and ride.status in (RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED) and ride.customer:
        customer_ride_pin = ride.start_pin or None

    completion_otp = (
        (ride.completion_pin or None)
        if (is_customer and ride.status == RideStatus.IN_PROGRESS)
        else None
    )

    fare_value = ride.final_fare if ride.final_fare is not None else ride.estimated_fare
    fare_val = float(fare_value) if fare_value is not None else None
    driver_net_val = float(driver_net_for_ride(ride))

    customer_obj = None
    if ride.customer:
        c_avg = Review.objects.filter(reviewee=ride.customer).aggregate(models.Avg('rating'))['rating__avg']
        customer_obj = {
            'id': str(ride.customer.id),
            'name': ride.customer.full_name or 'Customer',
            'phone': ride.customer.mobile_number or '',
            'rating': round(float(c_avg), 1) if c_avg else 4.9,
            'totalTrips': Ride.objects.filter(customer=ride.customer, status=RideStatus.COMPLETED).count(),
        }

    driver_obj = None
    if ride.driver:
        d_avg = Review.objects.filter(reviewee=ride.driver).aggregate(models.Avg('rating'))['rating__avg']
        d_loc = getattr(getattr(ride.driver, 'driver_profile', None), 'current_location', None)
        if ride.status not in dispatch.ACTIVE_ASSIGNED or (d_loc and d_loc.recorded_at < timezone.now()-timedelta(seconds=dispatch.GPS_TTL_SECONDS)):
            d_loc = None
        driver_obj = {
            'id': str(ride.driver.id),
            'name': ride.driver.full_name,
            'phone': ride.driver.mobile_number,
            'rating': round(float(d_avg), 1) if d_avg else None,
            'totalTrips': Ride.objects.filter(driver=ride.driver, status=RideStatus.COMPLETED).count(),
            'vehiclePlate': ride.vehicle.registration_number if ride.vehicle else '',
            'vehicleModel': f"{ride.vehicle.make} {ride.vehicle.model}" if ride.vehicle else '',
            'vehicleColor': ride.vehicle.color if ride.vehicle else '',
            'lat': float(d_loc.latitude) if (d_loc and d_loc.latitude is not None) else None,
            'lng': float(d_loc.longitude) if (d_loc and d_loc.longitude is not None) else None,
        }

    return Response({
        'activeRide': {
            'id': f"KL-TRIP-{str(ride.id)[:6].upper()}",
            'dbId': str(ride.id),
            'status': ride.status,
            'otpPin': customer_ride_pin,
            'completionOtp': completion_otp,
            'otpRequired': bool(ride.trip_pin_hash),
            'paymentMethod': latest_payment.payment_method if latest_payment else PaymentMethod.CASH,
            'paymentStatus': latest_payment.status if latest_payment else PaymentStatus.PENDING,
            'customer': customer_obj,
            'driver': driver_obj,
            'vehicle': {
                'plate': ride.vehicle.registration_number,
                'model': f"{ride.vehicle.make} {ride.vehicle.model}",
                'color': ride.vehicle.color,
            } if ride.vehicle else None,
            'pickup': {
                'title': pickup.title if pickup else 'Pickup Point',
                'address': pickup.address if pickup else '',
                'lat': float(pickup.latitude) if pickup and pickup.latitude is not None else None,
                'lng': float(pickup.longitude) if pickup and pickup.longitude is not None else None,
            },
            'destination': {
                'title': dest.title if dest else 'Destination',
                'address': dest.address if dest else '',
                'lat': float(dest.latitude) if dest and dest.latitude is not None else None,
                'lng': float(dest.longitude) if dest and dest.longitude is not None else None,
            },
            'fare': fare_val,
            'driverNetEarnings': driver_net_val,
            'distanceKm': float(ride.actual_distance_km if ride.actual_distance_km is not None else ride.estimated_distance_km) if ride.actual_distance_km is not None or ride.estimated_distance_km is not None else None,
            'durationMinutes': int(ride.actual_duration_minutes if ride.actual_duration_minutes is not None else ride.estimated_duration_minutes) if ride.actual_duration_minutes is not None or ride.estimated_duration_minutes is not None else None,
        }
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 19. Driver Trips History
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
def driver_trips(request):
    """
    Returns historical ride log for driver partner.
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response([], status=status.HTTP_200_OK)

    rides = (
        Ride.objects.filter(driver=driver_user)
        .select_related('customer', 'vehicle_category', 'vehicle')
        .prefetch_related('stops', 'fare_breakdown', 'settlement')
        .order_by('-created_at')
    )

    items = []
    for r in rides:
        pickup = r.stops.filter(stop_type=StopType.PICKUP).first()
        dest = r.stops.filter(stop_type=StopType.DESTINATION).first()
        net = getattr(getattr(r, 'settlement', None), 'driver_net_earnings', None)
        earning = net if net is not None else (r.final_fare or r.estimated_fare or Decimal('0.00'))

        time_diff = timesince(r.created_at, timezone.now())
        items.append({
            'id': f"KL-TRIP-{str(r.id)[:6].upper()}",
            'customerName': r.customer.full_name if r.customer else 'Rider',
            'timeAgo': f"{time_diff.split(',')[0]} ago",
            'pickup': pickup.address if pickup else 'Pickup Point',
            'dropoff': dest.address if dest else 'Destination',
            'earnings': f"₹{int(earning)}",
            'distance': f"{r.actual_distance_km or 0.0} km",
            'status': r.status.lower(),
            'rating': None,
        })

    return Response(items, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 20. Driver Earnings & Payout Analytics
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
def driver_earnings(request):
    """IST calendar reporting and separately verified withdrawal balance."""
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error':'Driver authentication required'}, status=403)
    profile = getattr(driver_user, 'driver_profile', None)
    if not profile:
        return Response({'error':'Driver profile not found'}, status=404)
    metrics = period_totals(driver_user)
    online_seconds = _get_driver_online_seconds_today(profile)
    fmt = lambda value: f"₹{value:.2f}"
    return Response({
        'summary': {
            'todayEarnings':fmt(metrics['today']), 'weeklyEarnings':fmt(metrics['weekly']),
            'monthlyEarnings':fmt(metrics['monthly']),
            'tripsCountToday':metrics['today_trips'], 'tripsCountWeekly':metrics['weekly_trips'],
            'tripsCountMonthly':metrics['monthly_trips'], 'onlineHoursToday':_format_online_duration(online_seconds),
            'onlineSecondsToday':online_seconds, 'isOnline':profile.is_online, 'acceptanceRate':'—',
            'grossFareToday':fmt(metrics['gross']), 'cashCollectedToday':fmt(metrics['cash']),
            'currentBalance':fmt(metrics['available']), 'withdrawableEarnings':fmt(metrics['available']),
            'commissionOwed':fmt(metrics['debt']), 'pendingPayout':fmt(metrics['pending']),
            'payoutEnabled':False, 'legacySettlementCount':metrics['legacy_count'],
            'legacyReportedEarnings':fmt(metrics['legacy_reported_net']),
        },
        'chartBreakdown':metrics['buckets'],
        'weeklyBreakdown':metrics['buckets']['weekly'],
        'bankAccount': {
            'bankName':'Bank Account', 'accountNumber':f"••••{str(profile.bank_account_number)[-4:]}",
            'ifsc':profile.bank_ifsc,
        } if profile.bank_account_number else None,
        'recentTransactions':posting_rows(driver_user),
    })


# ─────────────────────────────────────────────────────────────────────────────
# 21. Driver Vehicle Details & Documents
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
def driver_vehicle_details(request):
    """
    Returns real vehicle specs and compliance documents for driver partner.
    Returns vehicle: null if user is not a driver or has no registered vehicle.
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({
            'vehicle': None,
            'compliance': None,
            'message': 'You are not registered as a driver partner.'
        }, status=status.HTTP_200_OK)

    profile = getattr(driver_user, 'driver_profile', None)
    vehicle = profile.vehicles.filter(is_active=True).first() if profile else None

    if not vehicle:
        return Response({
            'vehicle': None,
            'compliance': None,
            'message': 'No vehicle registered. Please add vehicle details to begin driving.'
        }, status=status.HTTP_200_OK)

    docs = {d.document_type: d for d in profile.documents.filter(is_current=True)} if profile else {}
    rc_doc = docs.get(DocumentType.RC)
    ins_doc = docs.get(DocumentType.INSURANCE)
    puc_doc = docs.get(DocumentType.POLICE_CLEARANCE)

    return Response({
        'vehicle': {
            'id': str(vehicle.id),
            'plate': vehicle.registration_number,
            'make': vehicle.make,
            'model': vehicle.model,
            'year': vehicle.manufacture_year,
            'color': vehicle.color,
            'category': vehicle.category.name if vehicle.category else 'Vehicle',
            'seatingCapacity': vehicle.capacity,
            'ownershipType': vehicle.ownership_type,
            'isRcVerified': bool(rc_doc and document_is_verified(rc_doc)),
            'rcOwnerName': vehicle.rc_owner_name,
            'fuelType': vehicle.fuel_type,
        },
        'compliance': {
            'rcStatus': 'VERIFIED' if rc_doc and document_is_verified(rc_doc) else 'PENDING',
            'rcExpiry': rc_doc.expires_at.isoformat() if rc_doc and rc_doc.expires_at else None,
            'insuranceStatus': 'VERIFIED' if ins_doc and document_is_verified(ins_doc) else 'PENDING',
            'insurancePolicy': ins_doc.document_number if ins_doc else '',
            'insuranceExpiry': ins_doc.expires_at.isoformat() if ins_doc and ins_doc.expires_at else None,
            'pollutionStatus': 'VERIFIED' if puc_doc and document_is_verified(puc_doc) else 'PENDING',
            'pollutionExpiry': vehicle.puc_expiry_date.isoformat() if vehicle.puc_expiry_date else None,
            'commercialPermitStatus': 'UNVERIFIED',
            'permitType': 'Issuer confirmation required',
            'fitnessValidUntil': None,
        }
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 22. Driver GPS Location Update
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def update_driver_location(request):
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver authentication required'}, status=status.HTTP_401_UNAUTHORIZED)
    now = timezone.now()
    try:
        lat = float(request.data['latitude'])
        lng = float(request.data['longitude'])
        accuracy = float(request.data['accuracy'])
        recorded = datetime.fromtimestamp(float(request.data['timestamp']) / 1000, tz=now.tzinfo)
        if not all(math.isfinite(v) for v in (lat,lng,accuracy)) or not (-90<=lat<=90 and -180<=lng<=180 and 0<=accuracy<=100):
            raise ValueError
        if not now-timedelta(seconds=15) <= recorded <= now+timedelta(seconds=2):
            raise ValueError
    except (KeyError, TypeError, ValueError, OverflowError, OSError):
        return Response({'error': 'Fresh valid GPS fix and accuracy required'}, status=status.HTTP_400_BAD_REQUEST)

    with transaction.atomic():
        driver_user = User.objects.select_for_update().get(pk=driver_user.pk)
        if not driver_user.is_active or driver_user.role != UserRole.DRIVER:
            return Response({'error':'Driver mode is no longer available'},status=status.HTTP_403_FORBIDDEN)
        profile = DriverProfile.objects.select_for_update().filter(user=driver_user).first()
        ride = Ride.objects.filter(driver=driver_user, status__in=dispatch.ACTIVE_ASSIGNED).first()
        # Expired/revoked approval prevents future dispatch, not emergency continuity
        # for the already assigned passenger. Terminal/reassigned rides are denied.
        if not profile or (not ride and (not dispatch.approved_profile(profile) or not profile.is_online)):
            return Response({'error': 'Approved on-duty driver or active trip required'}, status=status.HTTP_403_FORBIDDEN)
        clock = DriverGPSClock.objects.filter(driver=profile).first()
        if clock and recorded <= clock.last_fix_at:
            return Response({'error':'Out-of-order location fix'}, status=status.HTTP_409_CONFLICT)
        old = DriverCurrentLocation.objects.filter(driver=profile).first()
        if old:
            seconds = (now-old.recorded_at).total_seconds()
            if seconds < 1.0:
                return Response({'error': 'Stale or too frequent location'}, status=status.HTTP_429_TOO_MANY_REQUESTS)
            # Permit noisy first fix/recovery after a gap, reject implausible jumps during a live stream.
            dist = dispatch.distance_km(old.latitude, old.longitude, lat, lng)
            if seconds <= dispatch.GPS_TTL_SECONDS and dist > 0.25 + seconds*0.07:
                return Response({'error': 'Implausible location displacement'}, status=status.HTTP_400_BAD_REQUEST)
        loc, _ = DriverCurrentLocation.objects.update_or_create(driver=profile, defaults={
            'latitude': Decimal(str(round(lat,6))), 'longitude': Decimal(str(round(lng,6))),
            'accuracy_meters': Decimal(str(round(accuracy,2))),
        })
        DriverGPSClock.objects.update_or_create(driver=profile,defaults={'last_fix_at': recorded})
        if ride:
            payload = {'rideId': str(ride.pk), 'driverId': str(driver_user.pk),
                'coordinate': {'latitude': lat, 'longitude': lng},
                'timestamp': int(recorded.timestamp()*1000), 'interpolationDurationMs': 3000}
            transaction.on_commit(lambda: transmit('/api/rides/location', payload))
    return Response({'success': True, 'recordedAt': loc.recorded_at.isoformat()})


@api_view(['GET'])
def nearby_active_drivers(request):
    user = get_request_customer(request)
    if not user:
        return Response({'error':'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)
    try:
        lat = float(request.query_params['lat'])
        lng = float(request.query_params['lng'])
        radius = min(2.0, float(request.query_params.get('radius', 2.0)))
        if not all(math.isfinite(v) for v in (lat,lng,radius)) or not(-90<=lat<=90 and -180<=lng<=180 and radius>0):
            raise ValueError
    except (KeyError, TypeError, ValueError):
        return Response({'error': 'Valid nearby search location required'}, status=status.HTTP_400_BAD_REQUEST)
    now = timezone.now()
    candidates = dispatch.find_candidates(lat,lng,radius=radius,now=now)
    drivers=[]
    for profile,distance in candidates[:50]:
        loc = profile.current_location
        veh = dispatch.eligible_vehicle(profile)
        # Customer maps show an approximate marker, not an identifiable GPS track.
        drivers.append({'driverId': dispatch.coarse_driver_id(user.pk,profile.user_id,now),
            'coordinate': {'latitude': round(float(loc.latitude),3),'longitude':round(float(loc.longitude),3)},
            'category': veh.category.code.lower(), 'distanceKm': round(distance,1),
            'timestamp': int(loc.recorded_at.timestamp()*1000)})
    return Response({'drivers':drivers})


# ─────────────────────────────────────────────────────────────────────────────
# 23. Interactive Database Visualizer Dashboard (HTML)
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
@permission_classes([AllowAny])
def driver_categories(request):
    """
    Returns available vehicle categories for driver partner onboarding.
    """
    categories = VehicleCategory.objects.filter(is_active=True).order_by('display_order', 'name')
    data = [
        {
            'id': str(c.id),
            'name': c.name,
            'code': c.code,
            'service_type': c.service_type,
            'description': c.description,
            'icon_name': c.icon_name,
            'icon_library': c.icon_library,
            'capacity': c.capacity,
            'is_womens_only': c.is_womens_only,
        }
        for c in categories
    ]
    return Response({'categories': data}, status=status.HTTP_200_OK)


@api_view(['POST'])
@transaction.atomic
def register_driver_partner(request):
    """Submit a driver application for the authenticated account only."""
    from accounts.views import format_user_payload, normalize_mobile

    user = request.user
    if not user or not user.is_authenticated:
        return Response({
            'success': False,
            'message': 'Please sign in to register as a driver partner.'
        }, status=status.HTTP_401_UNAUTHORIZED)

    if user.role not in (UserRole.USER, UserRole.DRIVER) or user.is_staff or user.is_superuser:
        return Response({'error': 'Only customer or driver applicants may register.'}, status=403)
    # NO KEY UPDATE allows concurrent FK inserts to the user while waiting for the
    # profile lock. Match acceptance also takes the profile lock before eligibility
    # checks, so re-check active assignments after both locks are acquired.
    user = User.objects.select_for_update(no_key=True).get(pk=user.pk)
    if user.role not in (UserRole.USER, UserRole.DRIVER) or user.is_staff or user.is_superuser or not user.is_active:
        return Response({'error': 'Only customer or driver applicants may register.'}, status=403)
    original_role = user.role
    profile = DriverProfile.objects.select_for_update().filter(user=user).first()
    if Ride.objects.filter(models.Q(driver=user) | models.Q(customer=user),
        status__in=[RideStatus.REQUESTED, RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS]).exists():
        return Response({'message': 'Complete or cancel your current ride before changing your application.'}, status=409)
    data = request.data
    if data.get('aadhaar_number') or data.get('documents') or any(
            key in data for key in ('aadhaar_file_url', 'dl_file_url', 'rc_file_url', 'insurance_file_url')):
        return Response({'message': 'Use private document uploads after registration. Full Aadhaar and public URLs are not accepted.'}, status=400)
    full_name = data.get('full_name', user.full_name)
    if not isinstance(full_name, str) or not 1 <= len(full_name.strip()) <= 150:
        return Response({'success': False, 'message': 'Enter your full name (up to 150 characters).'},
                        status=status.HTTP_400_BAD_REQUEST)
    raw_mobile = data.get('mobile_number', data.get('phone', user.mobile_number))
    mobile = normalize_mobile(raw_mobile) if isinstance(raw_mobile, str) else ''
    if not re.fullmatch(r'\+91[6-9][0-9]{9}', mobile):
        return Response({'success': False, 'message': 'Enter a valid 10-digit Indian mobile number.'},
                        status=status.HTTP_400_BAD_REQUEST)
    conflict = {'success': False, 'message': 'This mobile number is already linked to another account.'}
    if User.objects.exclude(pk=user.pk).filter(mobile_number__in=[mobile, mobile[1:], mobile[3:]]).exists():
        return Response(conflict, status=status.HTTP_409_CONFLICT)

    raw_license = str(data.get('license_number', '')).strip()
    raw_reg = str(data.get('registration_number', '')).strip().upper()
    dob_str = str(data.get('date_of_birth', '')).strip()
    ownership_type = str(data.get('ownership_type', VehicleOwnershipType.OWNED)).strip().upper()
    if ownership_type not in (VehicleOwnershipType.OWNED, VehicleOwnershipType.RENTED):
        return Response({'message': 'Select a valid vehicle ownership type.'}, status=400)

    make = str(data.get('make', '')).strip()
    model = str(data.get('model', '')).strip()
    cat_code = str(data.get('vehicle_category_code', 'AUTO')).strip().upper()
    category = _resolve_vehicle_category(cat_code)
    if not category:
        return Response({'message': 'Selected vehicle category is unavailable.'}, status=400)
    color = str(data.get('color', '')).strip()
    bank_fields = {'bank_account_number': 50, 'bank_ifsc': 20, 'bank_account_holder_name': 150}
    if any(len(value) > 50 for value in (make, model, color)) or any(
        key in data and (not isinstance(data[key], str) or len(data[key].strip()) > limit)
        for key, limit in bank_fields.items()
    ):
        return Response({'message': 'Vehicle or payout details are invalid.'}, status=400)

    dl_valid, dl_result = normalize_and_validate_dl(raw_license)
    if not dl_valid:
        return Response({
            'success': False,
            'message': dl_result,
        }, status=status.HTTP_400_BAD_REQUEST)
    license_number = dl_result

    rc_valid, rc_result = normalize_and_validate_rc(raw_reg)
    if not rc_valid:
        return Response({
            'success': False,
            'message': rc_result,
        }, status=status.HTTP_400_BAD_REQUEST)
    reg_number = rc_result

    try:
        parsed_dob = parse_date(dob_str) if dob_str else None
        year = int(data.get('manufacture_year') or 2022)
        capacity = int(data.get('capacity') or category.capacity)
        if dob_str and not parsed_dob or year < 1990 or year > timezone.localdate().year + 1 or not 1 <= capacity <= 20:
            raise ValueError
    except (TypeError, ValueError, OverflowError):
        return Response({'message': 'Enter a valid date of birth, manufacture year and vehicle capacity.'}, status=400)
    if DriverProfile.objects.exclude(user=user).filter(license_number=license_number).exists():
        return Response({'message': 'Driving licence reference unavailable.'}, status=409)
    if Vehicle.objects.exclude(driver__user=user).filter(registration_number=reg_number).exists():
        return Response({'message': 'Vehicle registration reference unavailable.'}, status=409)

    # 1. Update user role to DRIVER first (satisfies DriverProfile.clean())
    user.role = UserRole.DRIVER
    user.full_name = full_name.strip()
    user.mobile_number = mobile
    try:
        user.save(update_fields=['role', 'full_name', 'mobile_number', 'updated_at'])
    except IntegrityError:
        transaction.set_rollback(True)
        return Response(conflict, status=status.HTTP_409_CONFLICT)

    # 2. DriverProfile
    if not profile:
        existing_lic = DriverProfile.objects.filter(license_number=license_number).exclude(user=user).first()
        if existing_lic:
            transaction.set_rollback(True)
            return Response({
                'success': False,
                'message': 'This driving license number is already registered with another driver.',
            }, status=status.HTTP_409_CONFLICT)

        profile = DriverProfile.objects.create(
            user=user,
            license_number=license_number,
            approval_status=ApprovalStatus.PENDING,
            is_online=False,
            date_of_birth=parsed_dob,
            bank_account_number=str(data.get('bank_account_number', '')).strip(),
            bank_ifsc=str(data.get('bank_ifsc', '')).strip(),
            bank_account_holder_name=str(data.get('bank_account_holder_name', user.full_name or '')).strip(),
        )
    else:
        profile.license_number = license_number
        if parsed_dob:
            profile.date_of_birth = parsed_dob
        if data.get('bank_account_number'):
            profile.bank_account_number = str(data.get('bank_account_number')).strip()
        if data.get('bank_ifsc'):
            profile.bank_ifsc = str(data.get('bank_ifsc')).strip()
        if data.get('bank_account_holder_name'):
            profile.bank_account_holder_name = str(data.get('bank_account_holder_name')).strip()
        profile.save()

    # 4. Vehicle

    Vehicle.objects.filter(driver=profile, is_active=True).update(is_active=False)

    existing_veh = Vehicle.objects.filter(registration_number=reg_number).first()
    if existing_veh:
        if existing_veh.driver == profile:
            veh = existing_veh
            veh.category = category
            veh.make = make or veh.make or 'Bajaj'
            veh.model = model or veh.model or 'RE Auto'
            veh.manufacture_year = year
            veh.color = color
            veh.capacity = capacity
            veh.ownership_type = ownership_type
            veh.is_active = True
            veh.is_rc_verified = False
            veh.save()
        else:
            transaction.set_rollback(True)
            return Response({
                'success': False,
                'message': 'This vehicle registration number is already registered with another driver.',
            }, status=status.HTTP_409_CONFLICT)
    else:
        veh = Vehicle.objects.create(
            driver=profile,
            category=category,
            registration_number=reg_number,
            make=make or 'Bajaj',
            model=model or 'RE Auto',
            manufacture_year=year,
            color=color,
            capacity=capacity,
            ownership_type=ownership_type,
            is_active=True,
        )

    # Material resubmission retires prior evidence; existing records remain for audit.
    profile.documents.filter(is_current=True).update(is_current=False)
    from drivers.models import DriverUploadGrant
    DriverUploadGrant.objects.filter(driver=profile, used_at__isnull=True).update(used_at=timezone.now())
    profile.is_aadhaar_verified = False
    profile.is_dl_verified = False
    profile.is_online = False
    profile.online_since = None
    profile.review_flag_reason = "Application submitted; private evidence and manual issuer review required"
    profile.kyc_rejection_reason = ""
    profile.save()
    profile.vehicles.filter(is_active=True).update(is_rc_verified=False)
    invalidate_approval(profile)
    from drivers.models import DriverComplianceEvent
    DriverComplianceEvent.objects.create(driver=profile, actor=user, action='APPLICATION_SUBMITTED')

    msg = "Application submitted. Upload private identity, licence, RC and insurance evidence in Driver Verification. Your account stays pending."
    new_token = None
    if original_role != user.role:
        from accounts.authentication import reissue_access_token
        new_token = reissue_access_token(request.auth, user)

    return Response({
        'success': True,
        'message': msg,
        'approvalStatus': profile.approval_status,
        'needsManualReview': profile.needs_manual_review,
        'scheduledApprovalAt': profile.scheduled_approval_at.isoformat() if profile.scheduled_approval_at else None,
        'reviewFlagReason': profile.review_flag_reason,
        'token': new_token,
        'token_type': 'Bearer',
        'user': format_user_payload(user),
        'vehicle': {
            'id': str(veh.id),
            'plate': veh.registration_number,
            'make': veh.make,
            'model': veh.model,
            'year': veh.manufacture_year,
            'color': veh.color,
            'category': veh.category.name if veh.category else '',
            'seatingCapacity': veh.capacity,
            'ownershipType': veh.ownership_type,
            'isRcVerified': veh.is_rc_verified,
        }
    }, status=status.HTTP_201_CREATED)


# ─────────────────────────────────────────────────────────────────────────────
# 23. Device Push Notification Token Registration
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def push_token_update(request):
    """
    Registers or updates user's Expo / FCM device push notification token.
    """
    customer = request.user if request.user.is_authenticated else None
    if not customer:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    token = request.data.get('pushToken', '').strip()
    profile, _ = UserProfile.objects.get_or_create(user=customer)
    profile.push_token = token
    profile.save(update_fields=['push_token', 'updated_at'])

    return Response({
        'success': True,
        'message': 'Device push token successfully registered.'
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 24. In-App Ride Chat (Passenger ↔ Driver)
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET', 'POST'])
def ride_chat_messages(request, ride_id):
    """
    In-App Ride Chat: Lists and creates chat messages between passenger and driver.
    """
    user = request.user
    if not user.is_authenticated:
        return Response({'error': 'Authentication required.'}, status=status.HTTP_401_UNAUTHORIZED)
    ride = _resolve_ride_for_user(ride_id, user)
    if not ride or user.pk not in (ride.customer_id, ride.driver_id):
        return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)

    if request.method == 'GET':
        messages = ride.chat_messages.select_related('sender').order_by('created_at')
        if user.pk == ride.driver_id:
            # Rematched drivers may only access the current assignment's conversation.
            messages = messages.filter(created_at__gte=ride.accepted_at) if ride.accepted_at else messages.none()
        return Response([
            {
                'id': str(m.id),
                'senderId': str(m.sender.id),
                'senderName': m.sender.full_name or 'User',
                'isDriver': m.sender.role == UserRole.DRIVER,
                'message': m.message,
                'timestamp': m.created_at.isoformat(),
            }
            for m in messages
        ], status=status.HTTP_200_OK)

    # Chat cannot be used after assignment ends.
    if ride.status not in (RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS):
        return Response({'error': 'Chat is not active.'}, status=status.HTTP_409_CONFLICT)
    text = request.data.get('message')
    if not isinstance(text, str) or not 1 <= len(text.strip()) <= 2000:
        return Response({'error': 'Enter a message of up to 2000 characters.'}, status=status.HTTP_400_BAD_REQUEST)
    text = text.strip()

    msg = RideChatMessage.objects.create(
        ride=ride,
        sender=user,
        message=text
    )

    # Push Notification to recipient
    recipient = ride.driver if user == ride.customer else ride.customer
    if recipient:
        sender_label = user.full_name or ('Driver' if user.role == UserRole.DRIVER else 'Passenger')
        notify_user(
            recipient,
            title=f"New message from {sender_label}",
            body='Open Tazki to read your new ride message.',
            data={'rideId': str(ride.id), 'type': 'CHAT_MESSAGE'}
        )

    # Broadcast via Telemetry Socket
    push_telemetry_event('/api/rides/chat', {
        "rideId": str(ride.id),
        "assignmentDriverId": str(ride.driver_id) if ride.driver_id else None,
        "message": {
            "id": str(msg.id),
            "senderId": str(user.id),
            "senderName": user.full_name or "User",
            "isDriver": user.role == UserRole.DRIVER,
            "message": msg.message,
            "timestamp": msg.created_at.isoformat(),
        }
    })

    return Response({
        'id': str(msg.id),
        'senderId': str(user.id),
        'senderName': user.full_name or 'User',
        'isDriver': user.role == UserRole.DRIVER,
        'message': msg.message,
        'timestamp': msg.created_at.isoformat(),
    }, status=status.HTTP_201_CREATED)


# ─────────────────────────────────────────────────────────────────────────────
# 25. Razorpay & UPI Payment Gateway + Cash on Delivery (COD)
# ─────────────────────────────────────────────────────────────────────────────
# ─────────────────────────────────────────────────────────────────────────────
# 26. Driver Compliance Documents (KYC) & Admin Approval
# ─────────────────────────────────────────────────────────────────────────────
def _resolve_ride_for_user(ride_id: str, user):
    clean_id = str(ride_id or '').replace('KL-TRIP-', '').replace('#', '').strip()
    if not clean_id:
        return None
    qs = Ride.objects.filter(models.Q(customer=user) | models.Q(driver=user))
    try:
        return qs.filter(id=uuid.UUID(clean_id)).first()
    except (ValueError, TypeError, AttributeError):
        if len(clean_id) >= 4:
            return next(
                (r for r in qs.order_by('-created_at') if str(r.id).replace('-', '').lower().startswith(clean_id.lower())),
                None,
            )
    return None


@api_view(['POST'])
@transaction.atomic
def switch_user_role(request):
    from accounts.views import format_user_payload
    user = User.objects.select_for_update().get(pk=request.user.pk)
    target_role = request.data.get('role')
    if user.role == UserRole.ADMIN or target_role not in (UserRole.USER, UserRole.DRIVER):
        return Response({'success': False, 'message': 'Role not permitted.'}, status=status.HTTP_403_FORBIDDEN)
    if target_role == UserRole.DRIVER and not hasattr(user, 'driver_profile'):
        return Response({'success': False, 'message': 'Complete driver registration first.'}, status=status.HTTP_400_BAD_REQUEST)
    if target_role == UserRole.USER and not user.is_customer:
        return Response({'success': False, 'message': 'Enable customer mode first.'}, status=status.HTTP_400_BAD_REQUEST)
    if target_role != user.role:
        if Ride.objects.filter(
            models.Q(customer=user) | models.Q(driver=user),
            status__in=[RideStatus.REQUESTED, RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
        ).exists():
            return Response({'success': False, 'message': 'Finish or cancel the active ride first.'}, status=status.HTTP_409_CONFLICT)
        user.role = target_role
        user.save(update_fields=['role', 'updated_at'])
        if target_role == UserRole.USER:
            DriverProfile.objects.filter(user=user).update(is_online=False)
    return Response({
        'success': True, 'role': user.role,
        'token': reissue_access_token(request.auth, user),
        'user': format_user_payload(user),
    })


# ─────────────────────────────────────────────────────────────────────────────
# 25. Enhanced Customer & Driver Profile Suite
# ─────────────────────────────────────────────────────────────────────────────

@api_view(['GET'])
def customer_profile_detail(request):
    """
    Returns complete authenticated customer profile with preferences and stats.
    """
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    profile, _ = UserProfile.objects.get_or_create(user=customer)
    wallet, _ = CustomerWallet.objects.get_or_create(user=customer)

    revs = Review.objects.filter(reviewee=customer)
    avg_r = revs.aggregate(models.Avg('rating'))['rating__avg']
    customer_rating = round(float(avg_r), 1) if avg_r else None

    return Response({
        'id': str(customer.id),
        'name': customer.full_name or 'Tazki User',
        'phone': customer.mobile_number,
        'email': customer.email or '',
        'role': customer.role,
        'avatar': profile.profile_photo,
        'rating': customer_rating,
        'totalRides': Ride.objects.filter(customer=customer).count(),
        'greenKm': float(profile.green_km or 0),
        'walletBalance': float(wallet.balance) if not wallet.reconciliation_required else 0.0,
        'preferences': {
            'quietRide': profile.quiet_ride,
            'acPreferred': profile.ac_preferred,
            'cashlessOnly': profile.cashless_only,
        },
        'defaultPaymentMethod': profile.default_payment_method or 'UPI',
        'savedLocationsCount': UserSavedLocation.objects.filter(user=customer).count(),
        'emergencyContactsCount': EmergencyContact.objects.filter(user=customer).count(),
    }, status=status.HTTP_200_OK)


@api_view(['GET', 'POST'])
def customer_payment_methods(request):
    """
    List and create saved payment methods for passenger.
    """
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    wallet, _ = CustomerWallet.objects.get_or_create(user=customer)

    if request.method == 'GET':
        methods = UserSavedPaymentMethod.objects.filter(user=customer).order_by('-is_default', '-created_at')
        return Response({
            'wallet': {
                'balance': float(wallet.balance) if not wallet.reconciliation_required else 0.0,
                'cashbackEarned': float(wallet.cashback_earned),
            },
            'methods': [
                {
                    'id': str(m.id),
                    'type': m.method_type,
                    'title': m.title,
                    'subtitle': m.subtitle,
                    'identifier': m.identifier,
                    'isDefault': m.is_default,
                }
                for m in methods
            ]
        }, status=status.HTTP_200_OK)

    elif request.method == 'POST':
        method_type = str(request.data.get('type', 'UPI')).upper()
        title = request.data.get('title', 'UPI Account')
        subtitle = request.data.get('subtitle', '')
        identifier = request.data.get('identifier', '')
        is_default = bool(request.data.get('isDefault', False))

        if is_default or not UserSavedPaymentMethod.objects.filter(user=customer).exists():
            UserSavedPaymentMethod.objects.filter(user=customer).update(is_default=False)
            is_default = True

        m = UserSavedPaymentMethod.objects.create(
            user=customer,
            method_type=method_type,
            title=title,
            subtitle=subtitle,
            identifier=identifier,
            is_default=is_default,
        )

        return Response({
            'success': True,
            'message': 'Payment method added successfully',
            'method': {
                'id': str(m.id),
                'type': m.method_type,
                'title': m.title,
                'subtitle': m.subtitle,
                'identifier': m.identifier,
                'isDefault': m.is_default,
            }
        }, status=status.HTTP_201_CREATED)


@api_view(['DELETE', 'POST'])
def customer_payment_method_detail(request, method_id):
    """
    Delete payment method or set as default.
    """
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    try:
        uuid.UUID(str(method_id))
    except (ValueError, AttributeError):
        if request.method == 'DELETE':
            return Response({'success': True, 'message': 'Payment method removed'}, status=status.HTTP_200_OK)
        return Response({'error': 'Payment method not found'}, status=status.HTTP_404_NOT_FOUND)

    method = UserSavedPaymentMethod.objects.filter(id=method_id, user=customer).first()
    if not method:
        return Response({'error': 'Payment method not found'}, status=status.HTTP_404_NOT_FOUND)

    if request.method == 'DELETE':
        method.delete()
        # If deleted was default, make the next one default if exists
        remaining = UserSavedPaymentMethod.objects.filter(user=customer).first()
        if remaining:
            remaining.is_default = True
            remaining.save()
        return Response({'success': True, 'message': 'Payment method removed'}, status=status.HTTP_200_OK)

    elif request.method == 'POST':
        # Action: Set as default
        UserSavedPaymentMethod.objects.filter(user=customer).update(is_default=False)
        method.is_default = True
        method.save()
        return Response({'success': True, 'message': 'Default payment method updated'}, status=status.HTTP_200_OK)


@api_view(['GET', 'POST'])
def customer_emergency_contacts(request):
    """
    List and create emergency contacts for passenger.
    """
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    if request.method == 'GET':
        contacts = EmergencyContact.objects.filter(user=customer).order_by('-is_primary', '-created_at')
        return Response([
            {
                'id': str(c.id),
                'name': c.name,
                'phone': c.mobile_number,
                'relation': c.relationship,
                'isPrimary': c.is_primary,
            }
            for c in contacts
        ], status=status.HTTP_200_OK)

    elif request.method == 'POST':
        name = request.data.get('name', '').strip()
        phone = request.data.get('phone') or request.data.get('mobile_number', '').strip()
        relation = request.data.get('relation') or request.data.get('relationship', 'Family')
        is_primary = bool(request.data.get('isPrimary', False))

        if not name or not phone:
            return Response({'error': 'Name and phone are required'}, status=status.HTTP_400_BAD_REQUEST)

        if is_primary:
            EmergencyContact.objects.filter(user=customer).update(is_primary=False)

        c = EmergencyContact.objects.create(
            user=customer,
            name=name,
            mobile_number=phone,
            relationship=relation,
            is_primary=is_primary or not EmergencyContact.objects.filter(user=customer).exists(),
        )

        return Response({
            'success': True,
            'message': 'Emergency contact added',
            'contact': {
                'id': str(c.id),
                'name': c.name,
                'phone': c.mobile_number,
                'relation': c.relationship,
                'isPrimary': c.is_primary,
            }
        }, status=status.HTTP_201_CREATED)


@api_view(['DELETE'])
def customer_emergency_contact_detail(request, contact_id):
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    try:
        uuid.UUID(str(contact_id))
    except (ValueError, AttributeError):
        return Response({'success': True, 'message': 'Emergency contact deleted'}, status=status.HTTP_200_OK)

    deleted_count, _ = EmergencyContact.objects.filter(id=contact_id, user=customer).delete()
    if deleted_count > 0:
        return Response({'success': True, 'message': 'Emergency contact deleted'}, status=status.HTTP_200_OK)
    return Response({'error': 'Contact not found'}, status=status.HTTP_404_NOT_FOUND)


@api_view(['GET'])
def driver_profile_detail(request):
    """
    Returns full driver profile, personal info, active vehicle, bank details, and compliance documents.
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver partner not authenticated'}, status=status.HTTP_401_UNAUTHORIZED)

    profile = getattr(driver_user, 'driver_profile', None)
    if profile:
        profile = _sync_driver_approval_status(profile)
    active_vehicle = profile.vehicles.filter(is_active=True).first() if profile else None

    revs = Review.objects.filter(reviewee=driver_user)
    avg_r = revs.aggregate(models.Avg('rating'))['rating__avg']
    driver_rating = round(float(avg_r), 1) if avg_r else None
    total_trips = Ride.objects.filter(driver=driver_user, status=RideStatus.COMPLETED).count()

    docs = DriverDocument.objects.filter(driver=profile, is_current=True) if profile else []

    return Response({
        'driver': {
            'id': str(driver_user.id),
            'name': driver_user.full_name or 'Driver Partner',
            'phone': driver_user.mobile_number,
            'email': driver_user.email or '',
            'licenseNumber': profile.license_number if profile else '',
            'aadhaarMasked': f"XXXX-XXXX-{profile.aadhaar_last4}" if profile and profile.aadhaar_last4 else '',
            'isAadhaarVerified': False,
            'isDlVerified': any(d.document_type == DocumentType.DRIVING_LICENSE and document_is_verified(d) for d in docs),
            'dateOfBirth': profile.date_of_birth.isoformat() if profile and profile.date_of_birth else '',
            'approvalStatus': effective_approval_status(profile) if profile else 'PENDING',
            'needsManualReview': profile.needs_manual_review if profile else False,
            'reviewFlagReason': profile.review_flag_reason if profile else '',
            'scheduledApprovalAt': profile.scheduled_approval_at.isoformat() if profile and profile.scheduled_approval_at else None,
            'isOnline': profile.is_online if profile else False,
            'autoAcceptRides': profile.auto_accept_rides if profile else False,
            'navigationProvider': profile.navigation_provider if profile else 'Google Maps',
            'bankName': 'State Bank of India (SBI)',
            'bankAccountHolder': profile.bank_account_holder_name if profile else '',
            'bankAccountNumber': profile.bank_account_number if profile else '',
            'bankIfsc': profile.bank_ifsc if profile else '',
            'rating': driver_rating,
            'totalTrips': total_trips,
        },
        'vehicle': {
            'id': str(active_vehicle.id),
            'plate': active_vehicle.registration_number,
            'make': active_vehicle.make,
            'model': active_vehicle.model,
            'year': active_vehicle.manufacture_year,
            'color': active_vehicle.color,
            'category': active_vehicle.category.name if active_vehicle.category else 'Auto',
            'capacity': active_vehicle.capacity,
            'ownershipType': active_vehicle.ownership_type,
            'isRcVerified': any(d.document_type == DocumentType.RC and document_is_verified(d) for d in docs),
            'rcOwnerName': active_vehicle.rc_owner_name,
        } if active_vehicle else None,
        'documents': [
            {
                'id': str(d.id),
                'type': d.document_type,
                'title': d.get_document_type_display(),
                'number': d.document_number,
                'status': ('APPROVED' if document_is_verified(d) else ('REJECTED' if d.review_status == ApprovalStatus.REJECTED else 'PENDING')),
                'updatedAt': d.updated_at.strftime('%d %b %Y'),
            }
            for d in docs
        ]
    }, status=status.HTTP_200_OK)


@api_view(['PATCH'])
@transaction.atomic
def update_driver_profile(request):
    """
    Update driver personal information, settings, and bank payout account.
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver partner not authenticated'}, status=status.HTTP_401_UNAUTHORIZED)

    profile = DriverProfile.objects.select_for_update().filter(user=driver_user).first()
    if not profile:
        return Response({'error': 'Driver profile not found'}, status=status.HTTP_404_NOT_FOUND)

    data = request.data
    name = data.get('name') or data.get('full_name')
    email = data.get('email')
    license_num = data.get('licenseNumber') or data.get('license_number')
    nav_provider = data.get('navigationProvider')
    auto_accept = data.get('autoAcceptRides')
    bank_holder = data.get('bankAccountHolder') or data.get('bank_account_holder_name')
    bank_account = data.get('bankAccountNumber') or data.get('bank_account_number')
    bank_ifsc = data.get('bankIfsc') or data.get('bank_ifsc')

    if email is not None and str(email).strip().lower() != (driver_user.email or '').lower():
        return Response({'error': 'Verify a new email through the identity service before changing it.'}, status=400)
    if license_num and str(license_num).strip() != profile.license_number:
        return Response({'error': 'Resubmit your driver application to change your driving licence.'}, status=409)
    if name and str(name).strip() != driver_user.full_name:
        return Response({'error': 'Resubmit your driver application to change your legal name.'}, status=409)
    if nav_provider:
        profile.navigation_provider = nav_provider.strip()
    if auto_accept is not None:
        profile.auto_accept_rides = bool(auto_accept)
    if bank_holder is not None:
        profile.bank_account_holder_name = bank_holder.strip()
    if bank_account is not None:
        profile.bank_account_number = bank_account.strip()
    if bank_ifsc is not None:
        profile.bank_ifsc = bank_ifsc.strip().upper()
    profile.save()

    return Response({
        'success': True,
        'message': 'Driver profile updated successfully',
        'driver': {
            'name': driver_user.full_name,
            'email': driver_user.email,
            'phone': driver_user.mobile_number,
            'licenseNumber': profile.license_number,
            'navigationProvider': profile.navigation_provider,
            'autoAcceptRides': profile.auto_accept_rides,
            'bankAccountHolder': profile.bank_account_holder_name,
            'bankAccountNumber': profile.bank_account_number,
            'bankIfsc': profile.bank_ifsc,
        }
    }, status=status.HTTP_200_OK)


@api_view(['PATCH'])
@transaction.atomic
def update_driver_vehicle(request):
    """
    Update active vehicle details for driver.
    """
    driver_user = get_request_driver(request)
    if not driver_user or not hasattr(driver_user, 'driver_profile'):
        return Response({'error': 'Driver partner not authenticated'}, status=status.HTTP_401_UNAUTHORIZED)

    profile = DriverProfile.objects.select_for_update().get(user=driver_user)
    vehicle = profile.vehicles.filter(is_active=True).first()
    if not vehicle:
        return Response({'error': 'No active vehicle found'}, status=status.HTTP_404_NOT_FOUND)

    data = request.data
    fields = {
        'make': vehicle.make, 'model': vehicle.model, 'color': vehicle.color,
        'plate': vehicle.registration_number, 'registration_number': vehicle.registration_number,
        'year': vehicle.manufacture_year, 'manufacture_year': vehicle.manufacture_year, 'capacity': vehicle.capacity,
    }
    if any(key in data and str(data[key]).strip() != str(old).strip() for key, old in fields.items()):
        return Response({'error': 'Resubmit the driver application for vehicle changes; documents must be re-verified.'}, status=409)

    return Response({
        'success': True,
        'message': 'Vehicle details updated successfully',
        'vehicle': {
            'id': str(vehicle.id),
            'plate': vehicle.registration_number,
            'make': vehicle.make,
            'model': vehicle.model,
            'year': vehicle.manufacture_year,
            'color': vehicle.color,
            'category': vehicle.category.name if vehicle.category else '',
            'seatingCapacity': vehicle.capacity,
        }
    }, status=status.HTTP_200_OK)


@api_view(['GET'])
def promo_notifications_list(request):
    """
    Returns active discounts/coupons and Tazki service event alerts
    for the in-app Notification Center.
    """
    coupons = Coupon.objects.filter(is_active=True).order_by('-created_at')[:5]
    items = []
    for c in coupons:
        if c.flat_discount_amount > 0:
            title = f"Flat ₹{int(c.flat_discount_amount)} OFF Ride Discount"
        elif c.discount_percent > 0:
            title = f"Get {int(c.discount_percent)}% OFF (Up to ₹{int(c.max_discount_amount)})"
        else:
            title = f"Special Offer: {c.code}"
        items.append({
            'id': f"coupon-{c.id}",
            'type': 'DISCOUNT',
            'title': title,
            'body': f"Use code {c.code} on your next Tazki ride.",
            'badge': 'Active Offer',
            'code': c.code,
        })

    items.append({
        'id': 'event-monsoon-kerala',
        'type': 'EVENT',
        'title': 'Monsoon Ready Across Kerala',
        'body': 'Verified AC cabs & rain-protected autos available 24x7 with live GPS tracking.',
        'badge': 'Service Update',
    })
    items.append({
        'id': 'event-pink-ride',
        'type': 'EVENT',
        'title': 'Pink Ride — Women-Only Safety Fleet',
        'body': 'Verified women drivers with permanent Ride PIN & in-app SOS tools.',
        'badge': 'Safety Feature',
    })
    return Response({'notifications': items}, status=status.HTTP_200_OK)


@api_view(['POST'])
def broadcast_promo_notification(request):
    """
    Broadcasts a promotional discount or event push notification to all registered users.
    Body: { "title": "...", "body": "...", "type": "DISCOUNT" | "EVENT" }
    """
    if not get_request_admin(request):
        return Response({'error': 'Admin privileges required.'}, status=status.HTTP_403_FORBIDDEN)
    title = str(request.data.get('title') or '').strip()
    body = str(request.data.get('body') or '').strip()
    notif_type = str(request.data.get('type') or 'PROMO').upper()
    if not title or not body:
        return Response({'error': 'title and body are required'}, status=status.HTTP_400_BAD_REQUEST)

    profiles = UserProfile.objects.exclude(push_token__isnull=True).exclude(push_token='')
    sent_count = 0
    for profile in profiles:
        if send_push_notification(
            profile.push_token,
            title=title,
            body=body,
            data={'type': notif_type},
            channel_id="promo-offers",
            sound="default",
        ):
            sent_count += 1

    return Response({'success': True, 'sentCount': sent_count}, status=status.HTTP_200_OK)


@api_view(['POST'])
def register_customer_account(request):
    """
    Enable customer/passenger mode on an existing driver-only account
    after collecting/confirming required customer details.
    """
    from accounts.views import format_user_payload

    req_user = getattr(request, 'user', None)
    user = req_user if (req_user and getattr(req_user, 'is_authenticated', False)) else None
    if not user:
        return Response(
            {'success': False, 'message': 'Authentication required.'},
            status=status.HTTP_401_UNAUTHORIZED,
        )

    full_name = str(request.data.get('full_name') or '').strip()
    email = str(request.data.get('email') or '').strip().lower()
    gender = str(request.data.get('gender') or '').strip().upper()
    payment_method = str(request.data.get('default_payment_method') or 'UPI').strip().upper()

    if user.role == UserRole.ADMIN or not user.is_driver:
        return Response({'success': False, 'message': 'Customer mode is unavailable.'}, status=status.HTTP_403_FORBIDDEN)
    if email and email != (user.email or '').lower():
        return Response({'success': False, 'message': 'Email changes require verification.'}, status=status.HTTP_400_BAD_REQUEST)
    if full_name and hasattr(user, 'driver_profile') and full_name != user.full_name:
        return Response({'success': False, 'message': 'Driver name changes require a fresh compliance application.'}, status=status.HTTP_400_BAD_REQUEST)
    if full_name:
        user.full_name = full_name[:150]
        user.save(update_fields=['full_name', 'updated_at'])

    profile, _ = UserProfile.objects.get_or_create(user=user)
    profile.is_customer_enabled = True
    if gender in ('MALE', 'FEMALE', 'OTHER'):
        profile.gender = gender
    if payment_method:
        profile.default_payment_method = payment_method
    profile.ensure_ride_pin()
    profile.save()

    return Response({
        'success': True,
        'message': 'Customer mode enabled! You can now switch between Driver and Customer views.',
        'user': format_user_payload(user),
    }, status=status.HTTP_200_OK)
