import os
import uuid
import secrets
import requests
from datetime import timedelta
from django.utils import timezone
from django.db import transaction, IntegrityError
from django.core.validators import validate_email
from django.core.exceptions import ValidationError
from django.conf import settings
from rest_framework.decorators import api_view, permission_classes, authentication_classes
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response
from rest_framework import status

from .models import User, UserProfile, OTPChallenge, UserRole, OTPPurpose, AuthSession, RideShareGrant, GoogleLoginChallenge
from .serializers import (
    UserSerializer,
    SendOTPSerializer,
    VerifyOTPSerializer,
    GoogleAuthSerializer,
    UpdateProfileSerializer,
)
from .authentication import issue_session, rotate_refresh_token, revoke_session, revoke_refresh_token, JWTAuthentication, digest_secret
from .throttling import consume_limit, address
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


def _error(message, code=status.HTTP_400_BAD_REQUEST):
    return Response({'success': False, 'message': message}, status=code)


def _public_role(role):
    return role if role in (UserRole.USER, UserRole.DRIVER) else UserRole.USER


def _valid_otp_request():
    return 'Invalid, expired or unavailable verification code. Please try again.'


def _find_email_user(email):
    # Legacy addresses were not consistently normalized. Fail closed when
    # there are multiple matches; an operator must resolve them first.
    matches = list(User.objects.filter(email__iexact=email)[:2])
    return matches[0] if len(matches) == 1 else None


def _no_cache(response):
    response['Cache-Control'] = 'no-store'
    return response


@api_view(['POST'])
@authentication_classes([])
@permission_classes([AllowAny])
def send_otp(request):
    serializer = SendOTPSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)
    data = serializer.validated_data
    mode = data['mode']
    email = data['email'].strip().lower()
    full_name = data.get('full_name', '').strip()
    requested_role = data['role']
    if mode == 'REGISTER' and (requested_role == UserRole.ADMIN or not full_name):
        return _error('Registration requires a name and customer or driver-applicant role.')
    if not consume_limit('otp-send-ip', address(request), 100, 10) or not consume_limit('otp-send-email', email, 3, 10):
        return _error('Please wait before requesting another code.', status.HTTP_429_TOO_MANY_REQUESTS)

    with transaction.atomic():
        # A newer challenge invalidates prior requests of the same purpose.
        purpose = OTPPurpose.LOGIN if mode == 'LOGIN' else OTPPurpose.REGISTRATION
        OTPChallenge.objects.filter(email=email, purpose=purpose, consumed_at__isnull=True).update(
            consumed_at=timezone.now())
        challenge = OTPChallenge(email=email, purpose=purpose,
                                 requested_role=requested_role, requested_name=full_name,
                                 expires_at=timezone.now() + timedelta(minutes=10))
        otp = f'{secrets.randbelow(1_000_000):06}'
        challenge.set_code(otp)
        challenge.save()

    # No account existence or name lookup before address ownership is proven.
    result = send_email_otp(recipient_email=email, otp_code=otp, user_name=full_name or 'Traveler')
    if not result.get('success'):
        OTPChallenge.objects.filter(pk=challenge.pk).update(consumed_at=timezone.now())
        return _error('Verification email could not be sent. Please try again later.', status.HTTP_503_SERVICE_UNAVAILABLE)
    return _no_cache(Response({
        'success': True, 'channel': 'EMAIL',
        'message': 'If this address can receive email, check your inbox for a code.',
        'challenge_id': str(challenge.pk), 'identifier': email, 'email': email, 'mode': mode,
    }))


@api_view(['POST'])
@authentication_classes([])
@permission_classes([AllowAny])
def verify_otp(request):
    serializer = VerifyOTPSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)
    data = serializer.validated_data
    email = data['email'].strip().lower()
    if not consume_limit('otp-verify-ip', address(request), 200, 10) or not consume_limit('otp-verify-email', email, 12, 10):
        return _error('Please wait before trying another code.', status.HTTP_429_TOO_MANY_REQUESTS)
    purpose = OTPPurpose.LOGIN if data['mode'] == 'LOGIN' else OTPPurpose.REGISTRATION
    with transaction.atomic():
        challenge = OTPChallenge.objects.select_for_update().filter(
            pk=data['challenge_id'], email=email, purpose=purpose,
        ).first()
        if (not challenge or OTPChallenge.objects.filter(
                email=email, purpose=purpose, created_at__gt=challenge.created_at).exists()
                or not challenge.verify_code(data['otp'])):
            return _error(_valid_otp_request())
        user = _find_email_user(email)
        if purpose == OTPPurpose.REGISTRATION:
            if challenge.requested_role == UserRole.ADMIN or User.objects.filter(email__iexact=email).exists():
                return _error(_valid_otp_request())
            try:
                with transaction.atomic():
                    user = User(email=email, full_name=challenge.requested_name,
                                role=_public_role(challenge.requested_role))
                    user.set_unusable_password()
                    user.save()
            except IntegrityError:
                # A concurrent registration is not an implicit login.
                return _error(_valid_otp_request())
        elif user is None:
            return _error(_valid_otp_request())
        if not user.is_active:
            return _error(_valid_otp_request())
        if user.role == UserRole.ADMIN:
            # Privileged account sign-in requires both separate staff provisioning
            # and a password in addition to proof of email possession.
            if not user.is_staff or not user.check_password(data.get('password', '')):
                return _error(_valid_otp_request())
        UserProfile.objects.get_or_create(user=user, defaults={
            'default_payment_method': 'UPI', 'is_customer_enabled': user.role == UserRole.USER,
        })
        return _no_cache(Response({
            'success': True, **issue_session(user), 'mode': data['mode'],
            'user': format_user_payload(user),
        }))


def _google_claims(id_token):
    allowed = {item.strip() for item in
               (os.getenv('GOOGLE_OAUTH_CLIENT_IDS') or os.getenv('GOOGLE_CLIENT_IDS') or os.getenv('GOOGLE_CLIENT_ID') or '').split(',')
               if item.strip()}
    if not allowed:
        return None
    try:
        # Google tokeninfo verifies the signature and returns claims. Never
        # use access-token userinfo as a substitute for audience-bound identity.
        resp = requests.get('https://oauth2.googleapis.com/tokeninfo',
                            params={'id_token': id_token}, timeout=10)
        if resp.status_code != 200:
            return None
        claims = resp.json()
        email = claims.get('email', '').strip().lower()
        validate_email(email)
        if (claims.get('aud') not in allowed
                or claims.get('iss') not in ('accounts.google.com', 'https://accounts.google.com')
                or str(claims.get('email_verified', '')).lower() != 'true'
                or int(claims.get('exp', 0)) <= int(timezone.now().timestamp())
                or not isinstance(claims.get('sub'), str)
                or not 1 <= len(claims['sub']) <= 255
                or (claims.get('azp') and claims.get('azp') not in allowed)):
            return None
        claims['email'] = email
        return claims
    except (requests.RequestException, ValueError, TypeError, AttributeError, ValidationError):
        return None


@api_view(['POST'])
@authentication_classes([])
@permission_classes([AllowAny])
def google_challenge(request):
    if not consume_limit('google-challenge-ip', address(request), 100, 10):
        return _error('Please wait before trying again.', status.HTTP_429_TOO_MANY_REQUESTS)
    nonce = secrets.token_urlsafe(32)
    GoogleLoginChallenge.objects.create(
        nonce_hash=digest_secret(nonce), expires_at=timezone.now() + timedelta(minutes=5))
    return _no_cache(Response({'nonce': nonce}, status=status.HTTP_201_CREATED))


@api_view(['POST'])
@permission_classes([AllowAny])
def google_auth(request):
    serializer = GoogleAuthSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)
    if not consume_limit('google-ip', address(request), 100, 10):
        return _error('Please wait before trying again.', status.HTTP_429_TOO_MANY_REQUESTS)
    claims = _google_claims(serializer.validated_data['id_token'])
    nonce = serializer.validated_data['nonce']
    if claims is None or claims.get('nonce') != nonce:
        return _error('Google sign-in could not be verified.', status.HTTP_401_UNAUTHORIZED)
    if serializer.validated_data.get('role') == UserRole.ADMIN:
        return _error('Staff must use password and email verification.', status.HTTP_403_FORBIDDEN)
    email, subject = claims['email'], claims['sub']
    full_name = str(claims.get('name') or email.split('@')[0])[:150].strip()
    actor = request.user if request.user.is_authenticated else None
    with transaction.atomic():
        proof = GoogleLoginChallenge.objects.select_for_update().filter(
            nonce_hash=digest_secret(nonce), expires_at__gt=timezone.now(), consumed_at__isnull=True,
        ).first()
        if proof is None:
            return _error('Google sign-in expired. Start again.', status.HTTP_401_UNAUTHORIZED)
        user = User.objects.select_for_update().filter(google_subject=subject).first()
        if user is not None:
            if (user.email or '').lower() != email or (actor and actor.pk != user.pk):
                return _error('Google account does not match the verified account.', status.HTTP_403_FORBIDDEN)
        else:
            existing = _find_email_user(email)
            if existing:
                # Explicit account link: proof of Google ownership is not
                # sufficient to silently attach to a legacy email account.
                # An already authenticated account may deliberately link.
                if not actor or actor.pk != existing.pk or existing.google_subject:
                    return Response({'success': False, 'link_required': True, 'message': 'Sign in with your email verification code to link Google.'}, status=status.HTTP_409_CONFLICT)
                user = User.objects.select_for_update().get(pk=existing.pk)
                if not user.is_active or user.role == UserRole.ADMIN or user.google_subject or (user.email or '').lower() != email:
                    return _error('Google account cannot be linked.', status.HTTP_409_CONFLICT)
                user.google_subject = subject
                try:
                    with transaction.atomic():
                        user.save(update_fields=['google_subject', 'updated_at'])
                except IntegrityError:
                    return _error('Google account cannot be linked.', status.HTTP_409_CONFLICT)
            else:
                if actor or User.objects.filter(email__iexact=email).exists():
                    return _error('Google account does not match the verified account.', status.HTTP_403_FORBIDDEN)
                try:
                    with transaction.atomic():
                        user = User(email=email, google_subject=subject, full_name=full_name,
                                    role=_public_role(serializer.validated_data.get('role')))
                        user.set_unusable_password()
                        user.save()
                except IntegrityError:
                    return Response({'success': False, 'link_required': True, 'message': 'Sign in with your email verification code to link Google.'}, status=status.HTTP_409_CONFLICT)
        if not user.is_active or user.role == UserRole.ADMIN:
            return _error('Google sign-in is unavailable for this account.', status.HTTP_403_FORBIDDEN)
        UserProfile.objects.get_or_create(user=user, defaults={
            'default_payment_method': 'UPI', 'is_customer_enabled': user.role == UserRole.USER,
        })
        proof.consumed_at = timezone.now()
        proof.save(update_fields=['consumed_at'])
        if actor:
            revoke_session(request.auth)
        return _no_cache(Response({
            'success': True, 'provider': 'GOOGLE', **issue_session(user),
            'user': format_user_payload(user),
        }))


@api_view(['POST'])
@authentication_classes([])
@permission_classes([AllowAny])
def refresh_session(request):
    credentials, user = rotate_refresh_token(request.data.get('refresh_token'))
    return _no_cache(Response({'success': True, **credentials, 'user': format_user_payload(user)}))


@api_view(['POST'])
@authentication_classes([])
@permission_classes([AllowAny])
def logout_session(request):
    refresh = request.data.get('refresh_token')
    if refresh:
        revoke_refresh_token(refresh)
    else:
        authenticated = JWTAuthentication().authenticate(request)
        if authenticated:
            revoke_session(authenticated[1])
        else:
            return _error('Authentication required.', status.HTTP_401_UNAUTHORIZED)
    return _no_cache(Response({'success': True}))


@api_view(['GET', 'PATCH'])
@permission_classes([IsAuthenticated])
def user_profile(request):
    user = request.user
    if request.method == 'PATCH':
        serializer = UpdateProfileSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        if ('email' in data and data['email'].lower() != (user.email or '').lower()) or (
                'mobile_number' in data and data['mobile_number'] != (user.mobile_number or '')):
            return _error('Identity changes require separate verification.')
        if data.get('full_name') and hasattr(user, 'driver_profile') and data['full_name'].strip() != user.full_name:
            return _error('Driver name changes require a fresh compliance application.')
        if data.get('full_name'):
            user.full_name = data['full_name'].strip()
            user.save(update_fields=['full_name', 'updated_at'])
        profile, _ = UserProfile.objects.get_or_create(user=user)
        fields = []
        if data.get('default_payment_method'):
            profile.default_payment_method = data['default_payment_method']
            fields.append('default_payment_method')
        if data.get('gender') in ('MALE', 'FEMALE', 'OTHER'):
            profile.gender = data['gender']
            fields.append('gender')
        if fields:
            profile.save(update_fields=fields + ['updated_at'])
    return _no_cache(Response(format_user_payload(user)))


def format_user_payload(user):
    from django.db import models
    from support.models import Review
    from rides.models import Ride
    from drivers.services.compliance import driver_is_eligible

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
        is_online = bool(has_dp and user.driver_profile.is_online and driver_is_eligible(user.driver_profile))
    else:
        real_total_rides = Ride.objects.filter(customer=user).count()
        is_online = False if has_dp else None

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
@authentication_classes([])
@permission_classes([AllowAny])
def register_user(request):
    return _error('Use verified email registration or Google Sign-In.', status.HTTP_410_GONE)


@api_view(['POST'])
@authentication_classes([])
@permission_classes([AllowAny])
def login_user(request):
    return _error('Use verified email login or Google Sign-In.', status.HTTP_410_GONE)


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
        user.google_subject = None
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

        AuthSession.objects.filter(user=user, revoked_at__isnull=True).update(revoked_at=timezone.now())
        RideShareGrant.objects.filter(passenger=user, revoked_at__isnull=True).update(revoked_at=timezone.now())
        user.saved_locations.all().delete()
        user.emergency_contacts.all().delete()

    return Response(
        {'success': True, 'message': 'Your account and personal data have been deleted.'},
        status=status.HTTP_200_OK,
    )


