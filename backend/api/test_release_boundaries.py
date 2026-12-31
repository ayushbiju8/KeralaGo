"""Cross-domain authorization checks for the release candidate.

All identities are synthetic; no provider service or real trip is involved.
"""
import uuid

from django.test import override_settings
from rest_framework.test import APITestCase, APIClient


class ReleaseBoundaryTests(APITestCase):
    def test_anonymous_sensitive_routes_are_not_accessible(self):
        anonymous = APIClient()
        unknown = str(uuid.uuid4())
        protected_gets = [
            '/api/auth/profile/', '/api/customer/dashboard/', '/api/customer/profile/',
            '/api/customer/trips/', '/api/customer/locations/',
            '/api/customer/payment-methods/', '/api/customer/emergency-contacts/',
            '/api/rides/active/', f'/api/rides/{unknown}/', f'/api/rides/{unknown}/messages/',
            '/api/driver/profile/', '/api/driver/dashboard/', '/api/driver/incoming-ride/',
            '/api/driver/available-rides/', '/api/driver/trips/', '/api/driver/earnings/',
            '/api/driver/vehicle/', '/api/driver/documents/', '/api/admin/driver-kyc/',
        ]
        protected_posts = [
            '/api/auth/switch-role/', '/api/customer/profile/update/', '/api/customer/wallet/topup/',
            '/api/customer/push-token/', '/api/customer/register/', '/api/rides/request/',
            f'/api/rides/{unknown}/cancel/', f'/api/rides/{unknown}/accept/',
            f'/api/rides/{unknown}/update-status/', f'/api/rides/{unknown}/confirm-cash/',
            f'/api/rides/{unknown}/pay-cash/', '/api/payments/create-order/', '/api/payments/verify/',
            '/api/driver/register/', '/api/driver/duty/toggle/', '/api/driver/location/update/',
            '/api/driver/kyc/aadhaar/send-otp/', '/api/driver/kyc/aadhaar/verify-otp/',
            '/api/driver/kyc/verify-rc/', '/api/driver/kyc/verify-dl/',
            '/api/notifications/broadcast/', '/api/support/sos/', '/api/support/ticket/',
        ]
        for path in protected_gets:
            with self.subTest(method='GET', path=path):
                self.assertIn(anonymous.get(path).status_code, (401, 403, 404, 405, 410))
        for path in protected_posts:
            with self.subTest(method='POST', path=path):
                self.assertIn(anonymous.post(path, {}, format='json').status_code, (401, 403, 404, 405, 410))

    def test_legacy_dashboard_and_unscoped_share_do_not_disclose_data(self):
        anonymous = APIClient()
        dashboard = anonymous.get('/db-dashboard/')
        self.assertIn(dashboard.status_code, (302, 401, 403, 404, 410))
        track = anonymous.get(f'/api/rides/{uuid.uuid4()}/track/')
        self.assertIn(track.status_code, (400, 401, 403, 404, 410))

    @override_settings(RAZORPAY_WEBHOOK_SECRET='test-only-webhook-signing-secret')
    def test_unsigned_payment_webhook_cannot_succeed(self):
        response = APIClient().post('/api/payments/webhook/', {'event': 'payment.captured'}, format='json')
        self.assertIn(response.status_code, (400, 401, 403, 404, 410))

    def test_health_is_non_sensitive_and_public(self):
        response = APIClient().get('/api/health/')
        self.assertEqual(response.status_code, 200)
