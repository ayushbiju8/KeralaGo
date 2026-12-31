"""Isolated automated-test settings (never use this module for a deployment).

Tests must use an intentionally disposable loopback PostgreSQL cluster, with
synthetic credentials, no local .env file, and mocked provider calls. This
module intentionally ignores any DATABASE_URL inherited from the environment.
"""
import base64
import os
from pathlib import Path

from django.core.exceptions import ImproperlyConfigured

if (Path(__file__).resolve().parent.parent / '.env').exists():
    raise ImproperlyConfigured('CI settings refuse to load backend/.env. Use a clean test checkout.')

port = os.environ.get('TAZKI_CI_PG_PORT', '55432')
if not port.isascii() or not port.isdigit() or not 1024 <= int(port) <= 65535:
    raise ImproperlyConfigured('TAZKI_CI_PG_PORT must be an unprivileged TCP port.')

# Explicitly replace inherited credentials before importing application settings.
# Values here are public, synthetic fixtures, not usable provider credentials.
os.environ.update({
    'SECRET_KEY': 'ci-only-synthetic-secret-key-not-for-production-914f0a',
    'DEBUG': 'False',
    'DATABASE_URL': f'postgresql://tazki_ci:ci-password-not-a-secret@127.0.0.1:{port}/tazki_ci',
    'DB_PASSWORD': 'ci-password-not-a-secret',
    'DB_CONN_MAX_AGE': '0',
    'ALLOWED_HOSTS': 'localhost,127.0.0.1,testserver',
    'CORS_ALLOWED_ORIGINS': 'http://127.0.0.1:8081',
    'EMAIL_USER': '', 'EMAIL_PASS': '',
    'DEFAULT_FROM_EMAIL': 'tazki-ci@example.invalid',
    'MSG91_AUTH_KEY': '', 'MSG91_WIDGET_ID': '', 'MSG91_OTP_TEMPLATE_ID': '',
    'GOOGLE_CLIENT_ID': 'ci-google-client.apps.googleusercontent.com',
    'GOOGLE_OAUTH_CLIENT_IDS': 'ci-google-client.apps.googleusercontent.com',
    'GOOGLE_MAPS_API_KEY': '', 'TAZKI_ROUTES_API_KEY': '',
    'TELEMETRY_ENGINE_URL': 'http://127.0.0.1:9',
    'DISPATCH_SERVICE_BOUNDS': '9,76,11,77',
    'TELEMETRY_INTERNAL_SECRET': 'ci-telemetry-secret-not-real-914f0a',
    'RAZORPAY_KEY_ID': '', 'RAZORPAY_KEY_SECRET': '',
    'RAZORPAY_WEBHOOK_SECRET': 'ci-webhook-secret-not-real',
    'TAZKI_TEST_PAYMENTS_ENABLED': 'False',
    'TAZKI_ONLINE_PAYMENTS_ENABLED': 'False',
    'TAZKI_LIVE_PAYMENTS_ENABLED': 'False',
    'TAZKI_WALLET_ENABLED': 'False',
    'TAZKI_ALLOW_ESTIMATED_ROUTES': 'False',
    'CASHFREE_CLIENT_ID': '', 'CASHFREE_CLIENT_SECRET': '',
    'CASHFREE_ENV': 'SANDBOX',
    'KYC_PROVIDER': 'MANUAL',
    'KYC_MANUAL_REVIEW_ENABLED': 'True',
    'KYC_MEDIA_ENCRYPTION_KEY': base64.urlsafe_b64encode(b'x' * 32).decode(),
})

from .settings import *  # noqa: E402,F403

DATABASES = {
    'default': {
        'ENGINE': 'django.db.backends.postgresql',
        'NAME': 'tazki_ci',
        'USER': 'tazki_ci',
        'PASSWORD': 'ci-password-not-a-secret',
        'HOST': '127.0.0.1',
        'PORT': port,
        'CONN_MAX_AGE': 0,
        'CONN_HEALTH_CHECKS': False,
        'OPTIONS': {'connect_timeout': 5, 'sslmode': 'disable'},
        'TEST': {'NAME': 'test_tazki_ci'},
    },
}
EMAIL_BACKEND = 'django.core.mail.backends.locmem.EmailBackend'
# App logs use synthetic fixtures only; avoid writing persistent files in CI.
LOGGING = {
    'version': 1,
    'disable_existing_loggers': False,
    'handlers': {'console': {'class': 'logging.StreamHandler'}},
    'root': {'handlers': ['console'], 'level': 'WARNING'},
}
TEST_RUNNER = 'config.ci_runner.LoopbackOnlyTestRunner'
# Remain explicit in case production settings evolve to default secure redirects.
SECURE_SSL_REDIRECT = False
SECURE_PROXY_SSL_HEADER = None
SESSION_COOKIE_SECURE = False
CSRF_COOKIE_SECURE = False
