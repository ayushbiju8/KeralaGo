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
from rest_framework.decorators import api_view
from rest_framework.response import Response
from rest_framework import status

from accounts.models import User, UserProfile, UserRole, UserSavedLocation, EmergencyContact
from drivers.models import DriverProfile, DriverCurrentLocation, ApprovalStatus, DriverDocument, DocumentType
from drivers.services.validators import (
    validate_aadhaar_verhoeff,
    mask_aadhaar,
    hash_aadhaar,
    normalize_and_validate_rc,
    normalize_and_validate_dl,
    names_match,
)
from drivers.services.kyc_provider import (
    KycProviderError,
    get_kyc_provider_name,
    initiate_aadhaar_otp,
    verify_aadhaar_otp,
    verify_vehicle_rc,
    verify_driving_license,
)
from vehicles.models import VehicleCategory, Vehicle, VehicleOwnershipType
from rides.models import (
    Ride, RideStop, RideStatus, StopType, RideFare, RideSettlement,
    RideCancellation, CancelledBy, Coupon, FareConfig, RideChatMessage, ShareTaxiPool
)
from payments.models import (
    CustomerWallet, CustomerWalletTransaction, WalletTransactionType,
    UserSavedPaymentMethod, SavedMethodType, Payment, PaymentMethod, PaymentStatus,
    DriverLedgerEntry, LedgerEntryType
)
from support.models import SupportTicket, TicketCategory, SOSAlert, SOSStatus, Review, BroadcastNotification
from accounts.authentication import generate_jwt_token
from .notifications import notify_user, send_push_notification
from payments.services.razorpay_service import create_payment_order, verify_payment_signature, verify_webhook_signature


def _purge_expired_unaccepted_rides(minutes=10):
    """
    Deletes unaccepted REQUESTED ride requests older than `minutes` from the database
    while preserving all accepted, active, completed, or driver-assigned rides.
    """
    cutoff = timezone.now() - timedelta(minutes=minutes)
    expired_ids = list(
        Ride.objects.filter(
            status=RideStatus.REQUESTED,
            driver__isnull=True,
            created_at__lt=cutoff,
        ).values_list('id', flat=True)
    )
    if not expired_ids:
        return 0
    try:
        with transaction.atomic():
            Payment.objects.filter(ride_id__in=expired_ids).delete()
            RideCancellation.objects.filter(ride_id__in=expired_ids).delete()
            RideFare.objects.filter(ride_id__in=expired_ids).delete()
            RideSettlement.objects.filter(ride_id__in=expired_ids).delete()
            Review.objects.filter(ride_id__in=expired_ids).delete()
            SupportTicket.objects.filter(ride_id__in=expired_ids).delete()
            SOSAlert.objects.filter(ride_id__in=expired_ids).delete()
            Ride.objects.filter(id__in=expired_ids).delete()
    except Exception:
        pass
    return len(expired_ids)


def get_request_customer(request):
    """Resolves authenticated customer from JWT token. Returns None if unauthenticated."""
    if getattr(request, 'user', None) and request.user.is_authenticated:
        return request.user
    return None


def get_request_driver(request):
    """Resolves authenticated driver from JWT token. Returns None if unauthenticated or not a driver."""
    if getattr(request, 'user', None) and request.user.is_authenticated:
        if request.user.role == UserRole.DRIVER or hasattr(request.user, 'driver_profile'):
            return request.user
    return None


def get_request_admin(request):
    """Resolves authenticated admin user from JWT token."""
    user = getattr(request, 'user', None)
    if user and user.is_authenticated and (user.role == UserRole.ADMIN or user.is_staff or user.is_superuser):
        return user
    return None


def _sync_driver_approval_status(profile):
    """
    Admin-only approval policy: drivers remain in their current status
    until explicitly approved or rejected by an admin.
    """
    return profile


def _user_avatar_url(user):
    """Return the user's Cloudinary/uploaded profile photo URL if set."""
    if not user:
        return None
    profile = getattr(user, 'profile', None)
    url = getattr(profile, 'profile_photo', None) if profile else None
    cleaned = str(url or '').strip()
    return cleaned or None


def push_telemetry_event(path, payload):
    """Best-effort synchronous push to the Node.js Telemetry Engine (:5001)."""
    base_url = getattr(settings, 'TELEMETRY_ENGINE_URL', 'http://localhost:5001').rstrip('/')
    url = f"{base_url}{path}"
    try:
        data = json.dumps(payload).encode('utf-8')
        headers = {'Content-Type': 'application/json'}
        internal_secret = getattr(settings, 'TELEMETRY_INTERNAL_SECRET', '')
        if internal_secret:
            headers['X-Internal-Secret'] = internal_secret
        req = urllib.request.Request(
            url,
            data=data,
            headers=headers,
            method='POST',
        )
        with urllib.request.urlopen(req, timeout=0.8):
            pass
    except Exception:
        pass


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
def health_check(request):
    """
    Health check endpoint to verify backend connectivity from Expo app.
    """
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
@api_view(['POST'])
def auth_login(request):
    """
    Email-based login endpoint.
    Body: { "email": "user@example.com", "role": "USER" | "DRIVER" }
    """
    email = str(request.data.get('email', '')).strip().lower()
    if not email:
        return Response({
            'success': False,
            'message': 'Mobile number login is disabled. Please sign in with email or Google.',
        }, status=status.HTTP_400_BAD_REQUEST)

    req_role = request.data.get('role', UserRole.USER)
    role = UserRole.DRIVER if req_role == 'DRIVER' else UserRole.USER

    user = User.objects.filter(email=email).first()
    if not user:
        name = email.split('@')[0].capitalize()
        user = User.objects.create(
            email=email,
            full_name=name,
            role=role,
            is_active=True
        )

    revs = Review.objects.filter(reviewee=user)
    avg_r = revs.aggregate(models.Avg('rating'))['rating__avg']
    user_rating = round(float(avg_r), 1) if avg_r else None
    user_rides_count = Ride.objects.filter(models.Q(customer=user) | models.Q(driver=user)).count()

    profile_data = {
        'id': str(user.id),
        'name': user.full_name,
        'phone': user.mobile_number,
        'email': user.email or '',
        'role': user.role,
        'avatar': 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=150&q=80',
        'isOnline': False if user.role == UserRole.DRIVER else None,
        'rating': user_rating,
        'totalRides': user_rides_count,
    }

    return Response({
        'success': True,
        'token': generate_jwt_token(user),
        'token_type': 'Bearer',
        'user': profile_data
    }, status=status.HTTP_200_OK)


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
        'balance': float(wallet.balance),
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
    avatar = request.data.get('avatar') or request.data.get('profile_photo') or request.data.get('profilePhoto')
    quiet_ride = request.data.get('quietRide')
    ac_preferred = request.data.get('acPreferred')
    cashless_only = request.data.get('cashlessOnly')

    if name:
        customer.full_name = name.strip()
    if email:
        customer.email = email.strip()
    customer.save()

    profile, _ = UserProfile.objects.get_or_create(user=customer)
    if gender:
        profile.gender = gender.strip().upper()
    if 'avatar' in request.data or 'profile_photo' in request.data or 'profilePhoto' in request.data:
        cleaned_avatar = str(avatar or '').strip()
        profile.profile_photo = cleaned_avatar or None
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
        'avatar': profile.profile_photo,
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
    """
    Adds money to passenger wallet.
    Body: { "amount": 250 }
    """
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Customer not found'}, status=status.HTTP_404_NOT_FOUND)

    amount = Decimal(str(request.data.get('amount', 250)))
    if amount <= 0:
        return Response({'error': 'Amount must be greater than zero'}, status=status.HTTP_400_BAD_REQUEST)

    wallet, _ = CustomerWallet.objects.get_or_create(user=customer)
    wallet.balance += amount
    wallet.save()

    CustomerWalletTransaction.objects.create(
        wallet=wallet,
        amount=amount,
        is_credit=True,
        transaction_type=WalletTransactionType.TOP_UP,
        title=f"Wallet Top-up via UPI",
        gateway_reference=f"UPI_{uuid.uuid4().hex[:8].upper()}"
    )

    return Response({
        'success': True,
        'new_balance': float(wallet.balance),
        'message': f"₹{amount} successfully added to your Tazki Wallet!"
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 7. Fare Estimation Engine
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def estimate_fare(request):
    """
    Given pickup and dropoff coordinates, calculate estimated fares for all active vehicle categories.
    Body: { "pickup_lat": 10.054, "pickup_lng": 76.618, "dest_lat": 10.027, "dest_lng": 76.308 }
    """
    p_lat = request.data.get('pickup_lat', 10.054)
    p_lng = request.data.get('pickup_lng', 76.618)
    d_lat = request.data.get('dest_lat', 10.027)
    d_lng = request.data.get('dest_lng', 76.308)

    distance_km = haversine_distance_km(p_lat, p_lng, d_lat, d_lng)
    # Estimate 3 mins per km in Kerala traffic
    duration_mins = max(5, int(distance_km * 2.8))

    categories = VehicleCategory.objects.filter(is_active=True).order_by('display_order')
    estimates = []

    # Default Uber/Rapido India (Kerala) tariff table when FareConfig rows aren't present
    default_tariffs = {
        'BIKE': (20.0, 1.5, 9.0, 0.75, 25.0, 3.0),
        'AUTO': (30.0, 1.5, 15.0, 1.0, 35.0, 5.0),
        'STANDARD': (50.0, 2.0, 18.0, 1.5, 65.0, 8.0),
        'RIDE': (50.0, 2.0, 18.0, 1.5, 65.0, 8.0),
        'SHARE': (35.0, 2.0, 12.0, 1.0, 45.0, 5.0),
        'PINK': (50.0, 2.0, 18.0, 1.5, 65.0, 8.0),
        'PACKAGE': (25.0, 2.0, 10.0, 0.5, 30.0, 5.0),
    }

    local_now = timezone.localtime(timezone.now())
    mins_of_day = local_now.hour * 60 + local_now.minute
    if mins_of_day >= 22 * 60 + 30 or mins_of_day < 5 * 60 + 30:
        surge = 1.20
    elif (8 * 60 <= mins_of_day <= 10 * 60 + 30) or (17 * 60 + 30 <= mins_of_day <= 20 * 60 + 30):
        surge = 1.15
    else:
        surge = 1.0

    for cat in categories:
        fare_cfg = cat.fare_configs.filter(effective_from__lte=timezone.now()).order_by('-effective_from').first()
        d_base, d_base_km, d_per_km, d_per_min, d_min_fare, d_fee = default_tariffs.get(
            (cat.code or '').upper(), (50.0, 2.0, 18.0, 1.5, 65.0, 8.0)
        )
        base = float(fare_cfg.base_fare if fare_cfg else d_base)
        per_km = float(fare_cfg.per_km_rate if fare_cfg else d_per_km)
        per_min = float(fare_cfg.per_minute_rate if fare_cfg else d_per_min)

        extra_km = max(0.0, distance_km - d_base_km)
        raw_fare = (base + (extra_km * per_km) + (duration_mins * per_min)) * surge + d_fee
        min_price = max(d_min_fare, round(raw_fare / 5.0) * 5)
        max_price = min_price

        estimates.append({
            'categoryId': cat.code,
            'categoryName': cat.name,
            'description': cat.description,
            'capacity': cat.capacity,
            'iconName': cat.icon_name,
            'iconLibrary': cat.icon_library,
            'womensOnly': cat.is_womens_only,
            'etaMinutes': max(2, random.randint(2, 5)),
            'priceMin': int(min_price),
            'priceMax': int(max_price),
            'estimatedFare': int((min_price + max_price) / 2),
        })

    return Response({
        'distanceKm': distance_km,
        'durationMinutes': duration_mins,
        'estimates': estimates,
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 8. Apply Coupon Code
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def apply_coupon(request):
    """
    Verifies promo coupon code (e.g. KERALAGO50) and returns discount amount.
    Body: { "code": "KERALAGO50", "fare": 120 }
    """
    code = request.data.get('code', '').strip().upper()
    gross_fare = Decimal(str(request.data.get('fare', 100)))

    coupon = Coupon.objects.filter(
        code=code,
        is_active=True,
        valid_from__lte=timezone.now()
    ).first()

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


def _normalize_service_key(raw_val):
    """Map category codes/names/service_types to canonical service keys."""
    s = str(raw_val or '').strip().upper()
    if not s:
        return ''
    if s in ('BIKE', 'MOTO', 'KERALAGO BIKE'):
        return 'BIKE'
    if s in ('AUTO', 'KERALA AUTO'):
        return 'AUTO'
    if s in ('PINK', 'PINK RIDE', 'PINK CAB', 'PINK RIDE (WOMEN)'):
        return 'PINK'
    if s in ('SHARE', 'SHARE_TAXI', 'SHARE TAXI', 'SHARED TAXI'):
        return 'SHARE'
    if s in ('PACKAGE', 'PARCEL', 'PACKAGE DELIVERY'):
        return 'PACKAGE'
    if s in ('RENTAL', 'RENTALS'):
        return 'RENTALS'
    if s in ('RIDE', 'STANDARD', 'CAR', 'CAB', 'SEDAN', 'HATCHBACK', 'SUV', 'KERALAGO RIDE'):
        return 'RIDE'
    return s


def _driver_active_vehicle_and_key(driver_profile):
    """Return (active_vehicle, normalized_service_key) for a driver profile."""
    if not driver_profile:
        return None, ''
    active_veh = (
        driver_profile.vehicles.filter(is_active=True)
        .select_related('category')
        .first()
    )
    if not active_veh or not active_veh.category:
        return active_veh, ''
    key = _normalize_service_key(active_veh.category.code or active_veh.category.service_type)
    return active_veh, key


def _driver_matches_ride_category(driver_profile, ride_category):
    """Ensure driver's currently active vehicle category matches the requested ride category."""
    if not ride_category:
        return True
    _, driver_key = _driver_active_vehicle_and_key(driver_profile)
    if not driver_key:
        return False
    ride_key = _normalize_service_key(ride_category.code or ride_category.service_type)
    # Standard Cab/Ride drivers can also serve Share Taxi corridor pools
    if ride_key == 'SHARE' and driver_key in ('SHARE', 'RIDE'):
        return True
    return driver_key == ride_key


# Hard outer border perimeter (km) and concentric rings for geospatial dispatch & acceptance
DISPATCH_PERIMETER_KM = 10.0
DISPATCH_RING_RADII_KM = (3.0, 6.0, DISPATCH_PERIMETER_KM)
SHARE_PICKUP_CORRIDOR_KM = 3.0
SHARE_DEST_CORRIDOR_KM = 4.0
SHARE_MAX_SEATS_PER_CAB = 3


def find_nearby_online_drivers(
    pickup_lat,
    pickup_lng,
    is_pink=False,
    vehicle_category_code=None,
    max_radius_km=DISPATCH_PERIMETER_KM,
):
    """
    Real-Time Geospatial Driver Matching with Concentric Ring Perimeter:
    1. Only matches drivers with is_online=True and no active ride.
    2. Enforces female driver requirement for Pink Rides.
    3. Enforces active vehicle service match (Share Taxi allows SHARE or RIDE cabs).
    4. Filters strictly inside max_radius_km (default DISPATCH_PERIMETER_KM = 10 km)
       and ranks candidates by concentric ring priority + Haversine distance.
    """
    busy_driver_ids = set(
        Ride.objects.filter(
            status__in=[RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
            driver__isnull=False,
        ).values_list('driver_id', flat=True)
    )

    drivers_qs = (
        DriverProfile.objects.filter(is_online=True)
        .exclude(user_id__in=busy_driver_ids)
        .select_related('user', 'current_location')
        .prefetch_related('vehicles', 'vehicles__category')
    )

    if is_pink:
        drivers_qs = drivers_qs.filter(user__profile__gender='FEMALE')

    target_service_key = _normalize_service_key(vehicle_category_code) if vehicle_category_code else ''

    candidates = []
    for dp in drivers_qs:
        if target_service_key:
            _, drv_key = _driver_active_vehicle_and_key(dp)
            if target_service_key == 'SHARE':
                if drv_key not in ('SHARE', 'RIDE'):
                    continue
            elif drv_key != target_service_key:
                continue
        loc = getattr(dp, 'current_location', None)
        if not loc or loc.latitude is None or loc.longitude is None:
            continue
        dist = haversine_distance_km(pickup_lat, pickup_lng, float(loc.latitude), float(loc.longitude))
        if dist <= max_radius_km:
            candidates.append((dp, dist))

    candidates.sort(key=lambda x: x[1])
    return candidates


def find_closest_driver(pickup_lat, pickup_lng, is_pink=False, vehicle_category_code=None, max_radius_km=15.0):
    candidates = find_nearby_online_drivers(
        pickup_lat,
        pickup_lng,
        is_pink=is_pink,
        vehicle_category_code=vehicle_category_code,
        max_radius_km=max_radius_km,
    )
    if candidates:
        return candidates[0]
    return None, None


# ─────────────────────────────────────────────────────────────────────────────
# 9. Book Ride Request
# ─────────────────────────────────────────────────────────────────────────────
def _resolve_vehicle_category(raw_cat):
    """Resolve a VehicleCategory by code/name without accidentally matching Pink Ride for standard rides."""
    cat_code = str(raw_cat if raw_cat is not None else 'auto').strip().lower() or 'auto'
    is_pink_request = cat_code in ('pink', 'pink_cab', 'pink_ride', 'she', 'women')

    qs = VehicleCategory.objects.all()
    if not is_pink_request:
        qs = qs.filter(is_womens_only=False)

    # 1. Exact code match (e.g. 'ride', 'auto', 'bike', 'pink')
    category = qs.filter(code__iexact=cat_code).order_by('display_order', 'id').first()
    if category:
        return category

    # 2. Common frontend/service aliases (e.g. 'ride', 'cab', 'car' -> STANDARD)
    alias_service_types = {
        'ride': 'STANDARD',
        'cab': 'STANDARD',
        'car': 'STANDARD',
        'sedan': 'STANDARD',
        'standard': 'STANDARD',
        'auto': 'AUTO',
        'bike': 'BIKE',
        'pink': 'PINK',
        'package': 'PACKAGE',
        'share': 'SHARE_TAXI',
        'rentals': 'RENTAL',
        'schedule': 'SCHEDULED',
    }
    mapped_service = alias_service_types.get(cat_code)
    if mapped_service:
        category = qs.filter(service_type__iexact=mapped_service).order_by('display_order', 'id').first()
        if category:
            return category

    # 3. Partial name/code match (still excluding women-only unless requested)
    category = qs.filter(
        models.Q(code__icontains=cat_code) | models.Q(name__icontains=cat_code)
    ).order_by('display_order', 'id').first()
    if category:
        return category

    # 4. Safe fallback (prefer non-women-only unless pink was requested)
    return qs.order_by('display_order', 'id').first() or VehicleCategory.objects.order_by('display_order', 'id').first()


@api_view(['POST'])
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
    if not customer:
        return Response({'error': 'Customer account required'}, status=status.HTTP_400_BAD_REQUEST)

    _purge_expired_unaccepted_rides(10)

    raw_cat = request.data.get('category', 'auto')
    cat_code = str(raw_cat if raw_cat is not None else 'auto').strip().lower() or 'auto'
    category = _resolve_vehicle_category(cat_code)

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

    raw_fare = request.data['fare'] if 'fare' in request.data else 85
    raw_dist = (
        request.data['distance_km']
        if 'distance_km' in request.data
        else (request.data['distanceKm'] if 'distanceKm' in request.data else '3.50')
    )
    raw_mins = (
        request.data['duration_minutes']
        if 'duration_minutes' in request.data
        else (
            request.data['durationMins']
            if 'durationMins' in request.data
            else (request.data['durationMinutes'] if 'durationMinutes' in request.data else 8)
        )
    )

    try:
        if raw_fare is None or raw_dist is None or raw_mins is None:
            raise ValueError('Null numeric ride field')
        est_fare = Decimal(str(raw_fare))
        dist_km = Decimal(str(raw_dist))
        duration_mins = int(raw_mins)
        if not est_fare.is_finite() or est_fare <= 0 or not dist_km.is_finite() or dist_km < 0 or duration_mins < 0:
            return Response({'error': 'Invalid numeric ride parameters'}, status=status.HTTP_400_BAD_REQUEST)
    except (ValueError, TypeError, InvalidOperation):
        return Response({'error': 'Invalid fare, distance, or duration value'}, status=status.HTTP_400_BAD_REQUEST)

    try:
        p_lat_raw = pickup.get('lat', 10.0538)
        p_lng_raw = pickup.get('lng', 76.6192)
        d_lat_raw = dest.get('lat', 10.027)
        d_lng_raw = dest.get('lng', 76.308)
        p_lat = float(p_lat_raw if p_lat_raw is not None else 10.0538)
        p_lng = float(p_lng_raw if p_lng_raw is not None else 76.6192)
        d_lat = float(d_lat_raw if d_lat_raw is not None else 10.027)
        d_lng = float(d_lng_raw if d_lng_raw is not None else 76.308)
        if not (
            math.isfinite(p_lat) and -90 <= p_lat <= 90 and
            math.isfinite(p_lng) and -180 <= p_lng <= 180 and
            math.isfinite(d_lat) and -90 <= d_lat <= 90 and
            math.isfinite(d_lng) and -180 <= d_lng <= 180
        ):
            return Response({'error': 'Coordinates out of valid GPS bounds'}, status=status.HTTP_400_BAD_REQUEST)
        p_stop_lat = Decimal(str(round(p_lat, 6)))
        p_stop_lng = Decimal(str(round(p_lng, 6)))
        d_stop_lat = Decimal(str(round(d_lat, 6)))
        d_stop_lng = Decimal(str(round(d_lng, 6)))
    except (ValueError, TypeError, InvalidOperation):
        return Response({'error': 'Invalid pickup or destination coordinates'}, status=status.HTTP_400_BAD_REQUEST)

    est_fare = est_fare.quantize(Decimal('0.01'))
    dist_km = dist_km.quantize(Decimal('0.01'))

    p_title = str(pickup.get('title') or 'Pickup Location')[:150]
    p_addr = str(pickup.get('address') or 'Infopark Phase 1, Kakkanad')[:500]
    d_title = str(dest.get('title') or 'Destination')[:150]
    d_addr = str(dest.get('address') or 'Lulu Mall, Edappally')[:500]

    coupon_code = request.data.get('couponCode') or request.data.get('appliedCoupon')
    applied_coupon = None
    if coupon_code:
        applied_coupon = Coupon.objects.filter(code__iexact=str(coupon_code).strip(), is_active=True).first()

    # Check if customer already has an in-flight ride (enforces unique_active_ride_per_customer)
    in_flight = Ride.objects.filter(
        customer=customer,
        status__in=[RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
    ).first()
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
    payment_method = PaymentMethod.UPI if raw_payment_method == 'UPI' else PaymentMethod.CASH

    # Use the customer's permanent unique 4-digit Ride PIN (auto-created once per user)
    otp_pin = customer_profile.ensure_ride_pin()

    # Share Taxi Co-Rider Corridor Matching (when cat_code == 'SHARE')
    is_shared_ride = _normalize_service_key(cat_code) == 'SHARE'
    try:
        seats_requested = max(1, min(2, int(request.data.get('seats') or 1))) if is_shared_ride else 1
    except (TypeError, ValueError):
        seats_requested = 1
    pooled_ride_id = None
    if is_shared_ride:
        recent_cutoff = timezone.now() - timedelta(minutes=10)
        open_shared_rides = (
            Ride.objects.filter(
                vehicle_category__code__iexact='SHARE',
                status__in=[RideStatus.REQUESTED, RideStatus.ACCEPTED],
                created_at__gte=recent_cutoff,
            )
            .exclude(customer=customer)
            .prefetch_related('stops')
            .order_by('-created_at')[:15]
        )
        for cand in open_shared_rides:
            c_stops = list(cand.stops.all())
            c_p = next((s for s in c_stops if s.stop_type == StopType.PICKUP), None)
            c_d = next((s for s in c_stops if s.stop_type == StopType.DESTINATION), None)
            if not c_p or not c_d or c_p.latitude is None or c_d.latitude is None:
                continue
            p_gap = haversine_distance_km(p_lat, p_lng, float(c_p.latitude), float(c_p.longitude))
            d_gap = haversine_distance_km(d_lat, d_lng, float(c_d.latitude), float(c_d.longitude))
            if p_gap <= SHARE_PICKUP_CORRIDOR_KM and d_gap <= SHARE_DEST_CORRIDOR_KM:
                pooled_ride_id = str(cand.id)
                break

    # Geospatial Driver Proximity Matching (within DISPATCH_PERIMETER_KM border)
    matched_candidates = find_nearby_online_drivers(
        p_lat,
        p_lng,
        is_pink=is_pink,
        vehicle_category_code=cat_code,
        max_radius_km=DISPATCH_PERIMETER_KM,
    )
    top_candidates = matched_candidates[:25]
    matched_driver_ids = [str(dp.user.id) for dp, _ in top_candidates]
    closest_dist = matched_candidates[0][1] if matched_candidates else 1.5
    driver_eta_mins = max(2, int(closest_dist * 2.5))

    # Cancel any stale unaccepted REQUESTED ride for this customer before creating a new one
    Ride.objects.filter(customer=customer, status=RideStatus.REQUESTED).update(status=RideStatus.CANCELLED)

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

    comm = (est_fare * Decimal('0.15')).quantize(Decimal('0.01'))
    driver_net = est_fare - comm
    display_id = f"KL-TRIP-{str(ride.id)[:6].upper()}"

    for dp, dist in top_candidates:
        notify_user(
            dp.user,
            title="New Ride Request Nearby!",
            body=f"{p_title} → {d_title} ({dist:.1f} km away • ₹{int(est_fare)})",
            data={
                'rideId': str(ride.id),
                'displayId': display_id,
                'type': 'NEW_RIDE_OFFER',
                'distanceToCustomerKm': round(float(dist), 2),
                'grossFare': float(est_fare),
                'driverNetEarnings': float(driver_net),
            },
            channel_id="ride-offers",
            sound="default",
        )

    # Broadcast live dispatch event to Telemetry WebSocket Server (Node.js)
    push_telemetry_event('/api/rides/dispatch', {
        "rideId": str(ride.id),
        "displayId": display_id,
        "driverIds": matched_driver_ids,
        "driverId": matched_driver_ids[0] if matched_driver_ids else "",
        "pickup": {
            "title": p_title,
            "address": p_addr,
            "lat": p_lat,
            "lng": p_lng,
        },
        "destination": {
            "title": d_title,
            "address": d_addr,
            "lat": d_lat,
            "lng": d_lng,
        },
        "fare": float(est_fare),
        "driverNetEarnings": float(driver_net),
        "category": cat_code,
        "distanceKm": float(dist_km),
        "durationMins": duration_mins,
        "status": ride.status,
        "etaMinutes": driver_eta_mins,
        "paymentMethod": payment_method,
        "customerName": (ride.customer.full_name or 'Passenger') if ride.customer else 'Passenger',
        "customerAvatar": _user_avatar_url(ride.customer),
        "createdAt": ride.created_at.isoformat(),
    })

    return Response({
        'success': True,
        'rideId': display_id,
        'dbId': str(ride.id),
        'status': ride.status,
        'otpPin': otp_pin,
        'availableDriversCount': len(matched_driver_ids),
        'driver': None,
        'fare': float(est_fare),
        'etaMinutes': driver_eta_mins,
        'paymentMethod': payment_method,
        'isShared': is_shared_ride,
        'seatsBooked': seats_requested,
        'poolMatched': bool(pooled_ride_id),
        'pooledWithRideId': pooled_ride_id,
        'dispatchPerimeterKm': DISPATCH_PERIMETER_KM,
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
    active_vehicle = profile.vehicles.filter(is_active=True).select_related('category').first() if profile else None
    all_vehicles = (
        profile.vehicles.select_related('category').order_by('-is_active', '-created_at')
        if profile else []
    )
    service_categories = VehicleCategory.objects.filter(is_active=True).exclude(
        code__in=['rentals', 'schedule']
    ).order_by('display_order', 'name')
    loc = getattr(profile, 'current_location', None)

    # Real driver rating
    revs = Review.objects.filter(reviewee=driver_user)
    avg_r = revs.aggregate(models.Avg('rating'))['rating__avg']
    driver_rating = round(float(avg_r), 1) if avg_r else None

    # Real today stats
    today_completed = Ride.objects.filter(
        driver=driver_user,
        status=RideStatus.COMPLETED,
        completed_at__date=timezone.now().date()
    ).count()

    total_driver_trips = Ride.objects.filter(driver=driver_user, status=RideStatus.COMPLETED).count()

    # Calculate real today earnings
    settled = RideSettlement.objects.filter(ride__driver=driver_user, created_at__date=timezone.now().date())
    today_net = sum(s.driver_net_earnings for s in settled) if settled else Decimal('0.00')
    today_net_float = float(today_net)

    online_seconds_today = _get_driver_online_seconds_today(profile) if profile else 0
    online_hours_display = _format_online_duration(online_seconds_today)
    target_earnings_val = 2000
    progress_pct = min(100, int((today_net_float / target_earnings_val) * 100)) if target_earnings_val > 0 else 0
    remaining_val = max(0.0, float(target_earnings_val) - today_net_float)

    vehicle_data = None
    if active_vehicle:
        vehicle_data = {
            'plate': active_vehicle.registration_number,
            'model': f"{active_vehicle.make} {active_vehicle.model}",
            'color': active_vehicle.color,
            'category': active_vehicle.category.name if active_vehicle.category else 'Vehicle',
            'categoryCode': active_vehicle.category.code if active_vehicle.category else 'AUTO',
        }

    account_status = 'ACTIVE'
    if not driver_user.is_active:
        account_status = 'DEACTIVATED'
    elif profile and profile.approval_status == ApprovalStatus.REJECTED:
        account_status = 'SUSPENDED'

    return Response({
        'isDriver': True,
        'isOnline': (profile.is_online if profile else False) if account_status == 'ACTIVE' else False,
        'accountStatus': account_status,
        'suspensionReason': (profile.kyc_rejection_reason or '') if profile else '',
        'approvalStatus': profile.approval_status if profile else ApprovalStatus.PENDING,
        'driver': {
            'name': driver_user.full_name,
            'phone': driver_user.mobile_number,
            'avatar': _user_avatar_url(driver_user),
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
            'acceptanceRate': '100%' if today_completed > 0 else '0%',
            'dailyTarget': {
                'targetEarnings': target_earnings_val,
                'currentEarnings': today_net_float,
                'progressPercent': progress_pct,
                'remainingAmount': remaining_val,
                'goal': 10,
                'completed': today_completed,
                'bonusAmount': 250,
            }
        },
        'currentLocation': {
            'latitude': float(loc.latitude) if loc else 10.0542,
            'longitude': float(loc.longitude) if loc else 76.6185,
        }
    }, status=status.HTTP_200_OK)


def _get_driver_online_seconds_today(profile, now=None):
    """Return total accumulated online seconds for the current local date."""
    if not profile:
        return 0
    now = now or timezone.now()
    today = timezone.localdate(now)
    base_seconds = int(profile.online_seconds_today or 0) if profile.online_date == today else 0
    if profile.is_online and profile.online_since:
        start_of_today = timezone.make_aware(
            datetime.combine(today, datetime.min.time()),
            timezone.get_current_timezone(),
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
def toggle_driver_duty(request):
    """
    Toggle driver availability between ONLINE and OFFLINE,
    accumulating real online time for today.
    """
    driver_user = get_request_driver(request)
    if not driver_user or not hasattr(driver_user, 'driver_profile'):
        return Response({'error': 'Driver profile not found'}, status=status.HTTP_404_NOT_FOUND)

    profile = _sync_driver_approval_status(driver_user.driver_profile)
    if not driver_user.is_active or profile.approval_status == ApprovalStatus.REJECTED:
        if profile.is_online:
            profile.is_online = False
            profile.online_since = None
            profile.save(update_fields=['is_online', 'online_since', 'updated_at'])
        acct_state = 'DEACTIVATED' if not driver_user.is_active else 'SUSPENDED'
        return Response({
            'success': False,
            'code': 'ACCOUNT_SUSPENDED',
            'accountStatus': acct_state,
            'error': profile.kyc_rejection_reason or f'Your driver account has been {acct_state.lower()} by admin.',
            'approvalStatus': profile.approval_status,
        }, status=status.HTTP_403_FORBIDDEN)

    if profile.approval_status != ApprovalStatus.APPROVED:
        return Response({
            'success': False,
            'error': 'Driver account is pending verification or 7-day review buffer.',
            'approvalStatus': profile.approval_status,
            'scheduledApprovalAt': profile.scheduled_approval_at.isoformat() if profile.scheduled_approval_at else None,
        }, status=status.HTTP_403_FORBIDDEN)

    now = timezone.now()
    today = timezone.localdate(now)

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
@api_view(['POST'])
def submit_sos(request):
    """Record an authenticated location snapshot for staff. No external dispatch."""
    user = get_request_customer(request)
    if not user:
        return Response({'error': 'Sign in to record an alert.'}, status=status.HTTP_401_UNAUTHORIZED)
    try:
        lat = float(request.data.get('latitude'))
        lng = float(request.data.get('longitude'))
        if not (-90 <= lat <= 90 and -180 <= lng <= 180):
            raise ValueError
    except (TypeError, ValueError, OverflowError):
        return Response({'error': 'Current coordinates are required.'}, status=status.HTTP_400_BAD_REQUEST)

    ride_id = request.data.get('rideId')
    ride = _resolve_ride_for_user(ride_id, user) if ride_id else None
    alert = SOSAlert.objects.create(
        user=user, ride=ride,
        latitude=Decimal(str(round(lat, 6))),
        longitude=Decimal(str(round(lng, 6))),
        message=request.data.get('message') or 'Emergency SOS',
        status=SOSStatus.TRIGGERED,
    )
    return Response({
        'success': True,
        'alertId': str(alert.id),
        'status': alert.status,
        'emergencyContactsNotified': 0,
        'trackingUrl': f"/api/rides/{ride.id}/track/" if ride else None,
        'message': 'Alert recorded by Tazki. Call 112 for emergency assistance.',
    }, status=status.HTTP_201_CREATED)


@api_view(['GET'])
def ride_public_track(request, ride_id):
    """
    Sanitized live tracking endpoint for shared trip links.
    Returns ride status, vehicle plate/model, and latest driver GPS coordinate.
    """
    clean_id = ride_id.replace('KL-TRIP-', '').replace('#', '').strip()
    ride = None
    try:
        ride = Ride.objects.select_related('driver', 'vehicle', 'vehicle_category').prefetch_related('stops').filter(
            id=uuid.UUID(clean_id)
        ).first()
    except Exception:
        pass

    if not ride:
        return Response({'error': 'Shared trip not found'}, status=status.HTTP_404_NOT_FOUND)

    pickup = ride.stops.filter(stop_type=StopType.PICKUP).first()
    dest = ride.stops.filter(stop_type=StopType.DESTINATION).first()
    driver_loc = None
    if ride.driver and hasattr(ride.driver, 'driver_profile'):
        dp = ride.driver.driver_profile
        if dp.current_latitude is not None and dp.current_longitude is not None:
            driver_loc = {'lat': float(dp.current_latitude), 'lng': float(dp.current_longitude)}

    return Response({
        'rideId': f"KL-TRIP-{str(ride.id)[:6].upper()}",
        'status': ride.status,
        'driverName': ride.driver.full_name if ride.driver else None,
        'vehicleModel': f"{ride.vehicle.make} {ride.vehicle.model}" if ride.vehicle else None,
        'vehiclePlate': ride.vehicle.registration_number if ride.vehicle else None,
        'pickup': pickup.address if pickup else '',
        'destination': dest.address if dest else '',
        'driverLocation': driver_loc,
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def submit_support_ticket(request):
    """
    Report driver misconduct or file support complaint.
    Body: { "subject": "Rash Driving", "category": "RECKLESS_DRIVING", "description": "Driver was overspeeding." }
    """
    user = get_request_customer(request)
    if not user:
        return Response({'error': 'Sign in to contact support.'}, status=status.HTTP_401_UNAUTHORIZED)
    category_raw = str(request.data.get('category') or TicketCategory.GENERAL).strip().upper()
    category = category_raw if category_raw in TicketCategory.values else TicketCategory.GENERAL
    subject = str(request.data.get('subject') or 'Customer Support Inquiry').strip()[:255]
    description = str(request.data.get('description') or '').strip() or subject

    ride_obj = None
    raw_ride_id = str(request.data.get('ride_id') or request.data.get('rideId') or '').strip()
    if raw_ride_id:
        clean_rid = raw_ride_id.replace('KL-TRIP-', '').replace('#', '').strip()
        try:
            ride_obj = Ride.objects.filter(id=uuid.UUID(clean_rid), customer=user).first()
        except (ValueError, TypeError, AttributeError):
            if len(clean_rid) >= 4:
                ride_obj = Ride.objects.filter(id__istartswith=clean_rid, customer=user).first()

    ticket = SupportTicket.objects.create(
        user=user,
        ride=ride_obj,
        subject=subject,
        category=category,
        description=description,
    )

    return Response({
        'success': True,
        'ticketId': f"TICK-{str(ticket.id)[:6].upper()}",
        'dbId': str(ticket.id),
        'rideLinked': bool(ride_obj),
        'message': 'Your report has been recorded and sent to Tazki Admin.'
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

    pickup = ride.stops.filter(stop_type=StopType.PICKUP).first()
    dest = ride.stops.filter(stop_type=StopType.DESTINATION).first()
    fare = getattr(ride, 'fare_breakdown', None)
    latest_payment = ride.payments.order_by('-created_at').first()

    is_customer = (ride.customer_id == user.id)
    is_driver = (ride.driver_id == user.id)

    customer_ride_pin = None
    if is_customer and ride.status in (RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED) and ride.customer:
        c_profile, _ = UserProfile.objects.get_or_create(user=ride.customer)
        customer_ride_pin = c_profile.ensure_ride_pin()

    completion_otp = (
        (ride.completion_pin or None)
        if (is_customer and ride.status == RideStatus.IN_PROGRESS)
        else None
    )

    gross_fare_val = (
        float(fare.gross_fare)
        if fare
        else float(getattr(ride, 'final_fare', None) or getattr(ride, 'estimated_fare', None) or 85.0)
    )
    gross_dec = Decimal(str(gross_fare_val)).quantize(Decimal('0.01'))
    comm_dec = (gross_dec * Decimal('0.15')).quantize(Decimal('0.01'))
    driver_net_val = float(gross_dec - comm_dec)

    driver_obj = None
    if ride.driver:
        d_avg = Review.objects.filter(reviewee=ride.driver).aggregate(models.Avg('rating'))['rating__avg']
        d_loc = getattr(getattr(ride.driver, 'driver_profile', None), 'current_location', None)
        driver_obj = {
            'id': str(ride.driver.id),
            'name': ride.driver.full_name,
            'phone': ride.driver.mobile_number,
            'avatar': _user_avatar_url(ride.driver),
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
            'phone': ride.customer.mobile_number or '',
            'avatar': _user_avatar_url(ride.customer),
        } if (is_driver and ride.customer) else None,
        'pickup': {
            'title': pickup.title if pickup else 'Pickup Point',
            'address': pickup.address if pickup else 'Pickup Location',
            'lat': float(pickup.latitude) if pickup else 10.009,
            'lng': float(pickup.longitude) if pickup else 76.362,
        },
        'destination': {
            'title': dest.title if dest else 'Destination',
            'address': dest.address if dest else 'Destination',
            'lat': float(dest.latitude) if dest else 10.027,
            'lng': float(dest.longitude) if dest else 76.308,
        },
        'fare': gross_fare_val,
        'driverNetEarnings': driver_net_val,
        'distanceKm': float(ride.actual_distance_km or ride.estimated_distance_km or 3.5),
        'durationMinutes': int(ride.actual_duration_minutes or ride.estimated_duration_minutes or 8),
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
    canceller = request.data.get('cancelled_by', CancelledBy.USER)

    with transaction.atomic():
        ride = Ride.objects.select_for_update(of=('self',)).select_related('driver', 'vehicle_category').get(pk=ride.pk)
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

        # Uber/Rapido grace-window cancellation fee policy:
        # Free while REQUESTED or within 2 minutes of driver acceptance; fee applies after DRIVER_ARRIVED or >2m wait.
        cancellation_fee = Decimal('0.00')
        if canceller == CancelledBy.USER:
            cat_code = (ride.vehicle_category.code if ride.vehicle_category else 'STANDARD').upper()
            waited_over_grace = (
                ride.accepted_at is not None
                and (timezone.now() - ride.accepted_at).total_seconds() > 120
            )
            if ride.status in (RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS) or (
                ride.status == RideStatus.ACCEPTED and waited_over_grace
            ):
                cancellation_fee = Decimal('25.00') if cat_code in ('BIKE', 'AUTO') else Decimal('40.00')

        ride.status = RideStatus.CANCELLED
        ride.save(update_fields=['status'])

        RideCancellation.objects.get_or_create(
            ride=ride,
            defaults={
                'cancelled_by': canceller,
                'reason': reason,
                'cancellation_charge': cancellation_fee,
            },
        )

    push_telemetry_event('/api/rides/status-update', {
        'rideId': str(ride.id),
        'status': RideStatus.CANCELLED,
        'cancelledBy': canceller,
        'driverId': str(ride.driver.id) if ride.driver else '',
        'driverName': ride.driver.full_name if ride.driver else '',
    })

    return Response({
        'success': True,
        'rideId': f"KL-TRIP-{str(ride.id)[:6].upper()}",
        'status': 'CANCELLED',
        'cancellationFee': float(cancellation_fee),
        'message': (
            f'Ride cancelled. A ₹{int(cancellation_fee)} cancellation fee applies after driver arrival/grace period.'
            if cancellation_fee > 0
            else 'Ride cancelled successfully. Zero cancellation fee applied.'
        ),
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
    valid_statuses = [RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS, RideStatus.COMPLETED, RideStatus.CANCELLED]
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
                ride = base_qs.filter(id=val).first()
            except (ValueError, TypeError, AttributeError):
                if len(clean_id) >= 4:
                    ride = next(
                        (r for r in scoped_qs.order_by('-created_at') if str(r.id).replace('-', '').lower().startswith(clean_id.lower())),
                        None,
                    )

        if not ride:
            return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)

        # Participant authorization
        if new_status == RideStatus.CANCELLED:
            if ride.customer_id != user.id and ride.driver_id != user.id:
                return Response({'error': 'Not authorized to cancel this ride'}, status=status.HTTP_403_FORBIDDEN)
        else:
            if ride.driver_id != user.id:
                return Response({'error': 'Only the assigned driver can update ride status'}, status=status.HTTP_403_FORBIDDEN)

        allowed_next = Ride.LEGAL_TRANSITIONS.get(ride.status, [])
        if new_status not in allowed_next:
            return Response({
                'error': f"Illegal state transition from '{ride.status}' to '{new_status}'.",
                'currentStatus': ride.status,
                'allowedTransitions': allowed_next,
            }, status=status.HTTP_409_CONFLICT)

        # Validate OTP PIN when starting trip and generate 4-digit Arrival/Completion OTP
        if new_status == RideStatus.IN_PROGRESS:
            pin = request.data.get('pin')
            if ride.trip_pin_hash:
                if not pin or not ride.verify_trip_pin(str(pin).strip()):
                    return Response({'error': 'Invalid 4-digit OTP PIN provided'}, status=status.HTTP_400_BAD_REQUEST)
            ride.started_at = timezone.now()
            completion_pin = f"{random.randint(1000, 9999)}"
            ride.set_completion_pin(completion_pin)

        if new_status == RideStatus.DRIVER_ARRIVED:
            ride.driver_arrived_at = timezone.now()

        # Verify Arrival/Completion OTP, calculate fare and settlement when completing trip
        if new_status == RideStatus.COMPLETED:
            arrival_pin = request.data.get('arrival_pin') or request.data.get('pin')
            if ride.completion_pin_hash:
                if not arrival_pin or not ride.verify_completion_pin(str(arrival_pin).strip()):
                    return Response(
                        {'error': 'Invalid or missing 4-digit Arrival OTP PIN'},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
            ride.completion_pin = ""

            dist = request.data.get('distance_km', ride.estimated_distance_km or Decimal('6.40'))
            mins = request.data.get('duration_minutes', ride.estimated_duration_minutes or 18)
            try:
                if dist is None or mins is None:
                    raise ValueError('Null distance or duration')
                actual_dist = Decimal(str(dist))
                actual_mins = int(mins)
                if not actual_dist.is_finite() or actual_dist < 0 or actual_mins < 0:
                    return Response({'error': 'Invalid distance or duration'}, status=status.HTTP_400_BAD_REQUEST)
            except (ValueError, TypeError, InvalidOperation):
                return Response({'error': 'Invalid distance or duration'}, status=status.HTTP_400_BAD_REQUEST)

            ride.completed_at = timezone.now()
            ride.actual_distance_km = actual_dist
            ride.actual_duration_minutes = actual_mins

            gross = ride.estimated_fare or Decimal('120.00')
            ride.final_fare = gross

            # Create Settlement (15% platform commission, 85% driver net)
            comm = (gross * Decimal('0.15')).quantize(Decimal('0.01'))
            driver_net = gross - comm

            RideSettlement.objects.get_or_create(
                ride=ride,
                defaults={
                    'gross_fare': gross,
                    'platform_commission': comm,
                    'driver_net_earnings': driver_net,
                }
            )

            # Ensure ride Payment record reflects final gross fare
            pending_payment = ride.payments.order_by('-created_at').first()
            if pending_payment:
                if pending_payment.status == PaymentStatus.PENDING and pending_payment.amount != gross:
                    pending_payment.amount = gross
                    pending_payment.save(update_fields=['amount', 'updated_at'])
            else:
                Payment.objects.create(
                    ride=ride,
                    amount=gross,
                    payment_method=PaymentMethod.CASH,
                    status=PaymentStatus.PENDING,
                )

            # Record in Driver Ledger (idempotent guard against duplicate entries)
            if ride.driver and hasattr(ride.driver, 'driver_profile'):
                driver_profile = ride.driver.driver_profile
                if not DriverLedgerEntry.objects.filter(ride=ride, entry_type=LedgerEntryType.RIDE_EARNING).exists():
                    DriverLedgerEntry.objects.create(
                        driver=driver_profile,
                        entry_type=LedgerEntryType.RIDE_EARNING,
                        amount=driver_net,
                        ride=ride,
                        description=f"Earnings for Ride #{str(ride.id)[:6].upper()}"
                    )

        if new_status == RideStatus.CANCELLED:
            canceller = CancelledBy.DRIVER if ride.driver_id == user.id else CancelledBy.USER
            RideCancellation.objects.get_or_create(
                ride=ride,
                defaults={
                    'cancelled_by': request.data.get('cancelled_by', canceller),
                    'reason': request.data.get('reason', 'Cancelled during ride lifecycle'),
                    'cancellation_charge': Decimal('0.00'),
                },
            )

        ride.status = new_status
        ride.save()

    # Broadcast real-time status transition to Telemetry WebSocket Server
    push_telemetry_event('/api/rides/status-update', {
        "rideId": str(ride.id),
        "status": ride.status,
        "driverId": str(ride.driver.id) if ride.driver else "",
        "driverName": ride.driver.full_name if ride.driver else "",
    })

    # Send Push Notifications for key Uber/Rapido ride milestones
    if ride.customer:
        c_profile, _ = UserProfile.objects.get_or_create(user=ride.customer)
        pin_str = c_profile.ensure_ride_pin()
        driver_name = (ride.driver.full_name if ride.driver else None) or 'Your driver'
        if ride.status == RideStatus.DRIVER_ARRIVED:
            notify_user(
                ride.customer,
                title="Driver Has Arrived!",
                body=f"{driver_name} is at your pickup point. Share PIN: {pin_str} to start your ride.",
                data={'rideId': str(ride.id), 'type': 'DRIVER_ARRIVED', 'otpPin': pin_str},
                channel_id="ride-updates",
                sound="default",
            )
        elif ride.status == RideStatus.IN_PROGRESS and ride.completion_pin:
            notify_user(
                ride.customer,
                title="Trip Started!",
                body=f"Your ride is underway. Share Arrival OTP {ride.completion_pin} with your driver at destination.",
                data={'rideId': str(ride.id), 'type': 'TRIP_STARTED', 'completionOtp': ride.completion_pin},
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
            driver_profile = DriverProfile.objects.select_for_update().filter(user=driver_user).first()
            if not driver_profile or not driver_profile.is_online:
                return Response(
                    {'success': False, 'error': 'You must be Online to accept rides.'},
                    status=status.HTTP_403_FORBIDDEN,
                )
            qs = Ride.objects.select_for_update(of=('self',)).select_related('customer', 'driver', 'vehicle_category')
            ride = None
            if clean_id:
                try:
                    val = uuid.UUID(clean_id)
                    ride = qs.filter(id=val).first()
                except (ValueError, TypeError, AttributeError):
                    if len(clean_id) >= 4:
                        ride = qs.filter(id__istartswith=clean_id).first()

            if not ride:
                return Response({'error': 'Ride offer not found or already closed'}, status=status.HTTP_404_NOT_FOUND)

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

            # Enforce border perimeter when driver's live GPS location is available
            drv_loc = getattr(driver_profile, 'current_location', None)
            if drv_loc and drv_loc.latitude is not None and drv_loc.longitude is not None:
                pickup_stop_check = ride.stops.filter(stop_type=StopType.PICKUP).first()
                if pickup_stop_check and pickup_stop_check.latitude is not None and pickup_stop_check.longitude is not None:
                    dist_to_pickup = haversine_distance_km(
                        float(drv_loc.latitude),
                        float(drv_loc.longitude),
                        float(pickup_stop_check.latitude),
                        float(pickup_stop_check.longitude),
                    )
                    if dist_to_pickup > DISPATCH_PERIMETER_KM:
                        return Response(
                            {
                                'success': False,
                                'code': 'OUTSIDE_PERIMETER',
                                'error': f'Pickup is {dist_to_pickup:.1f} km away, outside your {int(DISPATCH_PERIMETER_KM)} km dispatch perimeter.',
                            },
                            status=status.HTTP_403_FORBIDDEN,
                        )

            if not _driver_matches_ride_category(driver_profile, ride.vehicle_category):
                req_name = ride.vehicle_category.name if ride.vehicle_category else 'another service'
                return Response(
                    {
                        'success': False,
                        'code': 'SERVICE_MISMATCH',
                        'error': f'This ride is for {req_name}. Switch your active service in Profile to accept it.',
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

            ride.driver = driver_user
            profile = getattr(driver_user, 'driver_profile', None)
            active_vehicle = profile.vehicles.filter(is_active=True).select_related('category').first() if profile else None
            if active_vehicle:
                ride.vehicle = active_vehicle

            ride.status = RideStatus.ACCEPTED
            ride.accepted_at = timezone.now()
            ride.save()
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
        'avatar': _user_avatar_url(driver_user),
        'rating': round(float(avg_r), 1) if avg_r else 4.9,
        'totalTrips': Ride.objects.filter(driver=driver_user, status=RideStatus.COMPLETED).count(),
        'vehiclePlate': active_vehicle.registration_number if active_vehicle else '',
        'vehicleModel': f"{active_vehicle.make} {active_vehicle.model}" if active_vehicle else 'Cab',
        'vehicleColor': active_vehicle.color if active_vehicle else 'White',
    }

    # Broadcast ride:accepted event to Telemetry server with real driver info
    push_telemetry_event('/api/rides/status-update', {
        "rideId": str(ride.id),
        "status": "ACCEPTED",
        "driverId": str(driver_user.id),
        "driverName": driver_payload['name'],
        "driver": driver_payload,
    })

    # Send Push Notification with Driver details + Customer's 4-digit OTP PIN
    if ride.customer:
        c_profile, _ = UserProfile.objects.get_or_create(user=ride.customer)
        pin_str = c_profile.ensure_ride_pin()
        vehicle_label = driver_payload['vehicleModel'] or 'Cab'
        plate_label = f" ({driver_payload['vehiclePlate']})" if driver_payload['vehiclePlate'] else ""
        notify_user(
            ride.customer,
            title="Ride Accepted!",
            body=f"{driver_payload['name']} is on the way in {vehicle_label}{plate_label}. Your Ride PIN: {pin_str}",
            data={
                'rideId': str(ride.id),
                'type': 'RIDE_ACCEPTED',
                'otpPin': pin_str,
                'driverName': driver_payload['name'],
            },
            channel_id="ride-updates",
            sound="default",
        )

    pickup_stop = ride.stops.filter(stop_type=StopType.PICKUP).first()
    dest_stop = ride.stops.filter(stop_type=StopType.DESTINATION).first()
    latest_payment = ride.payments.order_by('-created_at').first()

    gross = Decimal(str(ride.estimated_fare or '85.00')).quantize(Decimal('0.01'))
    comm = (gross * Decimal('0.15')).quantize(Decimal('0.01'))
    driver_net = gross - comm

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
            'lat': float(pickup_stop.latitude) if (pickup_stop and pickup_stop.latitude is not None) else 10.0538,
            'lng': float(pickup_stop.longitude) if (pickup_stop and pickup_stop.longitude is not None) else 76.6192,
        },
        'destination': {
            'title': (dest_stop.title or 'Destination') if dest_stop else 'Destination',
            'address': (dest_stop.address or 'Destination') if dest_stop else 'Destination',
            'lat': float(dest_stop.latitude) if (dest_stop and dest_stop.latitude is not None) else 10.0270,
            'lng': float(dest_stop.longitude) if (dest_stop and dest_stop.longitude is not None) else 76.3080,
        },
        'distanceKm': float(ride.estimated_distance_km or 3.5),
        'durationMins': int(ride.estimated_duration_minutes or 8),
        'fare': float(gross),
        'driverEarnings': float(driver_net),
        'paymentMethod': latest_payment.payment_method if latest_payment else PaymentMethod.CASH,
        'customer': {
            'name': (ride.customer.full_name or 'Passenger') if ride.customer else 'Passenger',
            'phone': (ride.customer.mobile_number or '') if ride.customer else '',
            'avatar': _user_avatar_url(ride.customer),
            'rating': cust_rating,
            'totalTrips': cust_trips,
        },
        'message': 'Ride successfully accepted by driver.'
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def driver_reject_ride(request, ride_id):
    """
    Driver rejects or times out on a dispatched ride offer.
    Automatically reassigns and dispatches to the next nearest online driver.
    """
    clean_id = ride_id.replace('KL-TRIP-', '').replace('#', '').strip()
    ride = None
    try:
        val = uuid.UUID(clean_id)
        ride = Ride.objects.filter(id=val).select_related('vehicle_category').prefetch_related('stops').first()
    except Exception:
        ride = Ride.objects.filter(id__icontains=clean_id).select_related('vehicle_category').prefetch_related('stops').first()

    rejecting_driver = getattr(request, 'user', None)
    rejecting_id = str(rejecting_driver.id) if (rejecting_driver and rejecting_driver.is_authenticated) else str(request.data.get('driver_id') or '')

    reassigned_count = 0
    if ride and ride.status == RideStatus.REQUESTED:
        ride.driver = None
        ride.save(update_fields=['driver', 'updated_at'])

        pickup_stop = ride.stops.filter(stop_type=StopType.PICKUP).first()
        dest_stop = ride.stops.filter(stop_type=StopType.DESTINATION).first()
        p_lat = float(pickup_stop.latitude) if pickup_stop else 10.0538
        p_lng = float(pickup_stop.longitude) if pickup_stop else 76.6192
        cat_code = (ride.vehicle_category.code if ride.vehicle_category else 'auto').lower()
        is_pink = (cat_code == 'pink') or bool(ride.vehicle_category and ride.vehicle_category.is_womens_only)

        candidates = find_nearby_online_drivers(p_lat, p_lng, is_pink=is_pink, vehicle_category_code=cat_code)
        next_driver_ids = [
            str(dp.user.id) for dp, _ in candidates if str(dp.user.id) != rejecting_id
        ][:5]
        reassigned_count = len(next_driver_ids)

        if next_driver_ids:
            push_telemetry_event('/api/rides/dispatch', {
                'rideId': str(ride.id),
                'displayId': f"KL-TRIP-{str(ride.id)[:6].upper()}",
                'driverIds': next_driver_ids,
                'driverId': next_driver_ids[0],
                'pickup': {
                    'title': pickup_stop.title if pickup_stop else 'Pickup',
                    'address': pickup_stop.address if pickup_stop else '',
                    'lat': p_lat,
                    'lng': p_lng,
                },
                'destination': {
                    'title': dest_stop.title if dest_stop else 'Destination',
                    'address': dest_stop.address if dest_stop else '',
                    'lat': float(dest_stop.latitude) if dest_stop else p_lat,
                    'lng': float(dest_stop.longitude) if dest_stop else p_lng,
                },
                'fare': float(ride.estimated_fare or 85),
                'category': cat_code,
                'distanceKm': float(ride.estimated_distance_km or 3.5),
                'durationMins': ride.estimated_duration_minutes or 10,
                'customerName': (ride.customer.full_name or 'Passenger') if ride.customer else 'Passenger',
                'customerAvatar': _user_avatar_url(ride.customer),
                'status': ride.status,
            })

    return Response({
        'success': True,
        'reassignedDriversCount': reassigned_count,
        'message': (
            f'Offer reassigned to {reassigned_count} nearby driver(s).'
            if reassigned_count > 0
            else 'Ride offer declined. Continuing search for nearby drivers.'
        ),
    }, status=status.HTTP_200_OK)


@api_view(['GET'])
def driver_incoming_ride(request):
    """
    Checks if there is a pending ride offer dispatched to this driver.
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    profile = getattr(driver_user, 'driver_profile', None)
    if not profile:
        return Response({'error': 'Driver profile not found'}, status=status.HTTP_404_NOT_FOUND)

    if not profile.is_online or Ride.objects.filter(
        driver=driver_user,
        status__in=[RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
    ).exists():
        return Response({'pendingOffer': None}, status=status.HTTP_200_OK)

    _purge_expired_unaccepted_rides(10)

    _, driver_service_key = _driver_active_vehicle_and_key(profile)
    if not driver_service_key:
        return Response({'pendingOffer': None}, status=status.HTTP_200_OK)

    driver_gender = (getattr(getattr(driver_user, 'profile', None), 'gender', None) or '').strip().upper()
    rides_qs = Ride.objects.filter(status=RideStatus.REQUESTED).select_related('vehicle_category').prefetch_related('stops')
    if driver_gender != 'FEMALE':
        rides_qs = rides_qs.exclude(vehicle_category__is_womens_only=True)

    ride = None
    for candidate_ride in rides_qs.order_by('-created_at')[:30]:
        if _driver_matches_ride_category(profile, candidate_ride.vehicle_category):
            ride = candidate_ride
            break

    if not ride:
        return Response({'pendingOffer': None}, status=status.HTTP_200_OK)

    pickup = ride.stops.filter(stop_type=StopType.PICKUP).first()
    dest = ride.stops.filter(stop_type=StopType.DESTINATION).first()

    return Response({
        'pendingOffer': {
            'rideId': f"KL-TRIP-{str(ride.id)[:6].upper()}",
            'dbId': str(ride.id),
            'category': ride.vehicle_category.code if ride.vehicle_category else 'auto',
            'fare': float(ride.estimated_fare or 85.0),
            'distanceKm': float(ride.estimated_distance_km or 3.5),
            'durationMins': ride.estimated_duration_minutes or 8,
            'customerName': (ride.customer.full_name or 'Passenger') if ride.customer else 'Passenger',
            'customerAvatar': _user_avatar_url(ride.customer),
            'pickup': {
                'title': pickup.title if pickup else 'Pickup Location',
                'address': pickup.address if pickup else 'Kothamangalam',
                'lat': float(pickup.latitude) if pickup else 10.054,
                'lng': float(pickup.longitude) if pickup else 76.619,
            },
            'destination': {
                'title': dest.title if dest else 'Destination',
                'address': dest.address if dest else 'Destination',
                'lat': float(dest.latitude) if dest else 10.027,
                'lng': float(dest.longitude) if dest else 76.308,
            },
        }
    }, status=status.HTTP_200_OK)


@api_view(['GET'])
def driver_available_rides(request):
    """
    Returns all open REQUESTED rides eligible for the authenticated online driver,
    enriched with distanceToCustomerKm, tripDistanceKm, grossFare, and driverNetEarnings (85%).
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    profile = getattr(driver_user, 'driver_profile', None)
    if not profile:
        return Response({'error': 'Driver profile not found'}, status=status.HTTP_404_NOT_FOUND)

    _purge_expired_unaccepted_rides(10)
    if not profile.is_online:
        return Response({
            'isOnline': False,
            'hasActiveRide': False,
            'count': 0,
            'rides': [],
        }, status=status.HTTP_200_OK)

    if Ride.objects.filter(
        driver=driver_user,
        status__in=[RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
    ).exists():
        return Response({
            'isOnline': True,
            'hasActiveRide': True,
            'count': 0,
            'rides': [],
        }, status=status.HTTP_200_OK)

    d_lat = None
    d_lng = None
    raw_lat = request.query_params.get('lat')
    raw_lng = request.query_params.get('lng')
    if raw_lat is not None and raw_lng is not None:
        try:
            parsed_lat = float(raw_lat)
            parsed_lng = float(raw_lng)
            if (
                math.isfinite(parsed_lat) and -90.0 <= parsed_lat <= 90.0
                and math.isfinite(parsed_lng) and -180.0 <= parsed_lng <= 180.0
            ):
                d_lat = parsed_lat
                d_lng = parsed_lng
        except (TypeError, ValueError):
            pass

    if d_lat is None or d_lng is None:
        loc = getattr(profile, 'current_location', None)
        if loc and loc.latitude is not None and loc.longitude is not None:
            d_lat = float(loc.latitude)
            d_lng = float(loc.longitude)

    _, driver_service_key = _driver_active_vehicle_and_key(profile)
    if not driver_service_key:
        return Response({
            'isOnline': True,
            'hasActiveRide': False,
            'count': 0,
            'rides': [],
        }, status=status.HTTP_200_OK)

    driver_gender = (getattr(getattr(driver_user, 'profile', None), 'gender', None) or '').strip().upper()
    rides_qs = (
        Ride.objects.filter(status=RideStatus.REQUESTED)
        .select_related('customer', 'vehicle_category')
        .prefetch_related('stops', 'payments')
    )
    if driver_gender != 'FEMALE':
        rides_qs = rides_qs.exclude(vehicle_category__is_womens_only=True)

    ride_items = []
    for ride in rides_qs:
        if not _driver_matches_ride_category(profile, ride.vehicle_category):
            continue
        stops_list = list(ride.stops.all())
        pickup_stop = next((s for s in stops_list if s.stop_type == StopType.PICKUP), None)
        dest_stop = next((s for s in stops_list if s.stop_type == StopType.DESTINATION), None)
        payments_list = sorted(ride.payments.all(), key=lambda p: p.created_at, reverse=True)
        latest_payment = payments_list[0] if payments_list else None

        p_has_coords = pickup_stop is not None and pickup_stop.latitude is not None and pickup_stop.longitude is not None
        p_lat = float(pickup_stop.latitude) if p_has_coords else 10.0538
        p_lng = float(pickup_stop.longitude) if p_has_coords else 76.6192
        d_has_coords = dest_stop is not None and dest_stop.latitude is not None and dest_stop.longitude is not None
        dest_lat = float(dest_stop.latitude) if d_has_coords else 10.0270
        dest_lng = float(dest_stop.longitude) if d_has_coords else 76.3080

        dist_to_customer = None
        if d_lat is not None and d_lng is not None and p_has_coords:
            dist_to_customer = round(float(haversine_distance_km(d_lat, d_lng, p_lat, p_lng)), 2)
            if dist_to_customer > DISPATCH_PERIMETER_KM:
                continue

        gross = Decimal(str(ride.estimated_fare or '85.00')).quantize(Decimal('0.01'))
        comm = (gross * Decimal('0.15')).quantize(Decimal('0.01'))
        driver_net = gross - comm

        ride_items.append((
            dist_to_customer if dist_to_customer is not None else float('inf'),
            -ride.created_at.timestamp(),
            {
                'dbId': str(ride.id),
                'rideId': f"KL-TRIP-{str(ride.id)[:6].upper()}",
                'pickup': {
                    'title': (pickup_stop.title or 'Pickup Point') if pickup_stop else 'Pickup Point',
                    'address': (pickup_stop.address or 'Pickup Location') if pickup_stop else 'Pickup Location',
                    'lat': p_lat,
                    'lng': p_lng,
                },
                'destination': {
                    'title': (dest_stop.title or 'Destination') if dest_stop else 'Destination',
                    'address': (dest_stop.address or 'Destination') if dest_stop else 'Destination',
                    'lat': dest_lat,
                    'lng': dest_lng,
                },
                'distanceToCustomerKm': dist_to_customer,
                'tripDistanceKm': float(ride.estimated_distance_km or 3.5),
                'durationMins': int(ride.estimated_duration_minutes or 8),
                'grossFare': float(gross),
                'driverNetEarnings': float(driver_net),
                'paymentMethod': latest_payment.payment_method if latest_payment else PaymentMethod.CASH,
                'category': (ride.vehicle_category.code.lower() if ride.vehicle_category else 'auto'),
                'categoryName': (ride.vehicle_category.name if ride.vehicle_category else 'Auto'),
                'customerName': (ride.customer.full_name or 'Passenger') if ride.customer else 'Passenger',
                'customerAvatar': _user_avatar_url(ride.customer),
                'createdAt': ride.created_at.isoformat(),
            }
        ))

    ride_items.sort(key=lambda item: (item[0], item[1]))
    rides_payload = [item[2] for item in ride_items]

    return Response({
        'isOnline': True,
        'hasActiveRide': False,
        'count': len(rides_payload),
        'rides': rides_payload,
    }, status=status.HTTP_200_OK)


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
        c_profile, _ = UserProfile.objects.get_or_create(user=ride.customer)
        customer_ride_pin = c_profile.ensure_ride_pin()

    completion_otp = (
        (ride.completion_pin or None)
        if (is_customer and ride.status == RideStatus.IN_PROGRESS)
        else None
    )

    fare_val = float(ride.final_fare or ride.estimated_fare or 85.0)
    gross_dec = Decimal(str(fare_val)).quantize(Decimal('0.01'))
    comm_dec = (gross_dec * Decimal('0.15')).quantize(Decimal('0.01'))
    driver_net_val = float(gross_dec - comm_dec)

    customer_obj = None
    if ride.customer:
        c_avg = Review.objects.filter(reviewee=ride.customer).aggregate(models.Avg('rating'))['rating__avg']
        customer_obj = {
            'id': str(ride.customer.id),
            'name': ride.customer.full_name or 'Customer',
            'phone': ride.customer.mobile_number or '',
            'avatar': _user_avatar_url(ride.customer),
            'rating': round(float(c_avg), 1) if c_avg else 4.9,
            'totalTrips': Ride.objects.filter(customer=ride.customer, status=RideStatus.COMPLETED).count(),
        }

    driver_obj = None
    if ride.driver:
        d_avg = Review.objects.filter(reviewee=ride.driver).aggregate(models.Avg('rating'))['rating__avg']
        d_loc = getattr(getattr(ride.driver, 'driver_profile', None), 'current_location', None)
        driver_obj = {
            'id': str(ride.driver.id),
            'name': ride.driver.full_name,
            'phone': ride.driver.mobile_number,
            'avatar': _user_avatar_url(ride.driver),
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
                'address': pickup.address if pickup else 'Infopark Phase 1, Kakkanad',
                'lat': float(pickup.latitude) if pickup else 10.009,
                'lng': float(pickup.longitude) if pickup else 76.362,
            },
            'destination': {
                'title': dest.title if dest else 'Destination',
                'address': dest.address if dest else 'Lulu Mall, Edappally',
                'lat': float(dest.latitude) if dest else 10.027,
                'lng': float(dest.longitude) if dest else 76.308,
            },
            'fare': fare_val,
            'driverNetEarnings': driver_net_val,
            'distanceKm': float(ride.actual_distance_km or ride.estimated_distance_km or 3.5),
            'durationMinutes': int(ride.actual_duration_minutes or ride.estimated_duration_minutes or 8),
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
    """
    Returns weekly breakdown, daily metrics, and withdrawal options for DriverEarningsPage.
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({
            'summary': {
                'todayEarnings': '₹0.00',
                'weeklyEarnings': '₹0.00',
                'tripsCountToday': 0,
                'onlineHoursToday': '0.0 hrs',
                'acceptanceRate': '0%',
                'currentBalance': '₹0.00',
            },
            'weeklyBreakdown': [],
            'bankAccount': None,
            'recentTransactions': [],
            'message': 'No driver account associated.'
        }, status=status.HTTP_200_OK)

    profile = getattr(driver_user, 'driver_profile', None)

    # Calculate real total earnings from settled rides
    settled_rides = RideSettlement.objects.filter(ride__driver=driver_user) if driver_user else []
    total_net = sum(s.driver_net_earnings for s in settled_rides) if settled_rides else Decimal('0.00')

    entries = (
        DriverLedgerEntry.objects.filter(driver=profile).order_by('-created_at')[:10]
        if profile else []
    )

    ledger_data = [
        {
            'id': str(e.id),
            'type': e.entry_type,
            'amount': float(e.amount),
            'description': e.description,
            'date': e.created_at.strftime('%d %b, %I:%M %p'),
        }
        for e in entries
    ]

    today_rides_count = Ride.objects.filter(
        driver=driver_user,
        status=RideStatus.COMPLETED,
        completed_at__date=timezone.now().date()
    ).count()

    online_seconds_today = _get_driver_online_seconds_today(profile) if profile else 0
    online_hours_today = _format_online_duration(online_seconds_today)

    return Response({
        'summary': {
            'todayEarnings': f"₹{float(total_net):.2f}",
            'weeklyEarnings': f"₹{float(total_net):.2f}",
            'tripsCountToday': today_rides_count,
            'onlineHoursToday': online_hours_today,
            'onlineSecondsToday': online_seconds_today,
            'isOnline': profile.is_online if profile else False,
            'acceptanceRate': '100%' if today_rides_count > 0 else '0%',
            'currentBalance': f"₹{float(total_net):.2f}",
        },
        'weeklyBreakdown': [],
        'bankAccount': {
            'bankName': 'Bank Account',
            'accountNumber': profile.bank_account_number,
            'ifsc': profile.bank_ifsc,
        } if profile and profile.bank_account_number else None,
        'recentTransactions': ledger_data,
    }, status=status.HTTP_200_OK)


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
            'isRcVerified': vehicle.is_rc_verified,
            'rcOwnerName': vehicle.rc_owner_name,
            'fuelType': vehicle.fuel_type,
        },
        'compliance': {
            'rcStatus': 'VERIFIED' if vehicle.is_rc_verified else (rc_doc.review_status if rc_doc else 'PENDING'),
            'rcExpiry': vehicle.rc_expiry_date.isoformat() if vehicle.rc_expiry_date else None,
            'insuranceStatus': ins_doc.review_status if ins_doc else ('ACTIVE' if vehicle.insurance_expiry_date else 'PENDING'),
            'insurancePolicy': ins_doc.document_number if ins_doc else '',
            'insuranceExpiry': vehicle.insurance_expiry_date.isoformat() if vehicle.insurance_expiry_date else None,
            'pollutionStatus': puc_doc.review_status if puc_doc else ('VALID' if vehicle.puc_expiry_date else 'PENDING'),
            'pollutionExpiry': vehicle.puc_expiry_date.isoformat() if vehicle.puc_expiry_date else None,
            'commercialPermitStatus': 'APPROVED' if profile.approval_status == ApprovalStatus.APPROVED else profile.approval_status,
            'permitType': 'Contract Carriage (Kerala State)',
            'fitnessValidUntil': vehicle.rc_expiry_date.isoformat() if vehicle.rc_expiry_date else None,
        }
    }, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 22. Driver GPS Location Update
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['POST'])
def update_driver_location(request):
    """
    Driver device pings current GPS coordinates for dispatch and tracking.
    Body: { "latitude": 10.0542, "longitude": 76.6185, "accuracy": 4.5 }
    """
    driver_user = get_request_driver(request)
    if not driver_user or not hasattr(driver_user, 'driver_profile'):
        return Response({'error': 'Driver profile not found'}, status=status.HTTP_404_NOT_FOUND)

    lat = Decimal(str(request.data.get('latitude', 10.0542)))
    lng = Decimal(str(request.data.get('longitude', 76.6185)))
    accuracy = Decimal(str(request.data.get('accuracy', 5.0)))

    loc, _ = DriverCurrentLocation.objects.update_or_create(
        driver=driver_user.driver_profile,
        defaults={
            'latitude': lat,
            'longitude': lng,
            'accuracy_meters': accuracy,
            'recorded_at': timezone.now(),
        }
    )

    return Response({
        'success': True,
        'latitude': float(loc.latitude),
        'longitude': float(loc.longitude),
        'recordedAt': loc.recorded_at.isoformat(),
        'message': 'Location coordinates updated successfully'
    }, status=status.HTTP_200_OK)


@api_view(['GET'])
def nearby_active_drivers(request):
    """
    Returns real-time online drivers with recent GPS coordinates for the Customer map.
    Query params: ?lat=10.05&lng=76.61&radius=15
    """
    try:
        lat = float(request.query_params.get('lat', 10.0538))
        lng = float(request.query_params.get('lng', 76.6192))
        radius = float(request.query_params.get('radius', 15.0))
    except (TypeError, ValueError):
        lat, lng, radius = 10.0538, 76.6192, 15.0

    cutoff = timezone.now() - timedelta(minutes=5)
    busy_driver_ids = set(
        Ride.objects.filter(
            status__in=[RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
            driver__isnull=False,
        ).values_list('driver_id', flat=True)
    )

    qs = (
        DriverProfile.objects.filter(
            is_online=True,
            current_location__isnull=False,
            current_location__recorded_at__gte=cutoff,
        )
        .exclude(user_id__in=busy_driver_ids)
        .select_related('user', 'current_location')
        .prefetch_related('vehicles', 'vehicles__category')
    )

    drivers_list = []
    for dp in qs:
        loc = dp.current_location
        d_lat = float(loc.latitude)
        d_lng = float(loc.longitude)
        dist = haversine_distance_km(lat, lng, d_lat, d_lng)
        if dist <= radius:
            veh = next((v for v in dp.vehicles.all() if v.is_active), None)
            cat_code = veh.category.code.lower() if veh and veh.category else 'auto'
            drivers_list.append({
                'driverId': str(dp.user.id),
                'coordinate': {'latitude': d_lat, 'longitude': d_lng},
                'bearing': 0,
                'category': cat_code,
                'distanceKm': round(dist, 2),
                'timestamp': int(loc.recorded_at.timestamp() * 1000),
            })

    return Response({'drivers': drivers_list}, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 23. Interactive Database Visualizer Dashboard (HTML)
# ─────────────────────────────────────────────────────────────────────────────
def db_dashboard_view(request):
    """
    Renders an interactive, beautiful HTML dashboard to inspect all seeded database tables.
    Accessible at http://localhost:8000/db-dashboard/
    """
    users = User.objects.all().order_by('-created_at')
    drivers = DriverProfile.objects.select_related('user').prefetch_related('vehicles', 'current_location').all()
    vehicles = Vehicle.objects.select_related('driver__user', 'category').all()
    rides = Ride.objects.select_related('customer', 'driver', 'vehicle_category').prefetch_related('stops', 'fare_breakdown', 'settlement').all().order_by('-created_at')
    settlements = RideSettlement.objects.select_related('ride').all()
    wallets = CustomerWallet.objects.select_related('user').all()
    coupons = Coupon.objects.all()

    total_gross = sum(s.gross_fare for s in settlements)
    total_comm = sum(s.platform_commission for s in settlements)
    total_driver = sum(s.driver_net_earnings for s in settlements)

    html = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Tazki Database Visualizer</title>
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>
    * {{ box-sizing: border-box; margin: 0; padding: 0; font-family: 'Plus Jakarta Sans', sans-serif; }}
    body {{ background: #0b131e; color: #e2e8f0; padding: 28px; line-height: 1.5; }}
    .header {{ display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; padding-bottom: 16px; border-bottom: 1px solid #1e293b; }}
    .header h1 {{ font-size: 24px; font-weight: 700; color: #10B981; display: flex; align-items: center; gap: 10px; }}
    .header .actions {{ display: flex; gap: 12px; }}
    .btn {{ background: #059669; color: white; padding: 8px 16px; border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: 600; display: inline-flex; align-items: center; transition: 0.2s; }}
    .btn:hover {{ background: #047857; }}
    .btn-secondary {{ background: #1e293b; color: #94a3b8; border: 1px solid #334155; }}
    .btn-secondary:hover {{ background: #334155; color: white; }}
    .grid-stats {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 16px; margin-bottom: 28px; }}
    .card {{ background: #131f2f; border: 1px solid #1e293b; border-radius: 12px; padding: 18px; }}
    .card-title {{ font-size: 13px; color: #94a3b8; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; }}
    .card-value {{ font-size: 26px; font-weight: 700; color: white; margin-top: 6px; }}
    .card-subtitle {{ font-size: 12px; color: #10B981; margin-top: 4px; }}
    .section-title {{ font-size: 18px; font-weight: 700; margin: 28px 0 14px; color: #f1f5f9; display: flex; align-items: center; gap: 8px; }}
    table {{ width: 100%; border-collapse: collapse; background: #131f2f; border-radius: 10px; overflow: hidden; margin-bottom: 24px; border: 1px solid #1e293b; }}
    th {{ background: #1a293d; color: #94a3b8; font-size: 12px; font-weight: 600; text-align: left; padding: 12px 16px; text-transform: uppercase; border-bottom: 1px solid #1e293b; }}
    td {{ padding: 14px 16px; font-size: 14px; border-bottom: 1px solid #1a2535; color: #cbd5e1; }}
    tr:last-child td {{ border-bottom: none; }}
    tr:hover td {{ background: #17263b; }}
    .badge {{ display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 600; }}
    .badge-completed {{ background: #064e3b; color: #34d399; }}
    .badge-user {{ background: #1e3a8a; color: #93c5fd; }}
    .badge-driver {{ background: #4c1d95; color: #c4b5fd; }}
    .money {{ font-weight: 700; color: #34d399; }}
    .pin {{ color: #cbd5e1; font-family: monospace; font-size: 12px; }}
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>Tazki Live Database Visualizer</h1>
      <p style="color: #64748b; font-size: 13px; margin-top: 4px;">PostgreSQL / SQLite Live Engine • Django 5.2</p>
    </div>
    <div class="actions">
      <a href="/admin/" target="_blank" class="btn">Open Django Admin Portal →</a>
      <a href="/api/customer/dashboard/" target="_blank" class="btn btn-secondary">JSON Dashboard API</a>
    </div>
  </div>

  <div class="grid-stats">
    <div class="card">
      <div class="card-title">Total Users</div>
      <div class="card-value">{users.count()}</div>
      <div class="card-subtitle">Customers & Drivers</div>
    </div>
    <div class="card">
      <div class="card-title">Approved Drivers</div>
      <div class="card-value">{drivers.count()}</div>
      <div class="card-subtitle">Live GPS Telemetry</div>
    </div>
    <div class="card">
      <div class="card-title">Completed Rides</div>
      <div class="card-value">{rides.count()}</div>
      <div class="card-subtitle">Seeded Trips</div>
    </div>
    <div class="card">
      <div class="card-title">Gross Bookings</div>
      <div class="card-value">₹{total_gross:.2f}</div>
      <div class="card-subtitle">Platform Comm: ₹{total_comm:.2f}</div>
    </div>
  </div>

  <div class="section-title">🚖 Rides & Booking Ledger (`rides_ride`)</div>
  <table>
    <thead>
      <tr>
        <th>Trip ID</th>
        <th>Customer</th>
        <th>Driver</th>
        <th>Vehicle</th>
        <th>Route (Pickup → Drop)</th>
        <th>Distance</th>
        <th>Gross Fare</th>
        <th>Status</th>
      </tr>
    </thead>
    <tbody>
      {''.join(f'''
      <tr>
        <td style="font-family: monospace; font-weight: 600; color: #10B981;">#KL-{str(r.id)[:6].upper()}</td>
        <td>{r.customer.full_name}<br><span style="font-size:11px;color:#64748b;">{r.customer.mobile_number}</span></td>
        <td>{r.driver.full_name if r.driver else 'None'}<br><span style="font-size:11px;color:#64748b;">{r.driver.mobile_number if r.driver else ''}</span></td>
        <td>{r.vehicle_category.name if r.vehicle_category else 'Auto'}</td>
        <td>
          <div style="color: #34d399; font-size: 13px;">● {next((s.address for s in r.stops.all() if s.stop_type == 'PICKUP'), 'Pickup')}</div>
          <div style="color: #f87171; font-size: 13px; margin-top: 2px;">■ {next((s.address for s in r.stops.all() if s.stop_type == 'DESTINATION'), 'Destination')}</div>
        </td>
        <td>{r.actual_distance_km} km<br><span style="font-size:11px;color:#64748b;">{r.actual_duration_minutes} mins</span></td>
        <td class="money">₹{getattr(getattr(r, 'fare_breakdown', None), 'gross_fare', 0):.2f}</td>
        <td><span class="badge badge-completed">{r.status}</span></td>
      </tr>
      ''' for r in rides)}
    </tbody>
  </table>

  <div class="section-title">👨‍✈️ Registered Drivers & Fleet (`drivers_driverprofile`)</div>
  <table>
    <thead>
      <tr>
        <th>Driver Name</th>
        <th>Phone</th>
        <th>License Number</th>
        <th>Vehicle Plate & Color</th>
        <th>Current Location (Lat, Lng)</th>
        <th>Status</th>
      </tr>
    </thead>
    <tbody>
      {''.join(f'''
      <tr>
        <td style="font-weight: 600;">{d.user.full_name}</td>
        <td>{d.user.mobile_number}</td>
        <td class="pin">{d.license_number}</td>
        <td><span style="background: #1e293b; padding: 3px 8px; border-radius: 4px; font-weight: 600; font-size: 12px; color: #f59e0b;">{d.vehicles.first().registration_number if d.vehicles.exists() else 'N/A'}</span> ({d.vehicles.first().color if d.vehicles.exists() else ''})</td>
        <td class="pin">{getattr(getattr(d, 'current_location', None), 'latitude', 'N/A')}, {getattr(getattr(d, 'current_location', None), 'longitude', 'N/A')}</td>
        <td><span class="badge badge-completed">{'ONLINE' if d.is_online else 'OFFLINE'}</span></td>
      </tr>
      ''' for d in drivers)}
    </tbody>
  </table>

  <div class="section-title">💰 Customer Wallets (`payments_customer_wallet`)</div>
  <table>
    <thead>
      <tr>
        <th>Customer</th>
        <th>Phone</th>
        <th>Balance</th>
        <th>Cashback Earned</th>
        <th>Green Eco Miles</th>
      </tr>
    </thead>
    <tbody>
      {''.join(f'''
      <tr>
        <td style="font-weight: 600;">{w.user.full_name}</td>
        <td class="pin">{w.user.mobile_number}</td>
        <td class="money">₹{w.balance:.2f}</td>
        <td style="color: #f59e0b; font-weight: 600;">+₹{w.cashback_earned:.2f}</td>
        <td>{getattr(getattr(w.user, 'profile', None), 'green_km', 0)} KM</td>
      </tr>
      ''' for w in wallets)}
    </tbody>
  </table>
</body>
</html>"""
    return HttpResponse(html)


# ─────────────────────────────────────────────────────────────────────────────
# 24. Driver Partner Registration & Categories
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET'])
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

    data = request.data
    full_name = data.get('full_name', user.full_name)
    if not isinstance(full_name, str) or not 1 <= len(full_name.strip()) <= 150:
        return Response(
            {'success': False, 'message': 'Enter your full name (up to 150 characters).'},
            status=status.HTTP_400_BAD_REQUEST,
        )
    raw_mobile = data.get('mobile_number', data.get('phone', user.mobile_number))
    mobile = normalize_mobile(raw_mobile) if isinstance(raw_mobile, str) else ''
    if not re.fullmatch(r'\+91[6-9][0-9]{9}', mobile):
        return Response(
            {'success': False, 'message': 'Enter a valid 10-digit Indian mobile number.'},
            status=status.HTTP_400_BAD_REQUEST,
        )
    conflict = {'success': False, 'message': 'This mobile number is already linked to another account.'}
    if User.objects.exclude(pk=user.pk).filter(mobile_number__in=[mobile, mobile[1:], mobile[3:]]).exists():
        return Response(conflict, status=status.HTTP_409_CONFLICT)

    raw_license = str(data.get('license_number', '')).strip()
    raw_reg = str(data.get('registration_number', '')).strip().upper()
    raw_aadhaar = str(data.get('aadhaar_number', '')).strip()
    dob_str = str(data.get('date_of_birth', '')).strip()
    ownership_type = str(data.get('ownership_type', VehicleOwnershipType.OWNED)).strip().upper()
    if ownership_type not in (VehicleOwnershipType.OWNED, VehicleOwnershipType.RENTED):
        ownership_type = VehicleOwnershipType.OWNED

    make = str(data.get('make', '')).strip()
    model = str(data.get('model', '')).strip()
    cat_code = str(data.get('vehicle_category_code', 'AUTO')).strip().upper()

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

    aadhaar_last4 = ''
    aadhaar_hash_val = None
    if raw_aadhaar:
        aad_valid, aad_result = validate_aadhaar_verhoeff(raw_aadhaar)
        if not aad_valid:
            return Response({
                'success': False,
                'message': aad_result,
            }, status=status.HTTP_400_BAD_REQUEST)
        aadhaar_last4 = aad_result[-4:]
        aadhaar_hash_val = hash_aadhaar(aad_result)
        dup = DriverProfile.objects.filter(aadhaar_hash=aadhaar_hash_val).exclude(user=user).first()
        if dup:
            return Response({
                'success': False,
                'message': 'This Aadhaar number is already linked to another driver account.',
            }, status=status.HTTP_409_CONFLICT)

    parsed_dob = parse_date(dob_str) if dob_str else None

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
    profile = DriverProfile.objects.filter(user=user).first()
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
            aadhaar_last4=aadhaar_last4,
            aadhaar_hash=aadhaar_hash_val,
            date_of_birth=parsed_dob,
            bank_account_number=str(data.get('bank_account_number', '')).strip(),
            bank_ifsc=str(data.get('bank_ifsc', '')).strip(),
            bank_account_holder_name=str(data.get('bank_account_holder_name', user.full_name or '')).strip(),
        )
    else:
        profile.license_number = license_number
        if aadhaar_last4:
            profile.aadhaar_last4 = aadhaar_last4
        if aadhaar_hash_val:
            profile.aadhaar_hash = aadhaar_hash_val
        if parsed_dob:
            profile.date_of_birth = parsed_dob
        if data.get('bank_account_number'):
            profile.bank_account_number = str(data.get('bank_account_number')).strip()
        if data.get('bank_ifsc'):
            profile.bank_ifsc = str(data.get('bank_ifsc')).strip()
        if data.get('bank_account_holder_name'):
            profile.bank_account_holder_name = str(data.get('bank_account_holder_name')).strip()
        profile.save()

    # 3. Category
    category = _resolve_vehicle_category(cat_code)

    # 4. Vehicle
    year = int(data.get('manufacture_year') or 2022)
    color = str(data.get('color', 'Traditional Yellow & Green')).strip() or 'Traditional Yellow & Green'
    capacity = int(data.get('capacity') or (category.capacity if category else 4))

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

    # 5. Always require Admin approval (no auto-approval)
    profile.approval_status = ApprovalStatus.PENDING
    profile.approved_by = None
    profile.approved_at = None
    profile.is_online = False
    profile.needs_manual_review = True
    profile.scheduled_approval_at = None
    profile.kyc_rejection_reason = ""
    profile.review_flag_reason = (
        "Rented vehicle — awaiting admin verification"
        if ownership_type == VehicleOwnershipType.RENTED
        else "New driver application — awaiting admin verification"
    )
    profile.save()

    # 6. Create/update submitted DriverDocument records as PENDING for Admin review
    submitted_docs = data.get('documents') if isinstance(data.get('documents'), dict) else {}
    doc_entries = [
        (
            DocumentType.AADHAAR,
            mask_aadhaar(aadhaar_last4) if aadhaar_last4 else (f"XXXX-XXXX-{profile.aadhaar_last4}" if profile.aadhaar_last4 else "PENDING-AADHAAR"),
            str(submitted_docs.get('aadhaarUrl') or data.get('aadhaar_file_url') or 'https://uidai.gov.in/submitted').strip(),
        ),
        (
            DocumentType.DRIVING_LICENSE,
            license_number,
            str(submitted_docs.get('dlUrl') or data.get('dl_file_url') or 'https://parivahan.gov.in/dl-submitted').strip(),
        ),
        (
            DocumentType.RC,
            reg_number,
            str(submitted_docs.get('rcUrl') or data.get('rc_file_url') or 'https://parivahan.gov.in/rc-submitted').strip(),
        ),
    ]
    if submitted_docs.get('insuranceNumber') or submitted_docs.get('insuranceUrl'):
        doc_entries.append((
            DocumentType.INSURANCE,
            str(submitted_docs.get('insuranceNumber') or f"INS-{reg_number.replace(' ', '')}").strip(),
            str(submitted_docs.get('insuranceUrl') or 'https://parivahan.gov.in/insurance-submitted').strip(),
        ))

    for dtype, dnum, furl in doc_entries:
        DriverDocument.objects.update_or_create(
            driver=profile,
            document_type=dtype,
            is_current=True,
            defaults={
                'document_number': dnum,
                'file_url': furl,
                'review_status': ApprovalStatus.PENDING,
                'verification_provider': 'ADMIN_MANUAL',
                'rejection_reason': '',
            }
        )

    msg = (
        f"Application submitted for {user.full_name or 'Partner'}! "
        "Your details and documents have been sent to the Admin for verification and approval."
    )

    new_token = generate_jwt_token(user)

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
    customer = get_request_customer(request)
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
    clean_id = ride_id.replace('KL-TRIP-', '').replace('#', '').strip()
    ride = None
    try:
        val = uuid.UUID(clean_id)
        ride = Ride.objects.filter(id=val).select_related('customer', 'driver').first()
    except Exception:
        ride = Ride.objects.filter(id__icontains=clean_id).first()

    if not ride:
        ride = Ride.objects.order_by('-created_at').first()

    if not ride:
        return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)

    if request.method == 'GET':
        messages = ride.chat_messages.select_related('sender').order_by('created_at')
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

    # POST: Send a new message
    user = getattr(request, 'user', None)
    if not user or not user.is_authenticated:
        user = ride.customer or ride.driver or User.objects.first()

    text = request.data.get('message', '').strip()
    if not text:
        return Response({'error': 'Message content cannot be empty'}, status=status.HTTP_400_BAD_REQUEST)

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
            body=text[:100],
            data={'rideId': str(ride.id), 'type': 'CHAT_MESSAGE'}
        )

    # Broadcast via Telemetry Socket
    push_telemetry_event('/api/rides/chat', {
        "rideId": str(ride.id),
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
def create_payment_order_view(request):
    """
    Creates a Razorpay / UPI order for wallet recharge or ride fare settlement.
    """
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    purpose = str(request.data.get('purpose', 'WALLET_TOPUP')).strip().upper()
    ride_id = request.data.get('ride_id') or request.data.get('rideId')

    try:
        amount = Decimal(str(request.data.get('amount', '100.00')))
        if not amount.is_finite() or amount <= 0:
            return Response({'error': 'Amount must be greater than zero'}, status=status.HTTP_400_BAD_REQUEST)
        amount = amount.quantize(Decimal('0.01'))
    except (ValueError, TypeError, InvalidOperation):
        return Response({'error': 'Invalid amount'}, status=status.HTTP_400_BAD_REQUEST)

    ride = None
    if ride_id:
        ride = _resolve_ride_for_user(str(ride_id), customer)
        if not ride:
            return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)
        if ride.customer_id != customer.id:
            return Response({'error': 'Only the ride passenger can pay for this ride'}, status=status.HTTP_403_FORBIDDEN)
        purpose = 'RIDE_PAYMENT'
        if ride.final_fare and ride.final_fare > 0:
            amount = Decimal(str(ride.final_fare)).quantize(Decimal('0.01'))
        elif ride.estimated_fare and ride.estimated_fare > 0 and 'amount' not in request.data:
            amount = Decimal(str(ride.estimated_fare)).quantize(Decimal('0.01'))

    user_name = customer.full_name or 'Customer'
    user_phone = customer.mobile_number or ''
    user_email = customer.email or ''

    receipt_id = f"rcpt_{uuid.uuid4().hex[:10]}"
    desc = (
        f"Tazki Ride #{str(ride.id)[:6].upper()}"
        if ride
        else f"Add ₹{amount} to Tazki Cash Wallet"
    )
    try:
        order_data = create_payment_order(
            amount_inr=amount,
            receipt_id=receipt_id,
            notes={
                'userName': user_name,
                'userPhone': user_phone,
                'userEmail': user_email,
                'purpose': purpose,
                'rideId': str(ride.id) if ride else '',
            },
            description=desc,
        )
    except ValueError as exc:
        return Response({'error': str(exc)}, status=status.HTTP_502_BAD_GATEWAY)

    if ride:
        payment = ride.payments.order_by('-created_at').first()
        if payment and payment.status == PaymentStatus.PENDING:
            payment.gateway_order_id = order_data['orderId']
            payment.payment_method = PaymentMethod.UPI
            payment.amount = amount
            payment.save(update_fields=['gateway_order_id', 'payment_method', 'amount', 'updated_at'])
        elif not payment or payment.status == PaymentStatus.FAILED:
            Payment.objects.create(
                ride=ride,
                amount=amount,
                payment_method=PaymentMethod.UPI,
                status=PaymentStatus.PENDING,
                gateway_order_id=order_data['orderId'],
            )

    order_data['purpose'] = purpose
    order_data['rideId'] = str(ride.id) if ride else None
    return Response(order_data, status=status.HTTP_201_CREATED)


@api_view(['POST'])
def verify_payment_view(request):
    """
    Verifies Razorpay Checkout HMAC-SHA256 signature and settles ride payment or wallet top-up idempotently.
    """
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    order_id = str(request.data.get('razorpay_order_id') or request.data.get('orderId') or '').strip()
    payment_id = str(request.data.get('razorpay_payment_id') or request.data.get('paymentId') or '').strip()
    signature = str(request.data.get('razorpay_signature') or request.data.get('signature') or '').strip()
    purpose = str(request.data.get('purpose', 'WALLET_TOPUP')).strip().upper()
    ride_id = request.data.get('ride_id') or request.data.get('rideId')

    if not order_id or not payment_id or not signature:
        return Response({'error': 'razorpay_order_id, razorpay_payment_id, and razorpay_signature are required'}, status=status.HTTP_400_BAD_REQUEST)

    if not verify_payment_signature(order_id, payment_id, signature):
        return Response({'error': 'Invalid payment signature'}, status=status.HTTP_403_FORBIDDEN)

    if ride_id or purpose == 'RIDE_PAYMENT':
        ride = _resolve_ride_for_user(str(ride_id or ''), customer)
        if not ride:
            return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)
        if ride.customer_id != customer.id:
            return Response({'error': 'Only the ride passenger can pay for this ride'}, status=status.HTTP_403_FORBIDDEN)

        with transaction.atomic():
            ride = Ride.objects.select_for_update(of=('self',)).get(pk=ride.pk)
            existing_success = Payment.objects.select_for_update().filter(
                ride=ride, status=PaymentStatus.SUCCESS
            ).first()
            if existing_success:
                return Response({
                    'success': True,
                    'status': 'already_paid',
                    'paymentStatus': PaymentStatus.SUCCESS,
                    'paymentMethod': existing_success.payment_method,
                    'gatewayReference': existing_success.gateway_reference,
                }, status=status.HTTP_200_OK)

            payment = Payment.objects.select_for_update().filter(
                ride=ride, gateway_order_id=order_id
            ).first() or Payment.objects.select_for_update().filter(ride=ride).order_by('-created_at').first()

            if payment and payment.status == PaymentStatus.SUCCESS:
                return Response({
                    'success': True,
                    'status': 'already_paid',
                    'paymentStatus': PaymentStatus.SUCCESS,
                    'paymentMethod': payment.payment_method,
                    'gatewayReference': payment.gateway_reference,
                }, status=status.HTTP_200_OK)

            if payment:
                payment.payment_method = PaymentMethod.UPI
                payment.status = PaymentStatus.SUCCESS
                payment.gateway_order_id = order_id
                payment.gateway_reference = payment_id
                payment.paid_at = timezone.now()
                payment.save(update_fields=['payment_method', 'status', 'gateway_order_id', 'gateway_reference', 'paid_at', 'updated_at'])
            else:
                fare_amt = Decimal(str(ride.final_fare or ride.estimated_fare or '0.00')).quantize(Decimal('0.01'))
                payment = Payment.objects.create(
                    ride=ride,
                    amount=fare_amt,
                    payment_method=PaymentMethod.UPI,
                    status=PaymentStatus.SUCCESS,
                    gateway_order_id=order_id,
                    gateway_reference=payment_id,
                    paid_at=timezone.now(),
                )

        return Response({
            'success': True,
            'status': 'paid',
            'paymentStatus': PaymentStatus.SUCCESS,
            'paymentMethod': PaymentMethod.UPI,
            'gatewayReference': payment.gateway_reference,
            'amount': float(payment.amount),
        }, status=status.HTTP_200_OK)

    # Wallet top-up settlement
    try:
        amount_inr = Decimal(str(request.data.get('amount', '0')))
        if not amount_inr.is_finite() or amount_inr <= 0:
            return Response({'error': 'Valid positive amount is required for wallet top-up'}, status=status.HTTP_400_BAD_REQUEST)
        amount_inr = amount_inr.quantize(Decimal('0.01'))
    except (ValueError, TypeError, InvalidOperation):
        return Response({'error': 'Invalid amount'}, status=status.HTTP_400_BAD_REQUEST)

    with transaction.atomic():
        if CustomerWalletTransaction.objects.filter(gateway_reference=payment_id).exists():
            wallet, _ = CustomerWallet.objects.get_or_create(user=customer)
            return Response({
                'success': True,
                'status': 'already_processed',
                'balance': float(wallet.balance),
            }, status=status.HTTP_200_OK)

        wallet, _ = CustomerWallet.objects.get_or_create(user=customer)
        wallet = CustomerWallet.objects.select_for_update().get(pk=wallet.pk)
        wallet.balance += amount_inr
        wallet.save(update_fields=['balance', 'updated_at'])

        CustomerWalletTransaction.objects.create(
            wallet=wallet,
            transaction_type=WalletTransactionType.TOP_UP,
            amount=amount_inr,
            is_credit=True,
            title=f"Razorpay / UPI Top-Up #{payment_id}",
            gateway_reference=payment_id,
        )

    return Response({
        'success': True,
        'status': 'credited',
        'balance': float(wallet.balance),
        'gatewayReference': payment_id,
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def confirm_cash_payment_view(request, ride_id):
    """
    Driver confirms Cash on Delivery (COD) collection after completing a ride.
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    ride = _resolve_ride_for_user(ride_id, driver_user)
    if not ride:
        return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)
    if ride.driver_id != driver_user.id:
        return Response({'error': 'Only the assigned driver can confirm cash collection'}, status=status.HTTP_403_FORBIDDEN)
    if ride.status != RideStatus.COMPLETED:
        return Response({'error': 'Cash collection can only be confirmed after trip completion'}, status=status.HTTP_400_BAD_REQUEST)

    with transaction.atomic():
        ride = Ride.objects.select_for_update(of=('self',)).get(pk=ride.pk)
        if ride.status != RideStatus.COMPLETED:
            return Response({'error': 'Cash collection can only be confirmed after trip completion'}, status=status.HTTP_400_BAD_REQUEST)

        existing_success = Payment.objects.select_for_update().filter(
            ride=ride, status=PaymentStatus.SUCCESS
        ).first()
        if existing_success:
            return Response({
                'success': True,
                'status': 'already_paid',
                'paymentStatus': PaymentStatus.SUCCESS,
                'paymentMethod': existing_success.payment_method,
            }, status=status.HTTP_200_OK)

        payment = Payment.objects.select_for_update().filter(ride=ride).order_by('-created_at').first()
        if payment and payment.status == PaymentStatus.SUCCESS:
            return Response({
                'success': True,
                'status': 'already_paid',
                'paymentStatus': PaymentStatus.SUCCESS,
                'paymentMethod': payment.payment_method,
            }, status=status.HTTP_200_OK)
        cash_ref = f"CASH_{str(ride.id)[:8].upper()}"
        if payment:
            payment.payment_method = PaymentMethod.CASH
            payment.status = PaymentStatus.SUCCESS
            payment.gateway_reference = cash_ref
            payment.paid_at = timezone.now()
            payment.save(update_fields=['payment_method', 'status', 'gateway_reference', 'paid_at', 'updated_at'])
        else:
            fare_amt = Decimal(str(ride.final_fare or ride.estimated_fare or '0.00')).quantize(Decimal('0.01'))
            payment = Payment.objects.create(
                ride=ride,
                amount=fare_amt,
                payment_method=PaymentMethod.CASH,
                status=PaymentStatus.SUCCESS,
                gateway_reference=cash_ref,
                paid_at=timezone.now(),
            )

    return Response({
        'success': True,
        'status': 'paid',
        'paymentStatus': PaymentStatus.SUCCESS,
        'paymentMethod': PaymentMethod.CASH,
        'gatewayReference': payment.gateway_reference,
        'amount': float(payment.amount),
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def customer_pay_cash_view(request, ride_id):
    """
    Customer chooses and completes Cash payment for a COMPLETED ride regardless of original booked method.
    Idempotent for CASH; returns 409 Conflict if already paid online via UPI.
    """
    customer = get_request_customer(request)
    if not customer:
        return Response({'error': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    ride = _resolve_ride_for_user(ride_id, customer)
    if not ride:
        return Response({'error': 'Ride not found'}, status=status.HTTP_404_NOT_FOUND)
    if ride.customer_id != customer.id:
        return Response({'error': 'Only the ride passenger can settle cash payment'}, status=status.HTTP_403_FORBIDDEN)
    if ride.status != RideStatus.COMPLETED:
        return Response({'error': 'Cash payment can only be completed after trip completion'}, status=status.HTTP_400_BAD_REQUEST)

    with transaction.atomic():
        ride = Ride.objects.select_for_update(of=('self',)).get(pk=ride.pk)
        if ride.status != RideStatus.COMPLETED:
            return Response({'error': 'Cash payment can only be completed after trip completion'}, status=status.HTTP_400_BAD_REQUEST)

        existing_success = Payment.objects.select_for_update().filter(
            ride=ride, status=PaymentStatus.SUCCESS
        ).first()
        if existing_success:
            if existing_success.payment_method == PaymentMethod.CASH:
                return Response({
                    'success': True,
                    'status': 'already_paid',
                    'paymentStatus': PaymentStatus.SUCCESS,
                    'paymentMethod': PaymentMethod.CASH,
                    'gatewayReference': existing_success.gateway_reference,
                    'amount': float(existing_success.amount),
                }, status=status.HTTP_200_OK)
            return Response(
                {'error': 'Ride has already been paid online.'},
                status=status.HTTP_409_CONFLICT,
            )

        payment = Payment.objects.select_for_update().filter(ride=ride).order_by('-created_at').first()
        if payment and payment.status == PaymentStatus.SUCCESS:
            if payment.payment_method == PaymentMethod.CASH:
                return Response({
                    'success': True,
                    'status': 'already_paid',
                    'paymentStatus': PaymentStatus.SUCCESS,
                    'paymentMethod': PaymentMethod.CASH,
                    'gatewayReference': payment.gateway_reference,
                    'amount': float(payment.amount),
                }, status=status.HTTP_200_OK)
            return Response(
                {'error': 'Ride has already been paid online.'},
                status=status.HTTP_409_CONFLICT,
            )
        cash_ref = f"CASH_{str(ride.id)[:8].upper()}"
        fare_amt = Decimal(str(ride.final_fare or ride.estimated_fare or '0.00')).quantize(Decimal('0.01'))
        if payment:
            payment.payment_method = PaymentMethod.CASH
            payment.status = PaymentStatus.SUCCESS
            payment.amount = fare_amt
            payment.gateway_reference = cash_ref
            payment.paid_at = timezone.now()
            payment.save(update_fields=['payment_method', 'status', 'amount', 'gateway_reference', 'paid_at', 'updated_at'])
        else:
            payment = Payment.objects.create(
                ride=ride,
                amount=fare_amt,
                payment_method=PaymentMethod.CASH,
                status=PaymentStatus.SUCCESS,
                gateway_reference=cash_ref,
                paid_at=timezone.now(),
            )

    return Response({
        'success': True,
        'status': 'paid',
        'paymentStatus': PaymentStatus.SUCCESS,
        'paymentMethod': PaymentMethod.CASH,
        'gatewayReference': payment.gateway_reference,
        'amount': float(payment.amount),
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def payment_webhook_view(request):
    """
    Verifies cryptographic HMAC-SHA256 signature and credits customer wallet upon successful payment.
    """
    sig = request.headers.get('X-Razorpay-Signature', '')
    is_valid = verify_webhook_signature(request.body, sig)

    if not settings.DEBUG and not is_valid:
        return Response({'error': 'Invalid cryptographic signature'}, status=status.HTTP_403_FORBIDDEN)

    event_data = request.data if isinstance(request.data, dict) else {}
    event_type = event_data.get('event', 'payment.captured')

    if event_type in ['payment.captured', 'order.paid']:
        payload_obj = event_data.get('payload') or {}
        payment_obj = payload_obj.get('payment') or {} if isinstance(payload_obj, dict) else {}
        payment_entity = payment_obj.get('entity') or {} if isinstance(payment_obj, dict) else {}
        if not isinstance(payment_entity, dict):
            return Response({'error': 'Invalid payment entity payload'}, status=status.HTTP_400_BAD_REQUEST)

        try:
            amount_inr = Decimal(str(payment_entity.get('amount', 0))) / Decimal('100')
            if not amount_inr.is_finite():
                raise ValueError('Non-finite amount')
        except (ValueError, TypeError, InvalidOperation):
            return Response({'error': 'Invalid payment amount'}, status=status.HTTP_400_BAD_REQUEST)

        if amount_inr <= 0:
            return Response({'error': 'Amount must be greater than zero'}, status=status.HTTP_400_BAD_REQUEST)

        phone = str(payment_entity.get('contact') or '').replace('+91', '').strip()
        if not phone:
            return Response({'error': 'Customer contact phone required'}, status=status.HTTP_400_BAD_REQUEST)

        user = User.objects.filter(mobile_number__icontains=phone).first()
        if not user:
            return Response({'error': 'Customer account not found'}, status=status.HTTP_404_NOT_FOUND)

        gateway_ref = str(payment_entity.get('id') or '').strip()

        with transaction.atomic():
            if gateway_ref and CustomerWalletTransaction.objects.filter(gateway_reference=gateway_ref).exists():
                return Response({'status': 'already_processed'}, status=status.HTTP_200_OK)

            wallet, _ = CustomerWallet.objects.get_or_create(user=user)
            wallet = CustomerWallet.objects.select_for_update().get(pk=wallet.pk)
            if gateway_ref and CustomerWalletTransaction.objects.filter(gateway_reference=gateway_ref).exists():
                return Response({'status': 'already_processed'}, status=status.HTTP_200_OK)

            wallet.balance += amount_inr
            wallet.save(update_fields=['balance', 'updated_at'])

            CustomerWalletTransaction.objects.create(
                wallet=wallet,
                transaction_type=WalletTransactionType.TOP_UP,
                amount=amount_inr,
                is_credit=True,
                title=f"Razorpay / UPI Top-Up #{gateway_ref or 'pay_mock'}",
                gateway_reference=gateway_ref or None,
            )

    return Response({'status': 'processed'}, status=status.HTTP_200_OK)


# ─────────────────────────────────────────────────────────────────────────────
# 26. Driver Compliance Documents (KYC) & Admin Approval
# ─────────────────────────────────────────────────────────────────────────────
@api_view(['GET', 'POST'])
def driver_documents_view(request):
    """
    Lists uploaded compliance documents or handles new document upload.
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        driver_user = User.objects.filter(role=UserRole.DRIVER).first()

    profile = getattr(driver_user, 'driver_profile', None) if driver_user else None
    if not profile:
        return Response({'error': 'Driver profile required'}, status=status.HTTP_400_BAD_REQUEST)

    if request.method == 'GET':
        docs = profile.documents.filter(is_current=True)
        doc_dict = {d.document_type: {
            'id': str(d.id),
            'type': d.document_type,
            'isVerified': d.review_status == ApprovalStatus.APPROVED,
            'reviewStatus': d.review_status,
            'documentNumber': d.document_number,
            'fileUrl': d.file_url or 'https://images.unsplash.com/photo-1557804506-669a67965ba0?w=300',
        } for d in docs}

        standard_types = [
            ('AADHAAR', 'Aadhaar e-KYC', 'UIDAI 12-digit identity verification'),
            ('DRIVING_LICENSE', 'Driving License', 'Mandatory commercial DL (Sarathi)'),
            ('RC', 'Registration Certificate (RC)', 'Vehicle RC Book (Vahan)'),
            ('INSURANCE', 'Commercial Insurance', 'Comprehensive passenger cover'),
            ('POLICE_CLEARANCE', 'Pollution & Fitness (PUC)', 'MVD Fitness clearance'),
        ]

        result = []
        for dtype, title, desc in standard_types:
            existing = doc_dict.get(dtype)
            doc_status = existing['reviewStatus'] if existing else 'MISSING'
            result.append({
                'type': dtype,
                'title': title,
                'description': desc,
                'status': doc_status,
                'documentNumber': existing['documentNumber'] if existing else None,
                'documentId': existing['id'] if existing else None,
                'fileUrl': existing['fileUrl'] if existing else None,
            })

        return Response(result, status=status.HTTP_200_OK)

    # POST: Upload document
    doc_type = request.data.get('documentType', 'DRIVING_LICENSE').upper()
    doc_number = request.data.get('documentNumber', f"KL-DOC-{uuid.uuid4().hex[:6].upper()}")
    file_url = request.data.get('fileUrl', 'https://images.unsplash.com/photo-1557804506-669a67965ba0?w=600')

    doc, created = DriverDocument.objects.update_or_create(
        driver=profile,
        document_type=doc_type,
        defaults={
            'document_number': doc_number,
            'file_url': file_url,
            'review_status': ApprovalStatus.PENDING,
            'is_current': True,
        }
    )

    return Response({
        'success': True,
        'documentId': str(doc.id),
        'documentType': doc.document_type,
        'status': 'PENDING',
        'message': f"{doc_type} successfully uploaded for verification."
    }, status=status.HTTP_201_CREATED)


@api_view(['POST'])
def switch_user_role(request):
    """
    Toggles or sets the active role of the authenticated user.
    POST /api/auth/switch-role/ or POST /api/user/switch-role/
    Body: { "role": "DRIVER" | "USER" }
    """
    from accounts.views import format_user_payload

    user = getattr(request, 'user', None)
    if not user or not user.is_authenticated:
        phone = request.data.get('phone') or request.data.get('mobile_number')
        if phone:
            from accounts.views import normalize_mobile
            user = User.objects.filter(mobile_number=normalize_mobile(phone)).first()

    if not user:
        return Response({'success': False, 'message': 'Authentication required'}, status=status.HTTP_401_UNAUTHORIZED)

    target_role = request.data.get('role')
    if not target_role:
        target_role = UserRole.USER if user.role == UserRole.DRIVER else UserRole.DRIVER

    if target_role == UserRole.DRIVER and not hasattr(user, 'driver_profile'):
        return Response({
            'success': False,
            'message': 'Driver profile not registered. Please complete driver registration first.'
        }, status=status.HTTP_400_BAD_REQUEST)

    user.role = target_role
    user.save(update_fields=['role', 'updated_at'])
    new_token = generate_jwt_token(user)

    return Response({
        'success': True,
        'role': user.role,
        'token': new_token,
        'user': format_user_payload(user)
    }, status=status.HTTP_200_OK)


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
        'walletBalance': float(wallet.balance),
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
                'balance': float(wallet.balance),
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
    active_vehicle = profile.vehicles.filter(is_active=True).select_related('category').first() if profile else None
    all_vehicles = (
        profile.vehicles.select_related('category').order_by('-is_active', '-created_at')
        if profile else []
    )
    service_categories = VehicleCategory.objects.filter(is_active=True).exclude(
        code__in=['rentals', 'schedule']
    ).order_by('display_order', 'name')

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
            'avatar': getattr(getattr(driver_user, 'profile', None), 'profile_photo', None),
            'licenseNumber': profile.license_number if profile else '',
            'aadhaarMasked': f"XXXX-XXXX-{profile.aadhaar_last4}" if profile and profile.aadhaar_last4 else '',
            'isAadhaarVerified': profile.is_aadhaar_verified if profile else False,
            'isDlVerified': profile.is_dl_verified if profile else False,
            'dateOfBirth': profile.date_of_birth.isoformat() if profile and profile.date_of_birth else '',
            'approvalStatus': profile.approval_status if profile else 'PENDING',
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
            'categoryCode': active_vehicle.category.code if active_vehicle.category else 'auto',
            'capacity': active_vehicle.capacity,
            'ownershipType': active_vehicle.ownership_type,
            'isRcVerified': active_vehicle.is_rc_verified,
            'rcOwnerName': active_vehicle.rc_owner_name,
        } if active_vehicle else None,
        'vehicles': [
            {
                'id': str(v.id),
                'plate': v.registration_number,
                'make': v.make,
                'model': v.model,
                'year': v.manufacture_year,
                'color': v.color,
                'category': v.category.name if v.category else 'Auto',
                'categoryCode': v.category.code if v.category else 'auto',
                'capacity': v.capacity,
                'isActive': v.is_active,
                'isRcVerified': v.is_rc_verified,
            }
            for v in all_vehicles
        ],
        'availableCategories': [
            {
                'code': c.code,
                'name': c.name,
                'capacity': c.capacity,
                'isWomensOnly': c.is_womens_only,
            }
            for c in service_categories
        ],
        'documents': [
            {
                'id': str(d.id),
                'type': d.document_type,
                'title': d.get_document_type_display(),
                'number': d.document_number,
                'status': d.review_status,
                'updatedAt': d.updated_at.strftime('%d %b %Y'),
            }
            for d in docs
        ]
    }, status=status.HTTP_200_OK)


@api_view(['PATCH'])
def update_driver_profile(request):
    """
    Update driver personal information, settings, and bank payout account.
    """
    driver_user = get_request_driver(request)
    if not driver_user:
        return Response({'error': 'Driver partner not authenticated'}, status=status.HTTP_401_UNAUTHORIZED)

    profile = getattr(driver_user, 'driver_profile', None)
    if not profile:
        return Response({'error': 'Driver profile not found'}, status=status.HTTP_404_NOT_FOUND)

    data = request.data
    name = data.get('name') or data.get('full_name')
    email = data.get('email')
    avatar = data.get('avatar') or data.get('profile_photo') or data.get('profilePhoto')
    license_num = data.get('licenseNumber') or data.get('license_number')
    nav_provider = data.get('navigationProvider')
    auto_accept = data.get('autoAcceptRides')
    bank_holder = data.get('bankAccountHolder') or data.get('bank_account_holder_name')
    bank_account = data.get('bankAccountNumber') or data.get('bank_account_number')
    bank_ifsc = data.get('bankIfsc') or data.get('bank_ifsc')

    if name:
        driver_user.full_name = name.strip()
    if email is not None:
        driver_user.email = email.strip()
    driver_user.save()

    if license_num:
        profile.license_number = license_num.strip()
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

    if 'avatar' in data or 'profile_photo' in data or 'profilePhoto' in data:
        user_prof, _ = UserProfile.objects.get_or_create(user=driver_user)
        cleaned_avatar = str(avatar or '').strip()
        user_prof.profile_photo = cleaned_avatar or None
        user_prof.save(update_fields=['profile_photo', 'updated_at'])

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
def update_driver_vehicle(request):
    """
    Update active vehicle details for driver.
    """
    driver_user = get_request_driver(request)
    if not driver_user or not hasattr(driver_user, 'driver_profile'):
        return Response({'error': 'Driver partner not authenticated'}, status=status.HTTP_401_UNAUTHORIZED)

    profile = driver_user.driver_profile
    vehicle = profile.vehicles.filter(is_active=True).first()
    if not vehicle:
        return Response({'error': 'No active vehicle found'}, status=status.HTTP_404_NOT_FOUND)

    data = request.data
    if data.get('make'):
        vehicle.make = data['make'].strip()
    if data.get('model'):
        vehicle.model = data['model'].strip()
    if data.get('plate') or data.get('registration_number'):
        vehicle.registration_number = (data.get('plate') or data.get('registration_number')).strip().upper()
    if data.get('color'):
        vehicle.color = data['color'].strip()
    if data.get('year') or data.get('manufacture_year'):
        vehicle.manufacture_year = int(data.get('year') or data.get('manufacture_year'))
    if data.get('capacity'):
        vehicle.capacity = int(data['capacity'])
    vehicle.save()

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
            'categoryCode': vehicle.category.code if vehicle.category else '',
            'seatingCapacity': vehicle.capacity,
        }
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def driver_add_vehicle(request):
    """
    Add a new service/vehicle for the authenticated driver and optionally set it active.
    """
    driver_user = get_request_driver(request)
    if not driver_user or not hasattr(driver_user, 'driver_profile'):
        return Response({'error': 'Driver partner not authenticated'}, status=status.HTTP_401_UNAUTHORIZED)

    profile = driver_user.driver_profile
    data = request.data

    cat_code = str(data.get('vehicle_category_code') or data.get('categoryCode') or 'auto').strip()
    category = VehicleCategory.objects.filter(
        models.Q(code__iexact=cat_code) | models.Q(service_type__iexact=cat_code)
    ).first()
    if not category:
        return Response({'success': False, 'error': f'Unsupported service category: {cat_code}'}, status=status.HTTP_400_BAD_REQUEST)

    if category.is_womens_only:
        driver_gender = (getattr(getattr(driver_user, 'profile', None), 'gender', None) or '').strip().upper()
        if driver_gender != 'FEMALE':
            return Response(
                {'success': False, 'error': 'Pink Ride can only be added by verified female driver partners.'},
                status=status.HTTP_403_FORBIDDEN,
            )

    raw_reg = str(data.get('registration_number') or data.get('plate') or '').strip().upper()
    rc_valid, rc_result = normalize_and_validate_rc(raw_reg)
    if not rc_valid:
        return Response({'success': False, 'error': rc_result}, status=status.HTTP_400_BAD_REQUEST)
    reg_number = rc_result

    make = str(data.get('make') or '').strip()
    model = str(data.get('model') or '').strip()
    if not make or not model:
        return Response({'success': False, 'error': 'Vehicle make and model are required.'}, status=status.HTTP_400_BAD_REQUEST)

    set_active = data.get('set_active', True)
    if set_active and Ride.objects.filter(
        driver=driver_user,
        status__in=[RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
    ).exists():
        return Response(
            {'success': False, 'error': 'Complete your active ride before switching services.'},
            status=status.HTTP_409_CONFLICT,
        )

    existing_veh = Vehicle.objects.filter(registration_number=reg_number).first()
    if existing_veh and existing_veh.driver != profile:
        return Response(
            {'success': False, 'error': 'This vehicle registration number is already linked to another driver.'},
            status=status.HTTP_409_CONFLICT,
        )

    with transaction.atomic():
        if set_active:
            Vehicle.objects.filter(driver=profile, is_active=True).update(is_active=False)

        if existing_veh:
            existing_veh.category = category
            existing_veh.make = make
            existing_veh.model = model
            existing_veh.color = str(data.get('color') or existing_veh.color or 'Standard').strip()
            existing_veh.manufacture_year = int(data.get('year') or data.get('manufacture_year') or existing_veh.manufacture_year or 2023)
            existing_veh.capacity = int(data.get('capacity') or category.capacity or 1)
            existing_veh.is_active = bool(set_active)
            existing_veh.save()
            veh = existing_veh
        else:
            veh = Vehicle.objects.create(
                driver=profile,
                category=category,
                registration_number=reg_number,
                make=make,
                model=model,
                manufacture_year=int(data.get('year') or data.get('manufacture_year') or 2023),
                color=str(data.get('color') or 'Standard').strip(),
                capacity=int(data.get('capacity') or category.capacity or 1),
                is_active=bool(set_active),
            )

    return Response({
        'success': True,
        'message': f'{category.name} service added successfully.',
        'vehicle': {
            'id': str(veh.id),
            'plate': veh.registration_number,
            'make': veh.make,
            'model': veh.model,
            'year': veh.manufacture_year,
            'color': veh.color,
            'category': category.name,
            'categoryCode': category.code,
            'isActive': veh.is_active,
        },
    }, status=status.HTTP_201_CREATED)


@api_view(['POST'])
def driver_switch_vehicle(request):
    """
    Switch the driver's currently active service/vehicle.
    """
    driver_user = get_request_driver(request)
    if not driver_user or not hasattr(driver_user, 'driver_profile'):
        return Response({'error': 'Driver partner not authenticated'}, status=status.HTTP_401_UNAUTHORIZED)

    profile = driver_user.driver_profile
    vehicle_id = str(request.data.get('vehicle_id') or request.data.get('vehicleId') or '').strip()
    if not vehicle_id:
        return Response({'success': False, 'error': 'vehicle_id is required.'}, status=status.HTTP_400_BAD_REQUEST)

    if Ride.objects.filter(
        driver=driver_user,
        status__in=[RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
    ).exists():
        return Response(
            {'success': False, 'error': 'Complete your active ride before switching services.'},
            status=status.HTTP_409_CONFLICT,
        )

    target = profile.vehicles.select_related('category').filter(id=vehicle_id).first()
    if not target:
        return Response({'success': False, 'error': 'Vehicle not found for your account.'}, status=status.HTTP_404_NOT_FOUND)

    if target.category and target.category.is_womens_only:
        driver_gender = (getattr(getattr(driver_user, 'profile', None), 'gender', None) or '').strip().upper()
        if driver_gender != 'FEMALE':
            return Response(
                {'success': False, 'error': 'Pink Ride can only be activated by verified female driver partners.'},
                status=status.HTTP_403_FORBIDDEN,
            )

    with transaction.atomic():
        Vehicle.objects.filter(driver=profile, is_active=True).update(is_active=False)
        target.is_active = True
        target.save(update_fields=['is_active'])

    return Response({
        'success': True,
        'message': f'Switched active service to {target.category.name if target.category else "Vehicle"}.',
        'vehicle': {
            'id': str(target.id),
            'plate': target.registration_number,
            'make': target.make,
            'model': target.model,
            'year': target.manufacture_year,
            'color': target.color,
            'category': target.category.name if target.category else 'Vehicle',
            'categoryCode': target.category.code if target.category else 'auto',
            'isActive': True,
        },
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def admin_verify_document(request, doc_id):
    """
    Admin verification action: approves or rejects an uploaded driver document.
    """
    admin_user = get_request_admin(request)
    if not admin_user:
        return Response({'error': 'Admin privileges required'}, status=status.HTTP_403_FORBIDDEN)

    doc = DriverDocument.objects.filter(id=doc_id).first()
    if not doc:
        return Response({'error': 'Document not found'}, status=status.HTTP_404_NOT_FOUND)

    action = request.data.get('action', 'APPROVE').upper()
    if action == 'APPROVE':
        doc.review_status = ApprovalStatus.APPROVED
        doc.reviewed_by = admin_user
        doc.reviewed_at = timezone.now()
        doc.save(update_fields=['review_status', 'reviewed_by', 'reviewed_at', 'updated_at'])

        # Auto-approve DriverProfile when Aadhaar, DL, and RC are all approved
        profile = doc.driver
        core_types = [DocumentType.AADHAAR, DocumentType.DRIVING_LICENSE, DocumentType.RC]
        verified_count = profile.documents.filter(
            document_type__in=core_types,
            review_status=ApprovalStatus.APPROVED,
            is_current=True,
        ).count()
        if verified_count >= 3 and not profile.needs_manual_review:
            profile.approval_status = ApprovalStatus.APPROVED
            profile.approved_by = admin_user
            profile.approved_at = timezone.now()
            profile.scheduled_approval_at = None
            profile.save(update_fields=['approval_status', 'approved_by', 'approved_at', 'scheduled_approval_at', 'updated_at'])

        return Response({
            'success': True,
            'message': f"Document {doc.document_type} approved. Driver status: {profile.approval_status}"
        }, status=status.HTTP_200_OK)
    else:
        doc.review_status = ApprovalStatus.REJECTED
        doc.rejection_reason = request.data.get('reason', 'Document quality or validity check failed')
        doc.reviewed_by = admin_user
        doc.reviewed_at = timezone.now()
        doc.save(update_fields=['review_status', 'rejection_reason', 'reviewed_by', 'reviewed_at', 'updated_at'])
        return Response({'success': True, 'message': f"Document {doc.document_type} marked rejected."}, status=status.HTTP_200_OK)


@api_view(['GET'])
def promo_notifications_list(request):
    """
    Returns real admin-pushed broadcast notifications and active discount coupons
    from the database for the in-app Notification Center (no hardcoded items).
    """
    role_filter = str(request.query_params.get('role') or '').strip().upper()
    broadcasts_qs = BroadcastNotification.objects.filter(is_active=True)
    if role_filter in ('USER', 'DRIVER'):
        broadcasts_qs = broadcasts_qs.filter(models.Q(target_role='ALL') | models.Q(target_role=role_filter))
    broadcasts = broadcasts_qs.order_by('-created_at')[:20]

    items = []
    for b in broadcasts:
        items.append({
            'id': f"broadcast-{b.id}",
            'type': b.notification_type or 'ANNOUNCEMENT',
            'title': b.title,
            'body': b.body,
            'badge': b.badge or 'Admin Update',
            'targetRole': b.target_role,
            'createdAt': b.created_at.isoformat(),
        })

    coupons = Coupon.objects.filter(is_active=True).order_by('-created_at')[:5]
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

    return Response({'notifications': items}, status=status.HTTP_200_OK)


@api_view(['POST'])
def broadcast_promo_notification(request):
    """
    Persists an Admin broadcast notification in PostgreSQL and pushes it to
    registered user/driver phones via Expo Push Notification Service.
    Body: { "title": "...", "body": "...", "type": "ANNOUNCEMENT"|"DISCOUNT"|"SAFETY"|"EVENT", "targetRole": "ALL"|"USER"|"DRIVER" }
    """
    admin_user = get_request_admin(request)
    if not admin_user:
        return Response({'error': 'Admin privileges required'}, status=status.HTTP_403_FORBIDDEN)

    title = str(request.data.get('title') or '').strip()
    body = str(request.data.get('body') or '').strip()
    notif_type = str(request.data.get('type') or 'ANNOUNCEMENT').strip().upper()
    badge = str(request.data.get('badge') or '').strip()
    target_role = str(request.data.get('targetRole') or request.data.get('target_role') or 'ALL').strip().upper()
    if target_role not in ('ALL', 'USER', 'DRIVER'):
        target_role = 'ALL'

    if not title or not body:
        return Response({'error': 'title and body are required'}, status=status.HTTP_400_BAD_REQUEST)

    profiles_qs = UserProfile.objects.exclude(push_token__isnull=True).exclude(push_token='').select_related('user')
    if target_role == 'USER':
        profiles_qs = profiles_qs.filter(models.Q(user__role=UserRole.USER) | models.Q(is_customer_enabled=True))
    elif target_role == 'DRIVER':
        profiles_qs = profiles_qs.filter(user__role=UserRole.DRIVER)

    sent_count = 0
    for profile in profiles_qs:
        if send_push_notification(
            profile.push_token,
            title=title,
            body=body,
            data={'type': notif_type, 'targetRole': target_role},
            channel_id="promo-offers",
            sound="default",
        ):
            sent_count += 1

    req_user = getattr(request, 'user', None)
    created_by = req_user if (req_user and getattr(req_user, 'is_authenticated', False)) else None
    record = BroadcastNotification.objects.create(
        title=title,
        body=body,
        notification_type=notif_type,
        badge=badge or ('Offer' if notif_type == 'DISCOUNT' else 'Admin Update'),
        target_role=target_role,
        sent_count=sent_count,
        created_by=created_by,
    )

    return Response({
        'success': True,
        'id': str(record.id),
        'sentCount': sent_count,
        'notification': {
            'id': f"broadcast-{record.id}",
            'type': record.notification_type,
            'title': record.title,
            'body': record.body,
            'badge': record.badge,
            'targetRole': record.target_role,
            'createdAt': record.created_at.isoformat(),
        },
    }, status=status.HTTP_201_CREATED)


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

    if full_name:
        user.full_name = full_name
    if email:
        user.email = email
    user.save()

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


# ─────────────────────────────────────────────────────────────────────────────
# Driver KYC Verification Endpoints (Aadhaar OTP, Vehicle RC, Driving License)
# ─────────────────────────────────────────────────────────────────────────────

def _get_or_init_kyc_user(request):
    user = getattr(request, 'user', None)
    if user and user.is_authenticated:
        return user
    return None


@api_view(['POST'])
def kyc_aadhaar_send_otp(request):
    """Validate 12-digit Aadhaar (Verhoeff + deduplication) and trigger OKYC OTP."""
    user = _get_or_init_kyc_user(request)
    if not user:
        return Response({'success': False, 'message': 'Authentication required.'}, status=status.HTTP_401_UNAUTHORIZED)

    aadhaar_number = str(request.data.get('aadhaar_number', '')).strip()
    is_valid, result = validate_aadhaar_verhoeff(aadhaar_number)
    if not is_valid:
        return Response({'success': False, 'message': result}, status=status.HTTP_400_BAD_REQUEST)

    aadhaar_hash_val = hash_aadhaar(result)
    dup = DriverProfile.objects.filter(aadhaar_hash=aadhaar_hash_val).exclude(user=user).first()
    if dup:
        return Response({
            'success': False,
            'message': 'This Aadhaar number is already registered with another driver.'
        }, status=status.HTTP_409_CONFLICT)

    try:
        res = initiate_aadhaar_otp(result)
    except KycProviderError as exc:
        return Response({'success': False, 'message': str(exc)}, status=status.HTTP_400_BAD_REQUEST)

    return Response({
        'success': True,
        'provider': res['provider'],
        'refId': res['ref_id'],
        'maskedAadhaar': res['masked_aadhaar'],
        'message': res['message'],
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def kyc_aadhaar_verify_otp(request):
    """Verify Aadhaar OKYC OTP and persist masked Aadhaar + verified metadata."""
    user = _get_or_init_kyc_user(request)
    if not user:
        return Response({'success': False, 'message': 'Authentication required.'}, status=status.HTTP_401_UNAUTHORIZED)

    aadhaar_number = str(request.data.get('aadhaar_number', '')).strip()
    ref_id = str(request.data.get('ref_id', '')).strip()
    otp = str(request.data.get('otp', '')).strip()

    is_valid, cleaned_aadhaar = validate_aadhaar_verhoeff(aadhaar_number)
    if not is_valid:
        return Response({'success': False, 'message': cleaned_aadhaar}, status=status.HTTP_400_BAD_REQUEST)

    aadhaar_hash_val = hash_aadhaar(cleaned_aadhaar)
    dup = DriverProfile.objects.filter(aadhaar_hash=aadhaar_hash_val).exclude(user=user).first()
    if dup:
        return Response({
            'success': False,
            'message': 'This Aadhaar number is already registered with another driver.'
        }, status=status.HTTP_409_CONFLICT)

    try:
        kyc_res = verify_aadhaar_otp(
            ref_id=ref_id,
            otp=otp,
            fallback_name=user.full_name or 'Tazki Driver',
            aadhaar_number=cleaned_aadhaar,
        )
    except KycProviderError as exc:
        return Response({'success': False, 'message': str(exc)}, status=status.HTTP_400_BAD_REQUEST)

    if user.role != UserRole.DRIVER:
        user.role = UserRole.DRIVER
        user.save(update_fields=['role', 'updated_at'])

    profile = DriverProfile.objects.filter(user=user).first()
    if not profile:
        temp_dl = f"PENDING-{str(uuid.uuid4())[:8].upper()}"
        profile = DriverProfile.objects.create(
            user=user,
            license_number=temp_dl,
            approval_status=ApprovalStatus.PENDING,
        )

    profile.aadhaar_last4 = cleaned_aadhaar[-4:]
    profile.aadhaar_hash = aadhaar_hash_val
    profile.is_aadhaar_verified = True
    if kyc_res.get('dob'):
        parsed = parse_date(str(kyc_res['dob']))
        if parsed:
            profile.date_of_birth = parsed
    profile.save()

    DriverDocument.objects.update_or_create(
        driver=profile,
        document_type=DocumentType.AADHAAR,
        is_current=True,
        defaults={
            'document_number': mask_aadhaar(cleaned_aadhaar),
            'file_url': 'https://uidai.gov.in/ekyc',
            'review_status': ApprovalStatus.APPROVED,
            'reviewed_at': timezone.now(),
            'verification_provider': kyc_res['provider'],
            'verification_reference_id': kyc_res['ref_id'],
            'verified_data': {
                'name': kyc_res.get('name', ''),
                'dob': kyc_res.get('dob', ''),
                'gender': kyc_res.get('gender', ''),
                'masked_aadhaar': mask_aadhaar(cleaned_aadhaar),
            },
        }
    )

    return Response({
        'success': True,
        'provider': kyc_res['provider'],
        'maskedAadhaar': mask_aadhaar(cleaned_aadhaar),
        'verifiedName': kyc_res.get('name', ''),
        'verifiedDob': kyc_res.get('dob', ''),
        'message': 'Aadhaar e-KYC verified successfully.',
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def kyc_verify_rc(request):
    """Verify Vehicle Registration Certificate (RC) via Vahan/Parivahan provider."""
    user = _get_or_init_kyc_user(request)
    if not user:
        return Response({'success': False, 'message': 'Authentication required.'}, status=status.HTTP_401_UNAUTHORIZED)

    reg_number = str(request.data.get('registration_number', '')).strip()
    try:
        rc_res = verify_vehicle_rc(reg_number, fallback_owner_name=user.full_name or 'Tazki Driver')
    except KycProviderError as exc:
        return Response({'success': False, 'message': str(exc)}, status=status.HTTP_400_BAD_REQUEST)

    profile = getattr(user, 'driver_profile', None)
    if profile:
        veh = profile.vehicles.filter(is_active=True).first()
        if veh and veh.registration_number.replace(' ', '') == rc_res['registration_number'].replace(' ', ''):
            veh.is_rc_verified = True
            veh.rc_owner_name = rc_res.get('owner_name', '')
            veh.fuel_type = rc_res.get('fuel_type', '')
            if rc_res.get('rc_expiry'):
                veh.rc_expiry_date = parse_date(str(rc_res['rc_expiry']))
            if rc_res.get('insurance_expiry'):
                veh.insurance_expiry_date = parse_date(str(rc_res['insurance_expiry']))
            if rc_res.get('puc_expiry'):
                veh.puc_expiry_date = parse_date(str(rc_res['puc_expiry']))
            veh.save()

        DriverDocument.objects.update_or_create(
            driver=profile,
            document_type=DocumentType.RC,
            is_current=True,
            defaults={
                'document_number': rc_res['registration_number'],
                'file_url': 'https://parivahan.gov.in/rc',
                'review_status': ApprovalStatus.APPROVED,
                'reviewed_at': timezone.now(),
                'verification_provider': rc_res['provider'],
                'verification_reference_id': rc_res['ref_id'],
                'verified_data': rc_res,
                'expires_at': parse_date(str(rc_res['rc_expiry'])) if rc_res.get('rc_expiry') else None,
            }
        )

    return Response({
        'success': True,
        'provider': rc_res['provider'],
        'registrationNumber': rc_res['registration_number'],
        'ownerName': rc_res['owner_name'],
        'make': rc_res['make'],
        'model': rc_res['model'],
        'fuelType': rc_res['fuel_type'],
        'vehicleClass': rc_res['vehicle_class'],
        'rcExpiry': rc_res['rc_expiry'],
        'insuranceExpiry': rc_res['insurance_expiry'],
        'pucExpiry': rc_res['puc_expiry'],
        'isCommercial': rc_res['is_commercial'],
        'message': 'Vehicle RC verified successfully.',
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def kyc_verify_dl(request):
    """Verify Driving License via Sarathi provider."""
    user = _get_or_init_kyc_user(request)
    if not user:
        return Response({'success': False, 'message': 'Authentication required.'}, status=status.HTTP_401_UNAUTHORIZED)

    license_number = str(request.data.get('license_number', '')).strip()
    dob = str(request.data.get('date_of_birth', '')).strip()

    try:
        dl_res = verify_driving_license(license_number, dob=dob, fallback_name=user.full_name or 'Tazki Driver')
    except KycProviderError as exc:
        return Response({'success': False, 'message': str(exc)}, status=status.HTTP_400_BAD_REQUEST)

    profile = getattr(user, 'driver_profile', None)
    if profile:
        profile.license_number = dl_res['license_number']
        profile.is_dl_verified = True
        if dob and parse_date(dob):
            profile.date_of_birth = parse_date(dob)
        profile.save()

        DriverDocument.objects.update_or_create(
            driver=profile,
            document_type=DocumentType.DRIVING_LICENSE,
            is_current=True,
            defaults={
                'document_number': dl_res['license_number'],
                'file_url': 'https://parivahan.gov.in/sarathi',
                'review_status': ApprovalStatus.APPROVED,
                'reviewed_at': timezone.now(),
                'verification_provider': dl_res['provider'],
                'verification_reference_id': dl_res['ref_id'],
                'verified_data': dl_res,
                'expires_at': parse_date(str(dl_res['valid_upto'])) if dl_res.get('valid_upto') else None,
            }
        )

    return Response({
        'success': True,
        'provider': dl_res['provider'],
        'licenseNumber': dl_res['license_number'],
        'holderName': dl_res['holder_name'],
        'validUpto': dl_res['valid_upto'],
        'vehicleClasses': dl_res['vehicle_classes'],
        'message': 'Driving License verified successfully.',
    }, status=status.HTTP_200_OK)


@api_view(['GET'])
def admin_driver_kyc_list(request):
    """
    Admin Manual Review Dashboard endpoint: lists all drivers with Aadhaar, DL, RC,
    ownership type, 7-day buffer status, and document statuses.
    """
    admin_user = get_request_admin(request)
    if not admin_user:
        return Response({'error': 'Admin privileges required'}, status=status.HTTP_403_FORBIDDEN)

    all_qs = DriverProfile.objects.all()
    summary = {
        'total': all_qs.count(),
        'pending': all_qs.filter(approval_status=ApprovalStatus.PENDING).count(),
        'approved': all_qs.filter(approval_status=ApprovalStatus.APPROVED).count(),
        'rejected': all_qs.filter(approval_status=ApprovalStatus.REJECTED).count(),
    }

    qs = DriverProfile.objects.select_related('user').prefetch_related('vehicles', 'vehicles__category', 'documents').all()

    flagged_only = str(request.query_params.get('flagged', '')).lower() in ('true', '1', 'yes')
    status_filter = str(request.query_params.get('status', '')).upper()

    if flagged_only:
        qs = qs.filter(needs_manual_review=True)
    if status_filter in (ApprovalStatus.PENDING, ApprovalStatus.APPROVED, ApprovalStatus.REJECTED):
        qs = qs.filter(approval_status=status_filter)

    items = []
    for p in qs:
        veh = p.vehicles.filter(is_active=True).first()
        docs = p.documents.filter(is_current=True)
        items.append({
            'driverId': str(p.id),
            'userId': str(p.user.id),
            'name': p.user.full_name or 'Driver Partner',
            'phone': p.user.mobile_number,
            'email': p.user.email or '',
            'dateOfBirth': p.date_of_birth.isoformat() if p.date_of_birth else '',
            'aadhaarMasked': f"XXXX-XXXX-{p.aadhaar_last4}" if p.aadhaar_last4 else 'Not Submitted',
            'isAadhaarVerified': p.is_aadhaar_verified,
            'licenseNumber': p.license_number,
            'isDlVerified': p.is_dl_verified,
            'approvalStatus': p.approval_status,
            'needsManualReview': p.needs_manual_review,
            'reviewFlagReason': p.review_flag_reason,
            'scheduledApprovalAt': p.scheduled_approval_at.isoformat() if p.scheduled_approval_at else None,
            'kycRejectionReason': p.kyc_rejection_reason,
            'approvedAt': p.approved_at.isoformat() if p.approved_at else None,
            'createdAt': p.created_at.isoformat(),
            'bankDetails': {
                'accountHolderName': p.bank_account_holder_name,
                'accountNumber': p.bank_account_number,
                'ifsc': p.bank_ifsc,
            },
            'vehicle': {
                'plate': veh.registration_number,
                'make': veh.make,
                'model': veh.model,
                'year': veh.manufacture_year,
                'color': veh.color,
                'category': veh.category.name if veh.category else '',
                'capacity': veh.capacity,
                'ownershipType': veh.ownership_type,
                'isRcVerified': veh.is_rc_verified,
                'rcOwnerName': veh.rc_owner_name,
            } if veh else None,
            'documents': [
                {
                    'id': str(d.id),
                    'type': d.document_type,
                    'title': d.get_document_type_display(),
                    'number': d.document_number,
                    'fileUrl': d.file_url,
                    'status': d.review_status,
                    'rejectionReason': d.rejection_reason,
                    'provider': d.verification_provider or 'ADMIN_MANUAL',
                    'createdAt': d.created_at.isoformat(),
                }
                for d in docs
            ],
        })

    return Response({
        'provider': 'ADMIN_MANUAL',
        'summary': summary,
        'count': len(items),
        'drivers': items,
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def admin_review_driver_kyc(request, driver_id):
    """
    Admin Manual Review action: APPROVE or REJECT a driver profile directly.
    """
    admin_user = get_request_admin(request)
    if not admin_user:
        return Response({'error': 'Admin privileges required'}, status=status.HTTP_403_FORBIDDEN)

    profile = DriverProfile.objects.filter(id=driver_id).first()
    if not profile:
        return Response({'error': 'Driver profile not found'}, status=status.HTTP_404_NOT_FOUND)

    action = str(request.data.get('action', 'APPROVE')).upper()
    reason = str(request.data.get('reason', '')).strip()

    if action == 'APPROVE':
        now = timezone.now()
        profile.approval_status = ApprovalStatus.APPROVED
        profile.approved_by = admin_user
        profile.approved_at = now
        profile.is_aadhaar_verified = bool(profile.aadhaar_last4)
        profile.is_dl_verified = bool(profile.license_number)
        profile.needs_manual_review = False
        profile.scheduled_approval_at = None
        profile.review_flag_reason = ""
        profile.kyc_rejection_reason = ""
        profile.save(update_fields=[
            'approval_status', 'approved_by', 'approved_at',
            'is_aadhaar_verified', 'is_dl_verified', 'needs_manual_review',
            'scheduled_approval_at', 'review_flag_reason', 'kyc_rejection_reason', 'updated_at'
        ])
        profile.documents.filter(is_current=True).update(
            review_status=ApprovalStatus.APPROVED,
            reviewed_by=admin_user,
            reviewed_at=now,
            rejection_reason='',
        )
        profile.vehicles.filter(is_active=True).update(is_rc_verified=True)
        notify_user(
            profile.user,
            title="Driver Account Approved!",
            body="Your driver verification request has been approved by Admin. You can now go online and accept rides.",
            data={'type': 'DRIVER_APPROVED'},
        )
        return Response({
            'success': True,
            'approvalStatus': profile.approval_status,
            'message': f"Driver {profile.user.full_name or profile.user.mobile_number} approved.",
        }, status=status.HTTP_200_OK)

    now = timezone.now()
    rej_reason = reason or 'Rejected during admin manual KYC review.'
    profile.approval_status = ApprovalStatus.REJECTED
    profile.is_online = False
    profile.needs_manual_review = False
    profile.scheduled_approval_at = None
    profile.kyc_rejection_reason = rej_reason
    profile.save(update_fields=[
        'approval_status', 'is_online', 'needs_manual_review',
        'scheduled_approval_at', 'kyc_rejection_reason', 'updated_at'
    ])
    profile.documents.filter(is_current=True, review_status=ApprovalStatus.PENDING).update(
        review_status=ApprovalStatus.REJECTED,
        reviewed_by=admin_user,
        reviewed_at=now,
        rejection_reason=rej_reason,
    )
    notify_user(
        profile.user,
        title="Driver Verification Rejected",
        body=f"Your driver application was rejected: {rej_reason}",
        data={'type': 'DRIVER_REJECTED', 'reason': rej_reason},
    )
    return Response({
        'success': True,
        'approvalStatus': profile.approval_status,
        'message': f"Driver {profile.user.full_name or profile.user.mobile_number} rejected.",
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def cloudinary_upload_signature(request):
    """
    Generate a short-lived Cloudinary signed-upload signature so the mobile/web app
    can upload KYC documents and avatars directly without exposing CLOUDINARY_API_SECRET.
    """
    import hashlib
    import os
    import time

    cloud_name = os.environ.get('CLOUDINARY_CLOUD_NAME', '').strip()
    api_key = os.environ.get('CLOUDINARY_API_KEY', '').strip()
    api_secret = os.environ.get('CLOUDINARY_API_SECRET', '').strip()

    if not cloud_name or not api_key or not api_secret:
        return Response(
            {
                'success': False,
                'error': 'Cloudinary credentials are not configured on the server.',
            },
            status=status.HTTP_503_SERVICE_UNAVAILABLE,
        )

    raw_folder = str(request.data.get('folder') or 'keralago/uploads').strip()
    folder = raw_folder if raw_folder.startswith('keralago/') else f'keralago/{raw_folder.lstrip("/")}'
    timestamp = int(time.time())

    # Cloudinary requires alphabetical parameter ordering before appending api_secret
    params_to_sign = f'folder={folder}&timestamp={timestamp}{api_secret}'
    signature = hashlib.sha1(params_to_sign.encode('utf-8')).hexdigest()

    return Response(
        {
            'success': True,
            'cloudName': cloud_name,
            'apiKey': api_key,
            'timestamp': timestamp,
            'signature': signature,
            'folder': folder,
        },
        status=status.HTTP_200_OK,
    )


@api_view(['GET'])
def admin_complaints_grouped(request):
    """
    Admin Complaints Dashboard: returns all ride-related customer reports
    grouped by the reported driver account so admins can suspend or deactivate
    repeat offenders in one action.
    """
    admin_user = get_request_admin(request)
    if not admin_user:
        return Response({'error': 'Admin privileges required'}, status=status.HTTP_403_FORBIDDEN)

    tickets_qs = (
        SupportTicket.objects.filter(ride__isnull=False, ride__driver__isnull=False)
        .select_related('user', 'ride', 'ride__driver', 'ride__driver__driver_profile')
        .order_by('-created_at')
    )

    grouped = {}
    for t in tickets_qs:
        drv_user = t.ride.driver
        drv_key = str(drv_user.id)
        dp = getattr(drv_user, 'driver_profile', None)
        if drv_key not in grouped:
            if not drv_user.is_active:
                acct_status = 'DEACTIVATED'
            elif dp and dp.approval_status == ApprovalStatus.REJECTED:
                acct_status = 'SUSPENDED'
            else:
                acct_status = 'ACTIVE'

            grouped[drv_key] = {
                'driverUserId': drv_key,
                'driverId': str(dp.id) if dp else drv_key,
                'driverName': drv_user.full_name or 'Driver Partner',
                'driverPhone': drv_user.mobile_number or '',
                'driverEmail': drv_user.email or '',
                'driverAvatar': _user_avatar_url(drv_user),
                'licenseNumber': dp.license_number if dp else '',
                'isActive': drv_user.is_active,
                'isOnline': dp.is_online if dp else False,
                'approvalStatus': dp.approval_status if dp else ApprovalStatus.PENDING,
                'accountStatus': acct_status,
                'rejectionReason': (dp.kyc_rejection_reason or '') if dp else '',
                'totalReports': 0,
                'openReports': 0,
                'complaints': [],
            }

        entry = grouped[drv_key]
        entry['totalReports'] += 1
        if t.status in (TicketStatus.OPEN, TicketStatus.IN_PROGRESS):
            entry['openReports'] += 1
        entry['complaints'].append({
            'dbId': str(t.id),
            'ticketId': f"TICK-{str(t.id)[:6].upper()}",
            'rideId': f"KL-TRIP-{str(t.ride.id)[:6].upper()}",
            'rideDbId': str(t.ride.id),
            'category': t.category,
            'subject': t.subject,
            'description': t.description,
            'status': t.status,
            'reporterName': t.user.full_name or 'Passenger',
            'reporterPhone': t.user.mobile_number or '',
            'createdAt': t.created_at.isoformat(),
        })

    accounts = list(grouped.values())
    accounts.sort(key=lambda item: (item['openReports'], item['totalReports']), reverse=True)

    return Response({
        'summary': {
            'totalAccounts': len(accounts),
            'totalComplaints': sum(a['totalReports'] for a in accounts),
            'openComplaints': sum(a['openReports'] for a in accounts),
            'suspendedAccounts': sum(1 for a in accounts if a['accountStatus'] == 'SUSPENDED'),
            'deactivatedAccounts': sum(1 for a in accounts if a['accountStatus'] == 'DEACTIVATED'),
        },
        'accounts': accounts,
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
def admin_driver_account_action(request, driver_id):
    """
    Admin action to SUSPEND, DEACTIVATE, or REACTIVATE a reported driver account.
    Body: { "action": "SUSPEND" | "DEACTIVATE" | "REACTIVATE", "reason": "..." }
    """
    admin_user = get_request_admin(request)
    if not admin_user:
        return Response({'error': 'Admin privileges required'}, status=status.HTTP_403_FORBIDDEN)

    action = str(request.data.get('action') or '').strip().upper()
    if action not in ('SUSPEND', 'DEACTIVATE', 'REACTIVATE'):
        return Response({'error': 'action must be SUSPEND, DEACTIVATE, or REACTIVATE'}, status=status.HTTP_400_BAD_REQUEST)

    reason = str(request.data.get('reason') or '').strip()

    dp = DriverProfile.objects.filter(id=driver_id).select_related('user').first()
    if not dp:
        dp = DriverProfile.objects.filter(user_id=driver_id).select_related('user').first()
    if not dp:
        return Response({'error': 'Driver account not found'}, status=status.HTTP_404_NOT_FOUND)

    drv_user = dp.user

    if action == 'SUSPEND':
        dp.is_online = False
        dp.online_since = None
        dp.approval_status = ApprovalStatus.REJECTED
        dp.kyc_rejection_reason = reason or 'Account suspended by Admin due to customer complaints.'
        dp.save(update_fields=['is_online', 'online_since', 'approval_status', 'kyc_rejection_reason', 'updated_at'])
        if not drv_user.is_active:
            drv_user.is_active = True
            drv_user.save(update_fields=['is_active'])
        SupportTicket.objects.filter(
            ride__driver=drv_user,
            status__in=[TicketStatus.OPEN, TicketStatus.IN_PROGRESS],
        ).update(status=TicketStatus.RESOLVED, assigned_admin=admin_user, resolved_at=timezone.now())
        notify_user(
            drv_user,
            title='Driver Account Suspended',
            body=dp.kyc_rejection_reason,
            data={'type': 'ACCOUNT_STATUS_CHANGED', 'accountStatus': 'SUSPENDED'},
        )
        new_status = 'SUSPENDED'
    elif action == 'DEACTIVATE':
        dp.is_online = False
        dp.online_since = None
        dp.approval_status = ApprovalStatus.REJECTED
        dp.kyc_rejection_reason = reason or 'Account permanently deactivated by Admin due to policy violations.'
        dp.save(update_fields=['is_online', 'online_since', 'approval_status', 'kyc_rejection_reason', 'updated_at'])
        drv_user.is_active = False
        drv_user.save(update_fields=['is_active'])
        SupportTicket.objects.filter(
            ride__driver=drv_user,
            status__in=[TicketStatus.OPEN, TicketStatus.IN_PROGRESS],
        ).update(status=TicketStatus.CLOSED, assigned_admin=admin_user, resolved_at=timezone.now())
        notify_user(
            drv_user,
            title='Driver Account Deactivated',
            body=dp.kyc_rejection_reason,
            data={'type': 'ACCOUNT_STATUS_CHANGED', 'accountStatus': 'DEACTIVATED'},
        )
        new_status = 'DEACTIVATED'
    else:
        drv_user.is_active = True
        drv_user.save(update_fields=['is_active'])
        dp.approval_status = ApprovalStatus.APPROVED
        dp.kyc_rejection_reason = ''
        dp.save(update_fields=['approval_status', 'kyc_rejection_reason', 'updated_at'])
        notify_user(
            drv_user,
            title='Driver Account Reactivated',
            body='Your Tazki driver account is active again. You can now go online.',
            data={'type': 'ACCOUNT_STATUS_CHANGED', 'accountStatus': 'ACTIVE'},
        )
        new_status = 'ACTIVE'

    return Response({
        'success': True,
        'driverId': str(dp.id),
        'driverUserId': str(drv_user.id),
        'accountStatus': new_status,
        'reason': dp.kyc_rejection_reason,
        'message': f'Driver account {new_status.lower()} successfully.',
    }, status=status.HTTP_200_OK)
