"""Short-lived, revocable bearer credentials for Tazki."""
import hashlib
import hmac
import secrets
import uuid
from datetime import timedelta

import jwt
from django.conf import settings
from django.db import transaction
from django.utils import timezone
from rest_framework.authentication import BaseAuthentication, get_authorization_header
from rest_framework.exceptions import AuthenticationFailed

from .models import AuthSession, User, UserRole

ACCESS_SECONDS = 15 * 60
SESSION_DAYS = 30
ISSUER = 'tazki-api'
AUDIENCE = 'tazki-access'


def digest_secret(secret):
    return hashlib.sha256(secret.encode('utf-8')).hexdigest()


def _role_valid(user):
    # A legacy public ADMIN account must not become an administrator simply
    # because its role string says ADMIN. Staff is separately provisioned.
    return user.is_active and user.role in UserRole.values and (
        user.role != UserRole.ADMIN or (user.is_staff and user.is_admin_user)
    )


def _encode_access(user, session):
    now = timezone.now()
    return jwt.encode({
        'sub': str(user.id),
        'sid': str(session.pk),
        'ver': session.version,
        'role': user.role,
        'iat': int(now.timestamp()),
        'exp': int(min(now + timedelta(seconds=ACCESS_SECONDS), session.expires_at).timestamp()),
        'iss': ISSUER,
        'aud': AUDIENCE,
    }, settings.SECRET_KEY, algorithm='HS256')


def issue_session(user):
    if not _role_valid(user):
        raise AuthenticationFailed('Account is unavailable.')
    secret = secrets.token_urlsafe(48)
    session = AuthSession.objects.create(
        user=user, role=user.role, refresh_hash=digest_secret(secret),
        expires_at=timezone.now() + timedelta(days=SESSION_DAYS),
    )
    return {
        'token': _encode_access(user, session),
        'refresh_token': f'{session.pk}.{secret}',
        'token_type': 'Bearer',
        'expires_in': ACCESS_SECONDS,
    }


def generate_jwt_token(user: User, expiry_days: int = 30) -> str:
    """Compatibility helper for trusted server-side callers and test fixtures.

    Expiry is always capped to ACCESS_SECONDS; a session is created even for
    callers that do not need its refresh credential.
    """
    return issue_session(user)['token']


def decode_jwt_token(token_str):
    try:
        return jwt.decode(token_str, settings.SECRET_KEY, algorithms=['HS256'],
                          issuer=ISSUER, audience=AUDIENCE,
                          options={'require': ['sub', 'sid', 'ver', 'role', 'iat', 'exp', 'iss', 'aud']})
    except jwt.InvalidTokenError as exc:
        raise AuthenticationFailed('Invalid or expired authentication token.') from exc


def authenticate_access_token(token):
    payload = decode_jwt_token(token)
    try:
        sid, uid = uuid.UUID(payload['sid']), uuid.UUID(payload['sub'])
    except (TypeError, ValueError, AttributeError):
        raise AuthenticationFailed('Invalid authentication token.')
    session = AuthSession.objects.select_related('user').filter(
        pk=sid, user_id=uid, revoked_at__isnull=True, expires_at__gt=timezone.now(),
    ).first()
    if session is None or session.version != payload['ver']:
        raise AuthenticationFailed('Session is no longer active.')
    user = session.user
    if not _role_valid(user) or session.role != user.role or payload['role'] != user.role:
        raise AuthenticationFailed('Session privileges changed. Sign in again.')
    return user, session


def rotate_refresh_token(raw):
    if not isinstance(raw, str) or len(raw) > 180:
        raise AuthenticationFailed('Invalid refresh credential.')
    try:
        sid, secret = raw.split('.', 1)
        sid = uuid.UUID(sid)
    except (ValueError, AttributeError):
        raise AuthenticationFailed('Invalid refresh credential.')
    with transaction.atomic():
        session = AuthSession.objects.select_for_update(of=('self',)).select_related('user').filter(
            pk=sid, revoked_at__isnull=True, expires_at__gt=timezone.now(),
        ).first()
        if session is None or not hmac.compare_digest(session.refresh_hash, digest_secret(secret)):
            raise AuthenticationFailed('Invalid refresh credential.')
        user = session.user
        if not _role_valid(user) or session.role != user.role:
            raise AuthenticationFailed('Session privileges changed. Sign in again.')
        new_secret = secrets.token_urlsafe(48)
        session.previous_refresh_hash = session.refresh_hash
        session.refresh_hash = digest_secret(new_secret)
        session.version += 1
        session.save(update_fields=['refresh_hash', 'previous_refresh_hash', 'version'])
        return {
            'token': _encode_access(user, session),
            'refresh_token': f'{session.pk}.{new_secret}',
            'token_type': 'Bearer',
            'expires_in': ACCESS_SECONDS,
        }, user


def reissue_access_token(session, user):
    """Use immediately after a verified role transition in an atomic view."""
    if not isinstance(session, AuthSession) or session.user_id != user.pk:
        raise AuthenticationFailed('Session is unavailable.')
    with transaction.atomic():
        current = AuthSession.objects.select_for_update().filter(
            pk=session.pk, revoked_at__isnull=True, expires_at__gt=timezone.now(),
        ).first()
        if current is None or current.version != session.version or not _role_valid(user):
            raise AuthenticationFailed('Session is unavailable.')
        if current.role != user.role:
            # Old sessions must not regain privileges when a role changes back.
            AuthSession.objects.filter(user=user, revoked_at__isnull=True).exclude(
                pk=current.pk).update(revoked_at=timezone.now())
        current.role = user.role
        current.version += 1
        current.save(update_fields=['role', 'version'])
        return _encode_access(user, current)


def revoke_session(session):
    AuthSession.objects.filter(pk=session.pk, revoked_at__isnull=True).update(
        revoked_at=timezone.now())


def revoke_refresh_token(raw):
    """Allow logout even after the short-lived access credential expires."""
    if not isinstance(raw, str) or len(raw) > 180:
        return
    try:
        sid, secret = raw.split('.', 1)
        sid = uuid.UUID(sid)
    except (ValueError, AttributeError):
        return
    from django.db.models import Q
    fingerprint = digest_secret(secret)
    AuthSession.objects.filter(pk=sid, revoked_at__isnull=True).filter(
        Q(refresh_hash=fingerprint) | Q(previous_refresh_hash=fingerprint)
    ).update(revoked_at=timezone.now())


class JWTAuthentication(BaseAuthentication):
    def authenticate(self, request):
        raw = get_authorization_header(request)
        if not raw:
            return None
        try:
            parts = raw.decode('ascii').split()
        except UnicodeDecodeError:
            raise AuthenticationFailed('Invalid authentication header.')
        if len(parts) != 2 or parts[0].lower() != 'bearer':
            raise AuthenticationFailed('Invalid authentication header.')
        return authenticate_access_token(parts[1])

    def authenticate_header(self, request):
        return 'Bearer realm="api"'
