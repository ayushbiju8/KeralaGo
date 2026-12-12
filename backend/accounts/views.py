import os
import uuid
import random
import requests
from datetime import timedelta
from django.utils import timezone
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response
from rest_framework import status

from .models import User, UserProfile, OTPChallenge, UserRole, OTPPurpose
from .serializers import (
    UserSerializer,
    SendOTPSerializer,
    VerifyOTPSerializer,
    GoogleAuthSerializer,
    UpdateProfileSerializer,
)
from .authentication import generate_jwt_token
from .services.email_service import send_email_otp


def normalize_mobile(raw_number: str) -> str:
    cleaned = raw_number.strip().replace(" ", "").replace("-", "")
    if cleaned.startswith("+91"):
        return cleaned
    if cleaned.startswith("91") and len(cleaned) == 12:
        return f"+{cleaned}"
    if len(cleaned) == 10:
        return f"+91{cleaned}"
    return cleaned


MOCK_ACCOUNTS = {
    '+919999999999': {
        'full_name': 'Ayush Biju (Demo Rider)',
        'role': UserRole.USER,
        'gender': 'FEMALE',
    },
    '+919800000002': {
        'full_name': 'Ananya Menon (Pink Cab)',
        'role': UserRole.USER,
        'gender': 'FEMALE',
    },
    '+919800000001': {
        'full_name': 'Rohan Verma (Male Rider)',
        'role': UserRole.USER,
        'gender': 'MALE',
    },
    '+919999999996': {
        'full_name': 'Vijayan K. (Demo Driver)',
        'role': UserRole.DRIVER,
        'gender': 'MALE',
    },
    '+919999900000': {
        'full_name': 'Admin Ops',
        'role': UserRole.ADMIN,
        'gender': 'MALE',
    },
    '+919447198765': {
        'full_name': 'Suresh Pillai',
        'role': UserRole.DRIVER,
        'gender': 'MALE',
    },
    '+919847012345': {
        'full_name': 'Arun Kumar',
        'role': UserRole.USER,
        'gender': 'FEMALE',
    },
}


def is_mock_mobile(mobile: str) -> bool:
    cleaned = normalize_mobile(mobile)
    return (
        cleaned in MOCK_ACCOUNTS
        or '9999999999' in cleaned
        or cleaned.startswith('+91980000000')
        or cleaned.startswith('+9199999000')
        or cleaned.endswith('9999999999')
    )


def _apply_configured_admin_role(user):
    """Promote user to ADMIN if their email is listed in ADMIN_EMAILS env var."""
    raw = os.getenv('ADMIN_EMAILS', '')
    admin_emails = {e.strip().lower() for e in raw.split(',') if e.strip()}
    if user and user.email and user.email.strip().lower() in admin_emails:
        if user.role != UserRole.ADMIN or not user.is_staff or not user.is_superuser:
            user.role = UserRole.ADMIN
            user.is_staff = True
            user.is_superuser = True
            user.save(update_fields=['role', 'is_staff', 'is_superuser', 'updated_at'])


@api_view(['POST'])
@permission_classes([AllowAny])
def send_otp(request):
    """
    Sends email OTP challenge for LOGIN or REGISTER via Gmail SMTP.
    """
    serializer = SendOTPSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

    data = serializer.validated_data
    mode = data.get('mode', 'LOGIN')
    raw_email = data['email'].strip().lower()
    requested_role = data.get('role', UserRole.USER)
    full_name = data.get('full_name', '').strip()
    expires_at = timezone.now() + timedelta(minutes=10)

    existing_user = User.objects.filter(email=raw_email).first()

    # Rate limiting: maximum 3 OTP requests per 10 minutes
    cutoff_time = timezone.now() - timedelta(minutes=10)
    recent_requests = OTPChallenge.objects.filter(email=raw_email, created_at__gte=cutoff_time).count()
    if recent_requests >= 3:
        return Response({
            'success': False,
            'message': 'Rate limit exceeded: You have requested too many OTPs. Please wait 10 minutes before requesting a new code.'
        }, status=status.HTTP_429_TOO_MANY_REQUESTS)

    if mode == 'LOGIN':
        if not existing_user:
            return Response({
                'success': False,
                'message': f"No account found with {raw_email}. Please switch to the Register tab to create an account."
            }, status=status.HTTP_404_NOT_FOUND)
    elif mode == 'REGISTER':
        if existing_user:
            return Response({
                'success': False,
                'message': f"An account already exists with {raw_email}. Please switch to the Sign In tab."
            }, status=status.HTTP_400_BAD_REQUEST)
        if not full_name:
            return Response({
                'success': False,
                'message': "Full Name is required to register a new account."
            }, status=status.HTTP_400_BAD_REQUEST)

    otp_code = str(random.randint(1000, 9999))
    challenge = OTPChallenge.objects.create(
        email=raw_email,
        purpose=OTPPurpose.LOGIN if mode == 'LOGIN' else OTPPurpose.REGISTRATION,
        expires_at=expires_at,
    )
    challenge.set_code(otp_code)
    challenge.save()

    recipient_name = full_name or (existing_user.full_name if existing_user else "Traveler")
    email_res = send_email_otp(recipient_email=raw_email, otp_code=otp_code, user_name=recipient_name)

    if not email_res.get('success'):
        return Response({
            'success': False,
            'message': email_res.get('message', 'Failed to dispatch verification email.')
        }, status=status.HTTP_500_INTERNAL_SERVER_ERROR)

    return Response({
        'success': True,
        'channel': 'EMAIL',
        'message': f"Verification code sent to {raw_email}. Please check your inbox.",
        'identifier': raw_email,
        'email': raw_email,
        'mode': mode,
        'user_exists': existing_user is not None,
        'role': existing_user.role if existing_user else requested_role,
        'full_name': existing_user.full_name if existing_user else full_name,
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
@permission_classes([AllowAny])
def verify_otp(request):
    """
    Verifies Email OTP code and signs JWT bearer token.
    """
    serializer = VerifyOTPSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

    data = serializer.validated_data
    mode = data.get('mode', 'LOGIN')
    raw_email = data['email'].strip().lower()
    otp = data['otp'].strip()
    role = data.get('role', UserRole.USER)
    full_name = data.get('full_name', '').strip()

    challenge = OTPChallenge.objects.filter(
        email=raw_email,
        consumed_at__isnull=True,
        expires_at__gte=timezone.now()
    ).order_by('-created_at').first()

    if not (challenge and challenge.verify_code(otp)):
        return Response({
            'success': False,
            'message': 'Invalid or expired verification code. Please enter the correct code received.',
        }, status=status.HTTP_400_BAD_REQUEST)

    challenge.consumed_at = timezone.now()
    challenge.save(update_fields=['consumed_at', 'updated_at'])

    user = User.objects.filter(email=raw_email).first()
    if mode == 'REGISTER':
        if user:
            return Response({'success': False, 'message': 'Account already registered with this email.'}, status=status.HTTP_400_BAD_REQUEST)
        user = User.objects.create(
            email=raw_email,
            full_name=full_name or raw_email.split('@')[0].capitalize(),
            role=role or UserRole.USER,
            is_active=True,
        )
    elif mode == 'LOGIN':
        if not user:
            return Response({'success': False, 'message': 'No account exists with this email. Please register first.'}, status=status.HTTP_404_NOT_FOUND)

    _apply_configured_admin_role(user)
    UserProfile.objects.get_or_create(
        user=user,
        defaults={
            'default_payment_method': 'UPI',
            'profile_photo': 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=150&q=80',
            'is_customer_enabled': (user.role == UserRole.USER),
        }
    )

    jwt_token = generate_jwt_token(user)
    return Response({
        'success': True,
        'token': jwt_token,
        'token_type': 'Bearer',
        'mode': mode,
        'user': format_user_payload(user)
    }, status=status.HTTP_200_OK)


@api_view(['POST'])
@permission_classes([AllowAny])
def google_auth(request):
    """
    Sign in with Google: POST /api/auth/google/
    Verifies a Google id_token or access_token with Google OAuth2 APIs
    and signs a KeralaGo JWT bearer token.
    """
    serializer = GoogleAuthSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)

    id_token = (serializer.validated_data.get('id_token') or '').strip()
    access_token = (serializer.validated_data.get('access_token') or '').strip()
    requested_role = serializer.validated_data.get('role', UserRole.USER)

    google_info = None
    try:
        if id_token:
            resp = requests.get(
                'https://oauth2.googleapis.com/tokeninfo',
                params={'id_token': id_token},
                timeout=10,
            )
            if resp.status_code == 200:
                google_info = resp.json()
                configured_cid = os.getenv('GOOGLE_CLIENT_ID', '').strip()
                if configured_cid and google_info.get('aud') != configured_cid:
                    return Response({
                        'success': False,
                        'message': 'Google token audience mismatch.',
                    }, status=status.HTTP_401_UNAUTHORIZED)
        elif access_token:
            resp = requests.get(
                'https://www.googleapis.com/oauth2/v3/userinfo',
                headers={'Authorization': f'Bearer {access_token}'},
                timeout=10,
            )
            if resp.status_code == 200:
                google_info = resp.json()
    except requests.RequestException as exc:
        return Response({
            'success': False,
            'message': f'Failed to reach Google verification service: {exc}',
        }, status=status.HTTP_502_BAD_GATEWAY)

    if not google_info or not google_info.get('email'):
        return Response({
            'success': False,
            'message': 'Invalid or expired Google token.',
        }, status=status.HTTP_401_UNAUTHORIZED)

    email_verified = str(google_info.get('email_verified', 'true')).lower() in ('true', '1')
    if not email_verified:
        return Response({
            'success': False,
            'message': 'Google email address is not verified.',
        }, status=status.HTTP_403_FORBIDDEN)

    email = google_info['email'].strip().lower()
    full_name = (google_info.get('name') or email.split('@')[0].capitalize()).strip()
    picture = (google_info.get('picture') or '').strip()

    user = User.objects.filter(email=email).first()
    if not user:
        user = User.objects.create(
            email=email,
            full_name=full_name,
            role=requested_role or UserRole.USER,
            is_active=True,
        )
    elif not user.full_name and full_name:
        user.full_name = full_name
        user.save(update_fields=['full_name', 'updated_at'])

    if not user.is_active:
        return Response({
            'success': False,
            'message': 'Account is inactive. Please contact support.',
        }, status=status.HTTP_403_FORBIDDEN)

    _apply_configured_admin_role(user)
    profile, _ = UserProfile.objects.get_or_create(
        user=user,
        defaults={
            'default_payment_method': 'UPI',
            'profile_photo': picture or 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=150&q=80',
            'is_customer_enabled': (user.role == UserRole.USER),
        }
    )
    if picture and profile.profile_photo != picture:
        profile.profile_photo = picture
        profile.save(update_fields=['profile_photo', 'updated_at'])

    jwt_token = generate_jwt_token(user)
    return Response({
        'success': True,
        'token': jwt_token,
        'token_type': 'Bearer',
        'provider': 'GOOGLE',
        'user': format_user_payload(user),
    }, status=status.HTTP_200_OK)


@api_view(['GET', 'PATCH'])
@permission_classes([AllowAny])
def user_profile(request):
    """
    GET: Retrieve authenticated user profile (via JWT token or query params).
    PATCH: Update user full_name, email, and preferences in DB.
    """
    # 1. Check if authenticated via JWT Bearer Token
    user = request.user if getattr(request, 'user', None) and request.user.is_authenticated else None

    # 2. Fallback to query params or body
    if not user:
        mobile = request.query_params.get('mobile_number') or request.data.get('mobile_number')
        email = request.query_params.get('email') or request.data.get('email')
        user_id = request.query_params.get('user_id') or request.data.get('user_id')

        if user_id:
            try:
                user = User.objects.filter(id=uuid.UUID(str(user_id))).first()
            except (ValueError, TypeError):
                pass
        if not user and email:
            user = User.objects.filter(email=email.strip().lower()).first()
        if not user and mobile:
            user = User.objects.filter(mobile_number=normalize_mobile(mobile)).first()

    if not user:
        # Fallback to customer for demo
        user = User.objects.filter(role=UserRole.USER).first()

    if not user:
        return Response({'detail': 'User not found.'}, status=status.HTTP_404_NOT_FOUND)

    if request.method == 'PATCH':
        serializer = UpdateProfileSerializer(data=request.data)
        if serializer.is_valid():
            if serializer.validated_data.get('full_name'):
                user.full_name = serializer.validated_data['full_name'].strip()
            if serializer.validated_data.get('email'):
                user.email = serializer.validated_data['email'].strip().lower()
            user.save(update_fields=['full_name', 'email', 'updated_at'])

            if hasattr(user, 'profile'):
                profile_updates = []
                if serializer.validated_data.get('default_payment_method'):
                    user.profile.default_payment_method = serializer.validated_data['default_payment_method']
                    profile_updates.append('default_payment_method')
                if serializer.validated_data.get('gender'):
                    user.profile.gender = serializer.validated_data['gender'].strip().upper()
                    profile_updates.append('gender')
                if profile_updates:
                    profile_updates.append('updated_at')
                    user.profile.save(update_fields=profile_updates)

    return Response(format_user_payload(user), status=status.HTTP_200_OK)


def format_user_payload(user):
    from django.db import models
    from support.models import Review
    from rides.models import Ride

    profile_photo = None
    default_pm = 'UPI'
    gender = None
    ride_pin = None
    if hasattr(user, 'profile'):
        profile_photo = user.profile.profile_photo
        default_pm = user.profile.default_payment_method or 'UPI'
        gender = user.profile.gender
        ride_pin = user.profile.ensure_ride_pin()
    else:
        from .models import UserProfile
        profile, _ = UserProfile.objects.get_or_create(user=user)
        ride_pin = profile.ensure_ride_pin()

    # Compute real rating from reviews
    revs = Review.objects.filter(reviewee=user)
    avg_r = revs.aggregate(models.Avg('rating'))['rating__avg']
    real_rating = round(float(avg_r), 1) if avg_r else None

    # Compute real total rides
    has_dp = hasattr(user, 'driver_profile')
    if user.role == UserRole.DRIVER:
        real_total_rides = Ride.objects.filter(driver=user).count()
        is_online = user.driver_profile.is_online if has_dp else False
    else:
        real_total_rides = Ride.objects.filter(customer=user).count()
        is_online = user.driver_profile.is_online if has_dp else None

    return {
        'id': str(user.id),
        'name': user.full_name or 'Tazki User',
        'phone': user.mobile_number,
        'email': user.email or '',
        'role': user.role,
        'avatar': profile_photo,
        'isOnline': is_online,
        'rating': real_rating,
        'totalRides': real_total_rides,
        'defaultPaymentMethod': default_pm,
        'gender': gender,
        'ridePin': ride_pin,
        'is_driver': user.is_driver,
        'is_customer': user.is_customer,
    }


@api_view(['POST'])
@permission_classes([AllowAny])
def register_user(request):
    """
    Direct User Registration endpoint (Email only): POST /api/auth/register/
    """
    full_name = request.data.get('full_name', '').strip()
    email = request.data.get('email', '').strip().lower()
    req_role = request.data.get('role', UserRole.USER)
    role = UserRole.DRIVER if req_role == 'DRIVER' else (UserRole.ADMIN if req_role == 'ADMIN' else UserRole.USER)

    if not full_name:
        return Response({
            'success': False,
            'message': 'Full name is required to register.'
        }, status=status.HTTP_400_BAD_REQUEST)

    if not email:
        return Response({
            'success': False,
            'message': 'Email address is required to register.'
        }, status=status.HTTP_400_BAD_REQUEST)

    if User.objects.filter(email=email).exists():
        return Response({
            'success': False,
            'message': f'An account with email {email} already exists. Please login instead.'
        }, status=status.HTTP_400_BAD_REQUEST)

    user = User.objects.create(
        full_name=full_name,
        mobile_number=None,
        email=email,
        role=role,
        is_active=True,
    )
    if request.data.get('password'):
        user.set_password(request.data['password'])
        user.save()

    _apply_configured_admin_role(user)
    UserProfile.objects.get_or_create(
        user=user,
        defaults={'is_customer_enabled': (user.role == UserRole.USER)},
    )

    token = generate_jwt_token(user)
    return Response({
        'success': True,
        'message': 'Account registered successfully.',
        'token': token,
        'token_type': 'Bearer',
        'user': format_user_payload(user)
    }, status=status.HTTP_201_CREATED)


@api_view(['POST'])
@permission_classes([AllowAny])
def login_user(request):
    """
    Direct User Login endpoint (Email only): POST /api/auth/login/
    """
    email = request.data.get('email', '').strip().lower()
    if not email:
        return Response({
            'success': False,
            'message': 'Email address is required to sign in.'
        }, status=status.HTTP_400_BAD_REQUEST)

    user = User.objects.filter(email=email).first()

    if not user:
        return Response({
            'success': False,
            'message': 'Account not found. Please register first.'
        }, status=status.HTTP_404_NOT_FOUND)

    if not user.is_active:
        return Response({
            'success': False,
            'message': 'Account is inactive. Please contact support.'
        }, status=status.HTTP_403_FORBIDDEN)

    token = generate_jwt_token(user)
    return Response({
        'success': True,
        'message': 'Logged in successfully.',
        'token': token,
        'token_type': 'Bearer',
        'user': format_user_payload(user)
    }, status=status.HTTP_200_OK)


@api_view(['DELETE'])
@permission_classes([IsAuthenticated])
def delete_account(request):
    """
    Google Play Store compliant in-app account deletion.
    Anonymizes user PII, deactivates account, and clears tokens/saved places
    while preserving ride ledger integrity.
    """
    from django.db import transaction, models
    from rides.models import Ride, RideStatus

    user = request.user
    in_flight = Ride.objects.filter(
        models.Q(customer=user) | models.Q(driver=user),
        status__in=[RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS],
    ).exists()
    if in_flight:
        return Response(
            {
                'success': False,
                'message': 'Please complete or cancel your active ride before deleting your account.',
            },
            status=status.HTTP_409_CONFLICT,
        )

    with transaction.atomic():
        user.full_name = 'Deleted User'
        user.email = None
        user.mobile_number = f"del_{str(user.id).replace('-', '')[:12]}"
        user.is_active = False
        user.set_unusable_password()
        user.save()

        if hasattr(user, 'profile'):
            p = user.profile
            p.profile_photo = None
            p.push_token = None
            p.ride_pin = ''
            p.is_customer_enabled = False
            p.save()

        if hasattr(user, 'driver_profile'):
            dp = user.driver_profile
            dp.is_online = False
            dp.save(update_fields=['is_online', 'updated_at'])

        user.saved_locations.all().delete()
        user.emergency_contacts.all().delete()

    return Response(
        {'success': True, 'message': 'Your account and personal data have been deleted.'},
        status=status.HTTP_200_OK,
    )


