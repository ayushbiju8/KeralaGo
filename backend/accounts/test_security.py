from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from decimal import Decimal
from unittest.mock import patch, MagicMock

from django.db import connections
from django.test import skipUnlessDBFeature
from django.utils import timezone
from rest_framework.test import APIClient, APITestCase, APITransactionTestCase
from rest_framework.exceptions import AuthenticationFailed

from accounts.authentication import issue_session, generate_jwt_token, rotate_refresh_token
from accounts.models import AuthSession, OTPChallenge, User, UserRole, UserProfile, RideShareGrant
from drivers.models import DriverProfile, DriverCurrentLocation
from rides.models import Ride, RideStatus, RideChatMessage
from vehicles.models import VehicleCategory


def client_for(user):
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f'Bearer {generate_jwt_token(user)}')
    return client


class IdentityPrivacyTests(APITestCase):
    def setUp(self):
        self.alice = User.objects.create(email='alice@example.test', role=UserRole.USER, full_name='Alice')
        self.bob = User.objects.create(email='bob@example.test', role=UserRole.USER, full_name='Bob')
        self.admin = User.objects.create_user(mobile_number='+919800000090', email='staff@example.test',
                                              role=UserRole.ADMIN, is_staff=True, password='SyntheticStaffPassword#123')
        self.alice_client = client_for(self.alice)
        self.bob_client = client_for(self.bob)
        self.anon = APIClient()

    def otp(self, email, mode='LOGIN', role='USER'):
        with patch('accounts.views.send_email_otp', return_value={'success': True}) as send:
            response = self.anon.post('/api/auth/send-otp/', {
                'mode': mode, 'email': email, 'role': role, 'full_name': 'New User',
            }, format='json')
            self.assertEqual(response.status_code, 200)
            code = send.call_args.kwargs['otp_code']
        return {'email': email, 'mode': mode, 'role': role, 'otp': code,
                'challenge_id': response.data['challenge_id']}

    def test_email_only_and_unscoped_profiles_denied(self):
        for route in ('login', 'register'):
            response = self.anon.post(f'/api/auth/{route}/', {'email': self.alice.email, 'role': 'ADMIN'}, format='json')
            self.assertEqual(response.status_code, 410)
            self.assertNotIn('token', response.data)
        self.assertEqual(self.anon.get('/api/auth/profile/', {'user_id': str(self.alice.id)}).status_code, 401)
        self.assertEqual(self.anon.patch('/api/auth/profile/', {'email': self.alice.email, 'full_name': 'Hacked'}, format='json').status_code, 401)
        self.assertEqual(self.anon.get('/db-dashboard/').status_code, 404)
        from django.conf import settings
        if not settings.DEBUG:
            self.assertEqual(self.anon.get('/admin/').status_code, 404)
        self.assertEqual(self.alice_client.get('/db-dashboard/').status_code, 404)
        result = self.alice_client.get('/api/auth/profile/', {'user_id': str(self.bob.id)})
        self.assertEqual(result.data['id'], str(self.alice.id))
        response = self.alice_client.patch('/api/auth/profile/', {'email': 'changed@example.test'}, format='json')
        self.assertEqual(response.status_code, 400)
        self.alice.refresh_from_db()
        self.assertEqual(self.alice.email, 'alice@example.test')
        self.assertEqual(self.alice_client.post('/api/notifications/broadcast/', {'title': 'no', 'body': 'no'}, format='json').status_code, 403)

    def test_otp_purpose_role_replay_attempts(self):
        # No public admin registration and no unverified user resurrection.
        forbidden = self.anon.post('/api/auth/send-otp/', {'email': 'new@example.test', 'mode': 'REGISTER', 'role': 'ADMIN', 'full_name': 'New'}, format='json')
        self.assertEqual(forbidden.status_code, 400)
        data = self.otp('new@example.test', 'REGISTER')
        altered = dict(data, mode='LOGIN')
        self.assertEqual(self.anon.post('/api/auth/verify-otp/', altered, format='json').status_code, 400)
        verified = self.anon.post('/api/auth/verify-otp/', dict(data, role='ADMIN', full_name='Altered'), format='json')
        self.assertEqual(verified.status_code, 200)
        self.assertEqual(verified.data['user']['role'], 'USER')
        self.assertEqual(verified.data['user']['name'], 'New User')
        self.assertEqual(self.anon.post('/api/auth/verify-otp/', data, format='json').status_code, 400)
        more = self.otp(self.alice.email)
        bad = '000000' if more['otp'] != '000000' else '111111'
        for _ in range(3):
            self.assertEqual(self.anon.post('/api/auth/verify-otp/', dict(more, otp=bad), format='json').status_code, 400)
        self.assertEqual(self.anon.post('/api/auth/verify-otp/', more, format='json').status_code, 400)
        expired = self.otp(self.bob.email)
        OTPChallenge.objects.filter(pk=expired['challenge_id']).update(expires_at=timezone.now()-timedelta(seconds=1))
        self.assertEqual(self.anon.post('/api/auth/verify-otp/', expired, format='json').status_code, 400)

    def test_staff_requires_password_and_public_switch_denied(self):
        data = self.otp(self.admin.email, role='ADMIN')
        self.assertEqual(self.anon.post('/api/auth/verify-otp/', data, format='json').status_code, 400)
        fresh = self.otp(self.admin.email, role='ADMIN')
        response = self.anon.post('/api/auth/verify-otp/', dict(fresh, password='SyntheticStaffPassword#123'), format='json')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data['user']['role'], 'ADMIN')
        self.assertEqual(self.alice_client.post('/api/auth/switch-role/', {'role': 'ADMIN'}, format='json').status_code, 403)

    def test_refresh_rotates_logout_revokes_and_suspension_invalidates(self):
        credentials = issue_session(self.alice)
        auth = APIClient()
        auth.credentials(HTTP_AUTHORIZATION=f"Bearer {credentials['token']}")
        self.assertEqual(auth.get('/api/auth/profile/').status_code, 200)
        refreshed = self.anon.post('/api/auth/refresh/', {'refresh_token': credentials['refresh_token']}, format='json')
        self.assertEqual(refreshed.status_code, 200)
        self.assertNotEqual(refreshed.data['refresh_token'], credentials['refresh_token'])
        self.assertIn(self.anon.post('/api/auth/refresh/', {'refresh_token': credentials['refresh_token']}, format='json').status_code, (401, 403))
        self.assertEqual(auth.get('/api/auth/profile/').status_code, 401)
        auth.credentials(HTTP_AUTHORIZATION=f"Bearer {refreshed.data['token']}")
        self.assertEqual(auth.get('/api/auth/profile/').status_code, 200)
        self.assertEqual(self.anon.post('/api/auth/logout/', {'refresh_token': refreshed.data['refresh_token']}, format='json').status_code, 200)
        self.assertEqual(auth.get('/api/auth/profile/').status_code, 401)
        self.alice.is_active = False
        self.alice.save(update_fields=['is_active'])
        self.assertEqual(self.alice_client.get('/api/auth/profile/').status_code, 401)
        self.alice.is_active = True
        self.alice.save(update_fields=['is_active'])
        self.assertEqual(self.alice_client.get('/api/auth/profile/').status_code, 401)

    def test_online_payload_requires_current_mode_and_verified_evidence(self):
        from drivers.models import ApprovalStatus
        from drivers.tests_helpers import create_verified_driver_evidence
        from vehicles.models import Vehicle
        driver = User.objects.create(email='eligible@example.test', role=UserRole.DRIVER)
        profile = DriverProfile.objects.create(user=driver, license_number='TEST-ONLINE',
                                               approval_status=ApprovalStatus.APPROVED, is_online=True)
        category = VehicleCategory.objects.create(code='TESTONLINE', name='Test online', capacity=4, service_type='CAR')
        vehicle = Vehicle.objects.create(driver=profile, category=category, registration_number='SYNTHETIC-ONLINE',
                                         make='Test', model='Test', manufacture_year=2022, capacity=4, is_active=True)
        client = client_for(driver)
        self.assertFalse(client.get('/api/auth/profile/').data['isOnline'])
        create_verified_driver_evidence(profile, vehicle)
        self.assertTrue(client.get('/api/auth/profile/').data['isOnline'])
        driver.role = UserRole.USER
        driver.save(update_fields=['role'])
        customer_client = client_for(driver)
        self.assertFalse(customer_client.get('/api/auth/profile/').data['isOnline'])

    def test_google_nonce_expiry_audience_and_verified_claims(self):
        nonce = self.anon.post('/api/auth/google/challenge/', {}, format='json').data['nonce']
        mock = MagicMock(status_code=200)
        claims = {'email': 'google@example.test', 'email_verified': True,
                  'sub': 'google-subject-synthetic', 'iss': 'accounts.google.com',
                  'aud': 'approved-google-client', 'exp': str(int((timezone.now()+timedelta(minutes=5)).timestamp())),
                  'nonce': nonce}
        with patch.dict('os.environ', {'GOOGLE_OAUTH_CLIENT_IDS': 'approved-google-client'}), patch('accounts.views.requests.get', return_value=mock):
            for altered in ({'aud': 'other'}, {'iss': 'other'}, {'email_verified': None}, {'exp': 0}, {'nonce': 'other'}, {'sub': ''}):
                mock.json.return_value = dict(claims, **altered)
                rejected = self.anon.post('/api/auth/google/', {'id_token': 'synthetic', 'nonce': nonce}, format='json')
                self.assertEqual(rejected.status_code, 401)
            mock.json.return_value = claims
            admin = self.anon.post('/api/auth/google/', {'id_token': 'synthetic', 'nonce': nonce, 'role': 'ADMIN'}, format='json')
            self.assertEqual(admin.status_code, 403)
            ok = self.anon.post('/api/auth/google/', {'id_token': 'synthetic', 'nonce': nonce}, format='json')
            self.assertEqual(ok.status_code, 200)
            self.assertEqual(ok.data['user']['role'], 'USER')
            self.assertEqual(self.anon.post('/api/auth/google/', {'id_token': 'synthetic', 'nonce': nonce}, format='json').status_code, 401)

    def test_google_existing_account_requires_explicit_link(self):
        nonce = self.anon.post('/api/auth/google/challenge/', {}, format='json').data['nonce']
        mock = MagicMock(status_code=200)
        mock.json.return_value = {'email': self.alice.email, 'email_verified': True,
            'sub': 'alice-synthetic', 'iss': 'accounts.google.com', 'aud': 'approved-google-client',
            'exp': str(int((timezone.now()+timedelta(minutes=5)).timestamp())), 'nonce': nonce}
        data = {'id_token': 'synthetic', 'nonce': nonce}
        with patch.dict('os.environ', {'GOOGLE_OAUTH_CLIENT_IDS': 'approved-google-client'}), patch('accounts.views.requests.get', return_value=mock):
            self.assertEqual(self.anon.post('/api/auth/google/', data, format='json').status_code, 409)
            self.assertEqual(self.bob_client.post('/api/auth/google/', data, format='json').status_code, 409)
            linked = self.alice_client.post('/api/auth/google/', data, format='json')
            self.assertEqual(linked.status_code, 200)
        self.alice.refresh_from_db()
        self.assertEqual(self.alice.google_subject, 'alice-synthetic')

    def test_expired_revoked_reassigned_share_and_chat_privacy(self):
        driver = User.objects.create(email='driver@example.test', role=UserRole.DRIVER)
        profile = DriverProfile.objects.create(user=driver, license_number='TEST-LICENSE')
        DriverCurrentLocation.objects.create(driver=profile, latitude=Decimal('10.123456'),
                                             longitude=Decimal('76.987654'), recorded_at=timezone.now())
        cat = VehicleCategory.objects.create(code='TEST', name='Test', capacity=4, service_type='CAR')
        ride = Ride.objects.create(customer=self.alice, driver=driver, vehicle_category=cat,
                                   status=RideStatus.ACCEPTED, accepted_at=timezone.now())
        route = f'/api/rides/{ride.id}/track/'
        self.assertEqual(self.anon.get(route).status_code, 404)
        self.assertEqual(self.bob_client.post(route, {}, format='json').status_code, 404)
        created = self.alice_client.post(route, {}, format='json')
        self.assertEqual(created.status_code, 201)
        link = created.data['trackingPath']
        response = self.anon.get(link)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data['driverLocation'], {'lat': 10.123, 'lng': 76.988})
        self.assertEqual(set(response.data), {'status', 'vehicleModel', 'driverLocation', 'expiresAt'})
        self.assertEqual(response['Cache-Control'], 'no-store, private')
        self.assertEqual(self.alice_client.delete(route).status_code, 200)
        self.assertEqual(self.anon.get(link).status_code, 404)
        next_link = self.alice_client.post(route, {}, format='json').data['trackingPath']
        RideShareGrant.objects.filter(ride=ride).update(expires_at=timezone.now()-timedelta(seconds=1))
        self.assertEqual(self.anon.get(next_link).status_code, 404)
        third = self.alice_client.post(route, {}, format='json').data['trackingPath']
        Ride.objects.filter(pk=ride.pk).update(accepted_at=timezone.now()+timedelta(seconds=1))
        self.assertEqual(self.anon.get(third).status_code, 404)
        messages = f'/api/rides/{ride.id}/messages/'
        self.assertEqual(self.bob_client.get(messages).status_code, 404)
        self.assertEqual(self.bob_client.post(messages, {'message': 'unauthorized'}, format='json').status_code, 404)
        self.assertFalse(RideChatMessage.objects.filter(ride=ride).exists())
        final_link = self.alice_client.post(route, {}, format='json').data['trackingPath']
        Ride.objects.filter(pk=ride.pk).update(status=RideStatus.COMPLETED)
        self.assertEqual(self.anon.get(final_link).status_code, 404)
        detail = self.alice_client.get(f'/api/rides/{ride.id}/')
        self.assertIsNone(detail.data['driver']['lat'])
        self.assertIsNone(detail.data['driver']['lng'])


class CredentialRaceTests(APITransactionTestCase):
    @skipUnlessDBFeature('has_select_for_update')
    def test_atomic_single_use_otp_and_refresh(self):
        user = User.objects.create(email='race@example.test', role=UserRole.USER)
        challenge = OTPChallenge(email=user.email, expires_at=timezone.now()+timedelta(minutes=5))
        challenge.set_code('123456')
        challenge.save()
        credentials = issue_session(user)

        def try_otp(_):
            try:
                connections.close_all()
                res = APIClient().post('/api/auth/verify-otp/', {
                    'mode': 'LOGIN', 'email': user.email, 'challenge_id': str(challenge.pk), 'otp': '123456',
                }, format='json')
                return res.status_code
            finally:
                connections.close_all()

        def try_refresh(_):
            try:
                connections.close_all()
                try:
                    rotate_refresh_token(credentials['refresh_token'])
                    return True
                except AuthenticationFailed:
                    return False
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sorted(pool.map(try_otp, range(2))), [200, 400])
            self.assertEqual(sorted(pool.map(try_refresh, range(2))), [False, True])
