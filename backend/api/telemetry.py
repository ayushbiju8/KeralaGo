"""Scoped, short-lived telemetry transport. No client-supplied principal or ride identity."""
import hmac
import uuid

from django.conf import settings
from django.core import signing
from django.utils import timezone
from rest_framework.decorators import api_view, authentication_classes, permission_classes
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response

from accounts.models import UserRole
from rides.models import Ride, RideStatus, RideOffer
from rides.services.dispatch import approved_profile, open_offers, validate_current_offer, ACTIVE_ASSIGNED

TICKET_TTL = 120
TICKET_SALT = 'tazki.telemetry.ticket.v1'


@api_view(['POST'])
@permission_classes([IsAuthenticated])
def issue_ticket(request):
    session = request.auth  # DB-backed AuthSession from JWTAuthentication.
    if not getattr(settings,'TELEMETRY_INTERNAL_SECRET','') or not hasattr(session, 'version'):
        return Response({'error': 'Telemetry unavailable'}, status=503)
    if request.user.role not in (UserRole.USER, UserRole.DRIVER):
        return Response({'error':'Unsupported telemetry role'}, status=403)
    ticket = signing.dumps({'sid': str(session.pk), 'v': session.version, 'uid': str(request.user.pk),
        'role': request.user.role}, salt=TICKET_SALT)
    return Response({'ticket':ticket, 'expiresIn':TICKET_TTL})


@api_view(['POST'])
@authentication_classes([])
@permission_classes([AllowAny])
def introspect_ticket(request):
    """Node-only; consult persistent identity/assignment on every sensitive use."""
    expected = getattr(settings,'TELEMETRY_INTERNAL_SECRET','')
    presented = request.headers.get('X-Telemetry-Secret','')
    if not expected or not hmac.compare_digest(expected, presented):
        return Response({'error':'Forbidden'}, status=403)
    from accounts.models import AuthSession
    try:
        raw = request.data.get('ticket','')
        if not isinstance(raw,str) or not raw or len(raw)>4096:
            raise ValueError
        payload = signing.loads(raw, salt=TICKET_SALT, max_age=TICKET_TTL)
        if not isinstance(payload,dict):
            raise ValueError
        session = AuthSession.objects.select_related('user').get(pk=uuid.UUID(payload['sid']))
        user = session.user
        if (session.revoked_at or session.expires_at <= timezone.now() or not user.is_active
                or session.version != payload['v'] or str(user.pk) != payload['uid']
                or user.role != payload['role'] or session.role != user.role):
            raise ValueError
    except (signing.BadSignature, AuthSession.DoesNotExist, ValueError, TypeError, KeyError):
        return Response({'error':'Invalid or expired ticket'},status=401)

    profile = getattr(user,'driver_profile',None)
    is_driver = user.role == UserRole.DRIVER
    approved_online = bool(is_driver and approved_profile(profile) and profile.is_online)
    result = {'userId':str(user.pk), 'role':user.role, 'online':approved_online}
    ride_id = request.data.get('rideId')
    if ride_id:
        try:
            ride = Ride.objects.get(pk=uuid.UUID(str(ride_id)))
        except (Ride.DoesNotExist, ValueError, TypeError):
            return Response({'error':'Ride unavailable'},status=404)
        # Existing assignment remains visible for safety even when compliance expires; new offers remain gated.
        customer = user.role == UserRole.USER and ride.customer_id == user.pk
        assigned = bool(is_driver and profile and ride.driver_id == user.pk and
                        ride.status in (*ACTIVE_ASSIGNED, RideStatus.COMPLETED, RideStatus.CANCELLED))
        result['member'] = customer or assigned
        result['active'] = ride.status in ACTIVE_ASSIGNED
        result['status'] = ride.status
        result['version'] = ride.updated_at.isoformat()
        result['driverId'] = str(ride.driver_id) if ride.driver_id else None
        offer = open_offers(user).filter(attempt__ride_id=ride.pk).first() if approved_online else None
        result['offer'] = bool(offer and validate_current_offer(profile,ride,offer))
        result['offerAttempt'] = offer.attempt.number if result['offer'] else None
        # Old offer recipients may receive generic close events, but never details.
        result['knownOffer'] = bool(is_driver and RideOffer.objects.filter(attempt__ride=ride,driver=user).exists())
        if not (result['member'] or result['offer'] or result['knownOffer']):
            return Response({'error':'Ride unavailable'},status=404)
    return Response(result)
