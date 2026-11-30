import hashlib
import hmac
import json
from datetime import timedelta
from decimal import Decimal
from unittest.mock import patch

from django.test import override_settings
from django.utils import timezone
from rest_framework import status
from rest_framework.test import APIClient, APITestCase

from accounts.authentication import generate_jwt_token
from accounts.models import (
    EmergencyContact,
    User,
    UserProfile,
    UserRole,
    UserSavedLocation,
)
from drivers.models import ApprovalStatus, DriverCurrentLocation, DriverProfile
from payments.models import (
    CustomerWallet,
    CustomerWalletTransaction,
    DriverLedgerEntry,
    LedgerEntryType,
)
from payments.services.razorpay_service import RAZORPAY_WEBHOOK_SECRET
from rides.models import Coupon, FareConfig, Ride, RideCancellation, RideSettlement, RideStatus
from support.models import Review, SOSAlert, SupportTicket
from vehicles.models import ServiceType, Vehicle, VehicleCategory


class KeralaGoAPITestCase(APITestCase):
    def setUp(self):
        self.client = APIClient()
        self.driver_client = APIClient()
        self.driver2_client = APIClient()
        self.male_client = APIClient()

        # Users
        self.customer = User.objects.create(
            mobile_number='+919847012345',
            email='arun.kerala@example.com',
            full_name='Arun Kumar',
            role=UserRole.USER,
            is_active=True,
        )
        UserProfile.objects.create(user=self.customer, gender='FEMALE', default_payment_method='UPI')

        self.male_customer = User.objects.create(
            mobile_number='+919800000001',
            email='rohan@example.com',
            full_name='Rohan Verma',
            role=UserRole.USER,
            is_active=True,
        )
        UserProfile.objects.create(user=self.male_customer, gender='MALE', default_payment_method='UPI')

        self.driver = User.objects.create(
            mobile_number='+919447198765',
            email='suresh@example.com',
            full_name='Suresh Pillai',
            role=UserRole.DRIVER,
            is_active=True,
        )
        UserProfile.objects.create(user=self.driver, gender='MALE')
        self.driver_profile = DriverProfile.objects.create(
            user=self.driver,
            license_number='KL-07-2020-001234',
            approval_status=ApprovalStatus.APPROVED,
            is_online=True,
        )
        DriverCurrentLocation.objects.create(
            driver=self.driver_profile,
            latitude=Decimal('10.054000'),
            longitude=Decimal('76.618500'),
            recorded_at=timezone.now(),
        )

        self.driver2 = User.objects.create(
            mobile_number='+919447198766',
            email='driver2@example.com',
            full_name='Manoj Nair',
            role=UserRole.DRIVER,
            is_active=True,
        )
        UserProfile.objects.create(user=self.driver2, gender='MALE')
        self.driver2_profile = DriverProfile.objects.create(
            user=self.driver2,
            license_number='KL-07-2020-005678',
            approval_status=ApprovalStatus.APPROVED,
            is_online=True,
        )

        # Vehicle categories, fare configs, vehicles & coupon
        self.auto_cat = VehicleCategory.objects.create(
            name='Auto',
            code='AUTO',
            service_type=ServiceType.AUTO,
            description='Kerala Auto Rickshaw',
            capacity=3,
            display_order=1,
            is_active=True,
        )
        self.pink_cat = VehicleCategory.objects.create(
            name='Pink Cab',
            code='PINK',
            service_type=ServiceType.PINK,
            description='Women-only cab',
            capacity=4,
            is_womens_only=True,
            display_order=2,
            is_active=True,
        )
        FareConfig.objects.create(
            category=self.auto_cat,
            base_fare=Decimal('30.00'),
            per_km_rate=Decimal('15.00'),
            per_minute_rate=Decimal('1.50'),
            minimum_fare=Decimal('30.00'),
            cancellation_fee=Decimal('15.00'),
            platform_commission_percent=Decimal('15.00'),
            effective_from=timezone.now() - timedelta(days=1),
        )
        self.vehicle = Vehicle.objects.create(
            driver=self.driver_profile,
            category=self.auto_cat,
            registration_number='KL-07-AA-1234',
            make='Bajaj',
            model='RE Compact',
            manufacture_year=2023,
            capacity=3,
            color='Yellow & Black',
            is_active=True,
        )
        self.coupon = Coupon.objects.create(
            code='KERALAGO50',
            title='50% Off',
            discount_percent=Decimal('50.00'),
            max_discount_amount=Decimal('50.00'),
            flat_discount_amount=Decimal('0.00'),
            is_active=True,
            valid_from=timezone.now() - timedelta(days=1),
        )

        # Auth headers
        self.client.credentials(HTTP_AUTHORIZATION=f'Bearer {generate_jwt_token(self.customer)}')
        self.male_client.credentials(HTTP_AUTHORIZATION=f'Bearer {generate_jwt_token(self.male_customer)}')
        self.driver_client.credentials(HTTP_AUTHORIZATION=f'Bearer {generate_jwt_token(self.driver)}')
        self.driver2_client.credentials(HTTP_AUTHORIZATION=f'Bearer {generate_jwt_token(self.driver2)}')

    def test_health_check(self):
        anon = APIClient()
        res = anon.get('/api/health/')
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        self.assertEqual(res.json()['status'], 'online')

    def test_auth_register_login_and_invalid_jwt(self):
        anon = APIClient()
        reg_res = anon.post(
            '/api/auth/register/',
            {'full_name': 'Meera Krishnan', 'mobile_number': '+919895001122', 'role': 'USER'},
            format='json',
        )
        self.assertEqual(reg_res.status_code, status.HTTP_201_CREATED)
        self.assertIn('token', reg_res.json())

        login_res = anon.post(
            '/api/auth/login/',
            {'mobile_number': '+919895001122', 'role': 'USER'},
            format='json',
        )
        self.assertEqual(login_res.status_code, status.HTTP_200_OK)
        self.assertEqual(login_res.json()['user']['phone'], '+919895001122')

        anon.credentials(HTTP_AUTHORIZATION='Bearer invalid.jwt.token')
        dash_res = anon.get('/api/customer/dashboard/')
        self.assertEqual(dash_res.status_code, status.HTTP_401_UNAUTHORIZED)

    def test_send_and_verify_mock_mobile_and_email_otp(self):
        anon = APIClient()
        send_res = anon.post(
            '/api/auth/send-otp/',
            {'mode': 'LOGIN', 'mobile_number': '+919999999999', 'role': 'USER'},
            format='json',
        )
        self.assertEqual(send_res.status_code, status.HTTP_200_OK)
        self.assertEqual(send_res.json()['dev_otp'], '9999')

        verify_res = anon.post(
            '/api/auth/verify-otp/',
            {'mode': 'LOGIN', 'mobile_number': '+919999999999', 'otp': '9999', 'role': 'USER'},
            format='json',
        )
        self.assertEqual(verify_res.status_code, status.HTTP_200_OK)
        self.assertTrue(verify_res.json()['success'])
        self.assertIn('token', verify_res.json())

        with patch('accounts.views.send_email_otp', return_value={'success': True, 'message': 'Sent'}) as mock_mail:
            email_send = anon.post(
                '/api/auth/send-otp/',
                {'mode': 'LOGIN', 'email': 'arun.kerala@example.com', 'role': 'USER'},
                format='json',
            )
            self.assertEqual(email_send.status_code, status.HTTP_200_OK)
            self.assertEqual(mock_mail.call_count, 1)
            sent_otp = mock_mail.call_args.kwargs['otp_code']

        email_verify = anon.post(
            '/api/auth/verify-otp/',
            {'mode': 'LOGIN', 'email': 'arun.kerala@example.com', 'otp': sent_otp, 'role': 'USER'},
            format='json',
        )
        self.assertEqual(email_verify.status_code, status.HTTP_200_OK)
        self.assertEqual(email_verify.json()['user']['email'], 'arun.kerala@example.com')

    def test_profile_and_switch_role(self):
        get_res = self.client.get('/api/auth/profile/')
        self.assertEqual(get_res.status_code, status.HTTP_200_OK)
        self.assertEqual(get_res.json()['phone'], '+919847012345')

        patch_res = self.client.patch(
            '/api/auth/profile/',
            {'full_name': 'Arun K Updated', 'default_payment_method': 'CASH'},
            format='json',
        )
        self.assertEqual(patch_res.status_code, status.HTTP_200_OK)
        self.assertEqual(patch_res.json()['name'], 'Arun K Updated')

        # Customer without DriverProfile cannot switch to DRIVER
        fail_switch = self.client.post('/api/auth/switch-role/', {'role': 'DRIVER'}, format='json')
        self.assertEqual(fail_switch.status_code, status.HTTP_400_BAD_REQUEST)

        # Driver can switch to USER and back to DRIVER
        to_user = self.driver_client.post('/api/auth/switch-role/', {'role': 'USER'}, format='json')
        self.assertEqual(to_user.status_code, status.HTTP_200_OK)
        self.assertEqual(to_user.json()['role'], UserRole.USER)

        to_driver = self.driver_client.post('/api/auth/switch-role/', {'role': 'DRIVER'}, format='json')
        self.assertEqual(to_driver.status_code, status.HTTP_200_OK)
        self.assertEqual(to_driver.json()['role'], UserRole.DRIVER)

    def test_customer_dashboard_locations_payment_methods_and_contacts(self):
        anon = APIClient()
        self.assertEqual(anon.get('/api/customer/dashboard/').status_code, status.HTTP_401_UNAUTHORIZED)

        dash = self.client.get('/api/customer/dashboard/')
        self.assertEqual(dash.status_code, status.HTTP_200_OK)
        self.assertIn('profile', dash.json())
        self.assertIn('wallet', dash.json())

        # Saved locations CRUD
        loc_create = self.client.post(
            '/api/customer/locations/',
            {'label': 'Work', 'title': 'Infopark', 'address': 'Kakkanad', 'latitude': 10.01, 'longitude': 76.36},
            format='json',
        )
        self.assertEqual(loc_create.status_code, status.HTTP_201_CREATED)
        loc_id = loc_create.json()['id']

        loc_list = self.client.get('/api/customer/locations/')
        self.assertEqual(len(loc_list.json()), 1)

        loc_patch = self.client.patch(f'/api/customer/locations/{loc_id}/', {'title': 'Infopark Phase 2'}, format='json')
        self.assertEqual(loc_patch.status_code, status.HTTP_200_OK)
        self.assertEqual(loc_patch.json()['location']['title'], 'Infopark Phase 2')

        loc_del = self.client.delete(f'/api/customer/locations/{loc_id}/')
        self.assertEqual(loc_del.status_code, status.HTTP_200_OK)
        self.assertEqual(UserSavedLocation.objects.filter(user=self.customer).count(), 0)

        # Payment methods
        pm_post = self.client.post(
            '/api/customer/payment-methods/',
            {'type': 'UPI', 'title': 'GPay', 'identifier': 'arun@okaxis', 'isDefault': True},
            format='json',
        )
        self.assertEqual(pm_post.status_code, status.HTTP_201_CREATED)
        pm_get = self.client.get('/api/customer/payment-methods/')
        self.assertEqual(len(pm_get.json()['methods']), 1)

        # Emergency contacts
        ec_post = self.client.post(
            '/api/customer/emergency-contacts/',
            {'name': 'Amma', 'phone': '+919847000011', 'relation': 'Mother'},
            format='json',
        )
        self.assertEqual(ec_post.status_code, status.HTTP_201_CREATED)
        ec_get = self.client.get('/api/customer/emergency-contacts/')
        self.assertEqual(len(ec_get.json()), 1)
        self.assertEqual(EmergencyContact.objects.filter(user=self.customer).count(), 1)

    def test_driver_duty_location_nearby_and_incoming(self):
        # Customer cannot toggle driver duty
        cust_toggle = self.client.post('/api/driver/duty/toggle/', {}, format='json')
        self.assertEqual(cust_toggle.status_code, status.HTTP_404_NOT_FOUND)

        dash = self.driver_client.get('/api/driver/dashboard/')
        self.assertEqual(dash.status_code, status.HTTP_200_OK)
        self.assertTrue(dash.json()['isDriver'])

        # Nearby drivers includes recent online free driver
        nearby = self.client.get('/api/drivers/nearby/?lat=10.054&lng=76.6185&radius=15')
        self.assertEqual(nearby.status_code, status.HTTP_200_OK)
        driver_ids = [d['driverId'] for d in nearby.json()['drivers']]
        self.assertIn(str(self.driver.id), driver_ids)

        # Stale location >5m is excluded
        DriverCurrentLocation.objects.filter(driver=self.driver_profile).update(
            recorded_at=timezone.now() - timedelta(minutes=10)
        )
        nearby_stale = self.client.get('/api/drivers/nearby/?lat=10.054&lng=76.6185&radius=15')
        self.assertEqual(nearby_stale.json()['drivers'], [])

        # Update location restores freshness
        loc_res = self.driver_client.post(
            '/api/driver/location/update/',
            {'latitude': 10.0542, 'longitude': 76.6185, 'accuracy': 4.0},
            format='json',
        )
        self.assertEqual(loc_res.status_code, status.HTTP_200_OK)
        nearby_fresh = self.client.get('/api/drivers/nearby/?lat=10.054&lng=76.6185&radius=15')
        self.assertEqual(len(nearby_fresh.json()['drivers']), 1)

        # Toggle duty offline excludes driver
        t1 = self.driver_client.post('/api/driver/duty/toggle/', {}, format='json')
        self.assertEqual(t1.status_code, status.HTTP_200_OK)
        self.assertFalse(t1.json()['isOnline'])
        nearby_offline = self.client.get('/api/drivers/nearby/?lat=10.054&lng=76.6185&radius=15')
        self.assertEqual(nearby_offline.json()['drivers'], [])

        # Toggle back online
        t2 = self.driver_client.post('/api/driver/duty/toggle/', {}, format='json')
        self.assertTrue(t2.json()['isOnline'])

        # Incoming ride returns pendingOffer when a REQUESTED ride exists
        Ride.objects.create(customer=self.customer, vehicle_category=self.auto_cat, estimated_fare=Decimal('90.00'))
        inc = self.driver_client.get('/api/driver/incoming-ride/')
        self.assertEqual(inc.status_code, status.HTTP_200_OK)
        self.assertIsNotNone(inc.json()['pendingOffer'])

    @patch('api.views.push_telemetry_event')
    def test_ride_request_pink_guard_stale_cancel_and_409_in_flight(self, mock_push):
        # Male customer blocked from Pink Cab
        pink_block = self.male_client.post('/api/rides/request/', {'category': 'pink'}, format='json')
        self.assertEqual(pink_block.status_code, status.HTTP_403_FORBIDDEN)
        self.assertEqual(pink_block.json()['code'], 'PINK_CAB_WOMEN_ONLY')

        # Null pickup/destination handled safely; creates REQUESTED ride
        r1 = self.client.post(
            '/api/rides/request/',
            {'category': 'auto', 'pickup': None, 'destination': None, 'fare': 120},
            format='json',
        )
        self.assertEqual(r1.status_code, status.HTTP_201_CREATED)
        r1_id = r1.json()['dbId']
        self.assertEqual(r1.json()['status'], RideStatus.REQUESTED)
        self.assertIsNone(r1.json()['driver'])
        self.assertTrue(mock_push.called)

        # Second request cancels stale REQUESTED ride cleanly
        r2 = self.client.post(
            '/api/rides/request/',
            {
                'category': 'auto',
                'pickup': {'title': 'MACE', 'address': 'Kothamangalam', 'lat': 10.054, 'lng': 76.618},
                'destination': {'title': 'Lulu', 'address': 'Edappally', 'lat': 10.027, 'lng': 76.308},
                'fare': 140,
            },
            format='json',
        )
        self.assertEqual(r2.status_code, status.HTTP_201_CREATED)
        r2_id = r2.json()['dbId']
        self.assertEqual(Ride.objects.get(id=r1_id).status, RideStatus.CANCELLED)

        # Once accepted (in-flight), requesting another ride returns 409 Conflict instead of IntegrityError 500
        acc = self.driver_client.post(f'/api/rides/{r2_id}/accept/', {}, format='json')
        self.assertEqual(acc.status_code, status.HTTP_200_OK)

        r3 = self.client.post('/api/rides/request/', {'category': 'auto', 'fare': 100}, format='json')
        self.assertEqual(r3.status_code, status.HTTP_409_CONFLICT)

    @patch('api.views.push_telemetry_event')
    def test_ride_accept_auth_conflict_and_busy_driver_409(self, mock_push):
        r1 = self.client.post('/api/rides/request/', {'category': 'auto', 'fare': 150}, format='json')
        r1_id = r1.json()['dbId']

        # Customer / unauthenticated cannot accept
        self.assertEqual(APIClient().post(f'/api/rides/{r1_id}/accept/', {}, format='json').status_code, status.HTTP_401_UNAUTHORIZED)
        self.assertEqual(self.client.post(f'/api/rides/{r1_id}/accept/', {}, format='json').status_code, status.HTTP_401_UNAUTHORIZED)

        # First driver accepts -> 200
        acc1 = self.driver_client.post(f'/api/rides/{r1_id}/accept/', {}, format='json')
        self.assertEqual(acc1.status_code, status.HTTP_200_OK)
        self.assertEqual(acc1.json()['status'], RideStatus.ACCEPTED)
        self.assertTrue(mock_push.called)

        # Second driver trying to accept same ride -> 409
        acc2 = self.driver2_client.post(f'/api/rides/{r1_id}/accept/', {}, format='json')
        self.assertEqual(acc2.status_code, status.HTTP_409_CONFLICT)

        # Busy first driver trying to accept another customer's ride -> 409
        r2 = self.male_client.post('/api/rides/request/', {'category': 'auto', 'fare': 160}, format='json')
        r2_id = r2.json()['dbId']
        busy_acc = self.driver_client.post(f'/api/rides/{r2_id}/accept/', {}, format='json')
        self.assertEqual(busy_acc.status_code, status.HTTP_409_CONFLICT)

    @patch('api.views.push_telemetry_event')
    def test_ride_status_lifecycle_otp_settlement_and_terminal_guard(self, mock_push):
        req = self.client.post('/api/rides/request/', {'category': 'auto', 'fare': 200}, format='json')
        self.assertEqual(req.status_code, status.HTTP_201_CREATED)
        ride_id = req.json()['dbId']
        real_pin = req.json()['otpPin']

        # Detail & active ride must not expose hardcoded '4821'
        detail = self.client.get(f'/api/rides/{ride_id}/')
        self.assertEqual(detail.status_code, status.HTTP_200_OK)
        self.assertIsNone(detail.json()['otpPin'])
        self.assertTrue(detail.json()['otpRequired'])

        active = self.client.get('/api/rides/active/')
        self.assertEqual(active.status_code, status.HTTP_200_OK)
        self.assertIsNone(active.json()['activeRide']['otpPin'])

        # Cannot jump straight from REQUESTED to IN_PROGRESS
        bad_jump = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'IN_PROGRESS', 'pin': real_pin},
            format='json',
        )
        self.assertEqual(bad_jump.status_code, status.HTTP_409_CONFLICT)

        # Accept -> DRIVER_ARRIVED
        self.assertEqual(self.driver_client.post(f'/api/rides/{ride_id}/accept/', {}, format='json').status_code, status.HTTP_200_OK)
        arrived = self.driver_client.post(f'/api/rides/{ride_id}/update-status/', {'status': 'DRIVER_ARRIVED'}, format='json')
        self.assertEqual(arrived.status_code, status.HTTP_200_OK)
        ride_obj = Ride.objects.get(id=ride_id)
        self.assertIsNotNone(ride_obj.driver_arrived_at)

        # Reject wrong/legacy PIN ('4821' unless randomly equal, so force wrong pin)
        wrong_pin = '0000' if real_pin != '0000' else '9999'
        bad_pin = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'IN_PROGRESS', 'pin': wrong_pin},
            format='json',
        )
        self.assertEqual(bad_pin.status_code, status.HTTP_400_BAD_REQUEST)

        # Accept real OTP PIN
        started = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'IN_PROGRESS', 'pin': real_pin},
            format='json',
        )
        self.assertEqual(started.status_code, status.HTTP_200_OK)

        # Complete -> single settlement & single ledger entry
        comp1 = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'COMPLETED', 'distance_km': 7.5, 'duration_minutes': 22},
            format='json',
        )
        self.assertEqual(comp1.status_code, status.HTTP_200_OK)
        self.assertEqual(RideSettlement.objects.filter(ride_id=ride_id).count(), 1)
        self.assertEqual(DriverLedgerEntry.objects.filter(ride_id=ride_id, entry_type=LedgerEntryType.RIDE_EARNING).count(), 1)

        # Duplicate COMPLETED or transition out of terminal state -> 409 & no duplicate ledger entry
        comp2 = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'COMPLETED'},
            format='json',
        )
        self.assertEqual(comp2.status_code, status.HTTP_409_CONFLICT)
        self.assertEqual(DriverLedgerEntry.objects.filter(ride_id=ride_id, entry_type=LedgerEntryType.RIDE_EARNING).count(), 1)

        reopen = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'DRIVER_ARRIVED'},
            format='json',
        )
        self.assertEqual(reopen.status_code, status.HTTP_409_CONFLICT)

    @patch('api.views.push_telemetry_event')
    def test_cancel_and_reject_ride(self, mock_push):
        req = self.client.post('/api/rides/request/', {'category': 'auto', 'fare': 110}, format='json')
        ride_id = req.json()['dbId']

        rej = self.driver_client.post(f'/api/rides/{ride_id}/reject/', {}, format='json')
        self.assertEqual(rej.status_code, status.HTTP_200_OK)
        self.assertEqual(Ride.objects.get(id=ride_id).status, RideStatus.REQUESTED)

        canc = self.client.post(f'/api/rides/{ride_id}/cancel/', {'reason': 'Changed plans'}, format='json')
        self.assertEqual(canc.status_code, status.HTTP_200_OK)
        self.assertEqual(Ride.objects.get(id=ride_id).status, RideStatus.CANCELLED)
        self.assertEqual(RideCancellation.objects.filter(ride_id=ride_id).count(), 1)
        mock_push.assert_any_call(
            '/api/rides/status-update',
            {
                'rideId': ride_id,
                'status': 'CANCELLED',
                'driverId': '',
                'driverName': '',
            },
        )

        # Duplicate cancel on already-CANCELLED ride must return 409 without IntegrityError
        dup_canc = self.client.post(f'/api/rides/{ride_id}/cancel/', {'reason': 'Retry cancel'}, format='json')
        self.assertEqual(dup_canc.status_code, status.HTTP_409_CONFLICT)
        self.assertEqual(RideCancellation.objects.filter(ride_id=ride_id).count(), 1)

    @patch('api.views.push_telemetry_event')
    def test_cancel_completed_ride_returns_409(self, _mock_push):
        req = self.client.post('/api/rides/request/', {'category': 'auto', 'fare': 150}, format='json')
        self.assertEqual(req.status_code, status.HTTP_201_CREATED)
        ride_id = req.json()['dbId']
        real_pin = req.json()['otpPin']

        self.assertEqual(self.driver_client.post(f'/api/rides/{ride_id}/accept/', {}, format='json').status_code, status.HTTP_200_OK)
        self.assertEqual(
            self.driver_client.post(f'/api/rides/{ride_id}/update-status/', {'status': 'DRIVER_ARRIVED'}, format='json').status_code,
            status.HTTP_200_OK,
        )
        self.assertEqual(
            self.driver_client.post(f'/api/rides/{ride_id}/update-status/', {'status': 'IN_PROGRESS', 'pin': real_pin}, format='json').status_code,
            status.HTTP_200_OK,
        )
        self.assertEqual(
            self.driver_client.post(f'/api/rides/{ride_id}/update-status/', {'status': 'COMPLETED'}, format='json').status_code,
            status.HTTP_200_OK,
        )

        canc_completed = self.client.post(f'/api/rides/{ride_id}/cancel/', {'reason': 'Too late'}, format='json')
        self.assertEqual(canc_completed.status_code, status.HTTP_409_CONFLICT)
        self.assertEqual(Ride.objects.get(id=ride_id).status, RideStatus.COMPLETED)
        self.assertEqual(RideCancellation.objects.filter(ride_id=ride_id).count(), 0)

    def test_fare_estimation_and_coupons(self):
        fare_res = self.client.post(
            '/api/rides/estimate-fare/',
            {'pickup_lat': 10.054, 'pickup_lng': 76.618, 'dest_lat': 10.027, 'dest_lng': 76.308},
            format='json',
        )
        self.assertEqual(fare_res.status_code, status.HTTP_200_OK)
        self.assertGreater(len(fare_res.json()['estimates']), 0)

        coupons_res = self.client.get('/api/coupons/')
        self.assertEqual(coupons_res.status_code, status.HTTP_200_OK)
        self.assertEqual(coupons_res.json()[0]['code'], 'KERALAGO50')

        valid_coupon = self.client.post('/api/rides/apply-coupon/', {'code': 'KERALAGO50', 'fare': 100}, format='json')
        self.assertEqual(valid_coupon.status_code, status.HTTP_200_OK)
        self.assertEqual(valid_coupon.json()['discount'], 50.0)

        invalid_coupon = self.client.post('/api/rides/apply-coupon/', {'code': 'INVALID99', 'fare': 100}, format='json')
        self.assertEqual(invalid_coupon.status_code, status.HTTP_400_BAD_REQUEST)

    @override_settings(DEBUG=False)
    def test_wallet_topup_payment_order_and_webhook_hmac(self):
        bad_topup = self.client.post('/api/customer/wallet/topup/', {'amount': 0}, format='json')
        self.assertEqual(bad_topup.status_code, status.HTTP_400_BAD_REQUEST)

        good_topup = self.client.post('/api/customer/wallet/topup/', {'amount': 250}, format='json')
        self.assertEqual(good_topup.status_code, status.HTTP_200_OK)
        self.assertEqual(good_topup.json()['new_balance'], 250.0)

        order_res = self.client.post('/api/payments/create-order/', {'amount': 500}, format='json')
        self.assertEqual(order_res.status_code, status.HTTP_201_CREATED)
        self.assertEqual(order_res.json()['amount'], 50000)

        payload = {
            'event': 'payment.captured',
            'payload': {
                'payment': {
                    'entity': {
                        'id': 'pay_hmac_123',
                        'amount': 30000,
                        'contact': '+919847012345',
                    }
                }
            },
        }
        raw_body = json.dumps(payload).encode('utf-8')

        # Invalid HMAC rejected when DEBUG=False
        bad_wh = self.client.post(
            '/api/payments/webhook/',
            data=raw_body,
            content_type='application/json',
            HTTP_X_RAZORPAY_SIGNATURE='deadbeef',
        )
        self.assertEqual(bad_wh.status_code, status.HTTP_400_BAD_REQUEST)

        # Valid HMAC credits wallet & creates CustomerWalletTransaction
        valid_sig = hmac.new(
            key=RAZORPAY_WEBHOOK_SECRET.encode('utf-8'),
            msg=raw_body,
            digestmod=hashlib.sha256,
        ).hexdigest()
        good_wh = self.client.post(
            '/api/payments/webhook/',
            data=raw_body,
            content_type='application/json',
            HTTP_X_RAZORPAY_SIGNATURE=valid_sig,
        )
        self.assertEqual(good_wh.status_code, status.HTTP_200_OK)
        wallet = CustomerWallet.objects.get(user=self.customer)
        self.assertEqual(wallet.balance, Decimal('550.00'))
        self.assertTrue(CustomerWalletTransaction.objects.filter(wallet=wallet, gateway_reference='pay_hmac_123').exists())

        # Non-positive amount rejected
        zero_payload = json.dumps({
            'event': 'payment.captured',
            'payload': {'payment': {'entity': {'id': 'pay_zero', 'amount': 0, 'contact': '+919847012345'}}},
        }).encode('utf-8')
        zero_sig = hmac.new(
            key=RAZORPAY_WEBHOOK_SECRET.encode('utf-8'),
            msg=zero_payload,
            digestmod=hashlib.sha256,
        ).hexdigest()
        zero_wh = self.client.post(
            '/api/payments/webhook/',
            data=zero_payload,
            content_type='application/json',
            HTTP_X_RAZORPAY_SIGNATURE=zero_sig,
        )
        self.assertEqual(zero_wh.status_code, status.HTTP_400_BAD_REQUEST)

    def test_support_sos_ticket_and_reviews(self):
        sos_res = self.client.post(
            '/api/support/sos/',
            {'latitude': 10.054, 'longitude': 76.618, 'message': 'Unit test SOS'},
            format='json',
        )
        self.assertEqual(sos_res.status_code, status.HTTP_201_CREATED)
        self.assertEqual(SOSAlert.objects.count(), 1)

        ticket_res = self.client.post(
            '/api/support/ticket/',
            {'subject': 'Test Ticket', 'category': 'GENERAL', 'description': 'Unit test ticket'},
            format='json',
        )
        self.assertEqual(ticket_res.status_code, status.HTTP_201_CREATED)
        self.assertEqual(SupportTicket.objects.count(), 1)

        Ride.objects.create(
            customer=self.customer,
            driver=self.driver,
            vehicle_category=self.auto_cat,
            status=RideStatus.COMPLETED,
            estimated_fare=Decimal('100.00'),
        )
        rev_res = self.client.post(
            '/api/reviews/submit/',
            {'rating': 5, 'comment': 'Great ride'},
            format='json',
        )
        self.assertEqual(rev_res.status_code, status.HTTP_201_CREATED)
        self.assertEqual(Review.objects.count(), 1)
