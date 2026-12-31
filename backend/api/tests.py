import hashlib
import hmac
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from decimal import Decimal
from unittest.mock import patch
from threading import Barrier

from django.db import connections
from django.test import override_settings
from django.utils import timezone
from rest_framework import status
from rest_framework.test import APIClient, APITestCase, APITransactionTestCase

from accounts.authentication import generate_jwt_token
from accounts.models import (
    EmergencyContact,
    User,
    UserProfile,
    UserRole,
    UserSavedLocation,
)
from drivers.models import ApprovalStatus, DriverCurrentLocation, DriverProfile
from drivers.tests_helpers import create_verified_driver_evidence
from payments.models import (
    CustomerWallet,
    CustomerWalletTransaction,
    DriverLedgerEntry,
    LedgerEntryType,
)
from payments.services.razorpay_service import RAZORPAY_WEBHOOK_SECRET
from rides.models import (Coupon, FareConfig, Ride, RideCancellation, RideSettlement, RideStatus,
                          DriverGPSClock, RideOffer, OfferStatus, RideStop, StopType, TelemetryEvent)
from rides.services import dispatch
from support.models import Review, SOSAlert, SupportTicket
from vehicles.models import ServiceType, Vehicle, VehicleCategory


@override_settings(KYC_MANUAL_REVIEW_ENABLED=True, KYC_PROVIDER='MANUAL',
                   DISPATCH_SERVICE_BOUNDS='9,76,11,77')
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
            accuracy_meters=5,
            recorded_at=timezone.now(),
        )

        DriverGPSClock.objects.create(driver=self.driver_profile, last_fix_at=timezone.now())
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
        create_verified_driver_evidence(self.driver_profile, self.vehicle)
        self.vehicle2 = Vehicle.objects.create(driver=self.driver2_profile,
            category=self.auto_cat, registration_number='TEST-AUTO-2', make='Bajaj',
            model='Synthetic', manufacture_year=2023, capacity=3)
        create_verified_driver_evidence(self.driver2_profile, self.vehicle2)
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

    def _set_location(self, profile, lat='10.0540', lng='76.6185', *, when=None):
        when=when or timezone.now()
        loc, _ = DriverCurrentLocation.objects.update_or_create(driver=profile,
            defaults={'latitude':Decimal(lat),'longitude':Decimal(lng),'accuracy_meters':Decimal('5')})
        DriverCurrentLocation.objects.filter(pk=loc.pk).update(recorded_at=when)
        DriverGPSClock.objects.update_or_create(driver=profile,defaults={'last_fix_at':when})

    def _verified_partner(self, name, category, *, gender='FEMALE'):
        user=User.objects.create(email=f'{name}@example.invalid',full_name=name,role=UserRole.DRIVER,is_active=True)
        UserProfile.objects.create(user=user,gender=gender)
        profile=DriverProfile.objects.create(user=user,license_number='TEST-'+name,is_online=True)
        vehicle=Vehicle.objects.create(driver=profile,category=category,registration_number='TEST-'+name,
            make='Synthetic',model='Synthetic',manufacture_year=2023,capacity=3)
        create_verified_driver_evidence(profile,vehicle)
        self._set_location(profile)
        client=APIClient()
        client.credentials(HTTP_AUTHORIZATION=f'Bearer {generate_jwt_token(user)}')
        return user,profile,client

    def _tariff(self,category):
        if category.fare_configs.exists():
            return
        FareConfig.objects.create(category=category,base_fare=Decimal('30'),
            per_km_rate=Decimal('15'),per_minute_rate=Decimal('1.50'),
            minimum_fare=Decimal('30'),cancellation_fee=Decimal('15'),
            platform_commission_percent=Decimal('15'),effective_from=timezone.now()-timedelta(days=1))

    def _quote_payload(self, client, category='auto', *, pickup=None, destination=None, km='10', minutes=10):
        from payments.services.fare_service import resolve_category
        cat=resolve_category(category)
        self.assertIsNotNone(cat)
        self._tariff(cat)
        pickup=pickup or {'title':'Near Pickup','address':'Private pickup','lat':10.054,'lng':76.6185}
        destination=destination or {'title':'Near Drop','address':'Private destination','lat':10.06,'lng':76.63}
        with patch('payments.services.fare_service.server_route',return_value=(Decimal(km),minutes,'MOCK_ROUTES')):
            quote=client.post('/api/rides/estimate-fare/',{
                'category':category,'pickup_lat':pickup['lat'],'pickup_lng':pickup['lng'],
                'dest_lat':destination['lat'],'dest_lng':destination['lng']},format='json')
        self.assertEqual(quote.status_code,200,quote.data)
        return {'category':category,'pickup':pickup,'destination':destination,
            'quoteId':quote.data['estimates'][0]['quoteId'],'paymentMethod':'CASH'}

    def _book(self, client=None, **kwargs):
        client=client or self.client
        return client.post('/api/rides/request/',self._quote_payload(client,**kwargs),format='json')

    def test_health_check(self):
        anon = APIClient()
        res = anon.get('/api/health/')
        self.assertEqual(res.status_code, status.HTTP_200_OK)
        self.assertEqual(res.json()['status'], 'online')

    def test_auth_register_login_and_invalid_jwt(self):
        anon = APIClient()
        reg_res = anon.post(
            '/api/auth/register/',
            {'full_name': 'Test Rider', 'email': 'new@example.test', 'role': 'ADMIN'},
            format='json',
        )
        self.assertEqual(reg_res.status_code, status.HTTP_410_GONE)
        self.assertNotIn('token', reg_res.data)
        self.assertFalse(User.objects.filter(email='new@example.test').exists())
        login_res = anon.post('/api/auth/login/', {'email': self.customer.email}, format='json')
        self.assertEqual(login_res.status_code, status.HTTP_410_GONE)
        self.assertNotIn('token', login_res.data)
        anon.credentials(HTTP_AUTHORIZATION='Bearer invalid.jwt.token')
        self.assertEqual(anon.get('/api/customer/dashboard/').status_code, status.HTTP_401_UNAUTHORIZED)

    def test_send_and_verify_mock_mobile_and_email_otp(self):
        anon = APIClient()
        # Mobile-only OTP login is disabled
        send_res = anon.post(
            '/api/auth/send-otp/',
            {'mode': 'LOGIN', 'mobile_number': '+919999999999', 'role': 'USER'},
            format='json',
        )
        self.assertEqual(send_res.status_code, status.HTTP_400_BAD_REQUEST)

        verify_res = anon.post(
            '/api/auth/verify-otp/',
            {'mode': 'LOGIN', 'mobile_number': '+919999999999', 'otp': '9999', 'role': 'USER'},
            format='json',
        )
        self.assertEqual(verify_res.status_code, status.HTTP_400_BAD_REQUEST)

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
            {'mode': 'LOGIN', 'email': 'arun.kerala@example.com', 'otp': sent_otp, 'role': 'USER', 'challenge_id': email_send.data['challenge_id']},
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

        # Old access credentials are invalidated on a role change.
        self.assertEqual(self.driver_client.get('/api/auth/profile/').status_code, 401)
        self.driver_client.credentials(HTTP_AUTHORIZATION=f"Bearer {to_user.data['token']}")
        to_driver = self.driver_client.post('/api/auth/switch-role/', {'role': 'DRIVER'}, format='json')
        self.assertEqual(to_driver.status_code, status.HTTP_200_OK)
        self.assertEqual(to_driver.json()['role'], UserRole.DRIVER)

    def test_get_active_ride_dual_role_respects_active_role_and_query_param(self):
        # Dual-role user (`self.driver`) has an active customer ride (`r_cust`)
        # and a newer active driver ride (`r_drv`).
        r_cust = Ride.objects.create(
            customer=self.driver,
            driver=self.driver2,
            vehicle_category=self.auto_cat,
            status=RideStatus.ACCEPTED,
            estimated_fare=Decimal('85.00'),
        )
        Ride.objects.filter(id=r_cust.id).update(created_at=timezone.now() - timedelta(minutes=5))

        r_drv = Ride.objects.create(
            customer=self.customer,
            driver=self.driver,
            vehicle_category=self.auto_cat,
            vehicle=self.vehicle,
            status=RideStatus.IN_PROGRESS,
            estimated_fare=Decimal('130.00'),
        )

        # When user.role == DRIVER, returns r_drv
        self.driver.role = UserRole.DRIVER
        self.driver.save(update_fields=['role'])
        res_drv = self.driver_client.get('/api/rides/active/')
        self.assertEqual(res_drv.status_code, status.HTTP_200_OK)
        self.assertEqual(res_drv.json()['activeRide']['dbId'], str(r_drv.id))

        # Explicit ?role=USER overrides user.role == DRIVER and returns r_cust
        res_explicit_user = self.driver_client.get('/api/rides/active/?role=USER')
        self.assertEqual(res_explicit_user.status_code, status.HTTP_200_OK)
        self.assertEqual(res_explicit_user.json()['activeRide']['dbId'], str(r_cust.id))

        # When user.role == USER, returns r_cust even though r_drv is newer
        self.driver.role = UserRole.USER
        self.driver.save(update_fields=['role'])
        self.assertEqual(self.driver_client.get('/api/rides/active/').status_code, 401)
        self.driver_client.credentials(HTTP_AUTHORIZATION=f'Bearer {generate_jwt_token(self.driver)}')
        res_user = self.driver_client.get('/api/rides/active/')
        self.assertEqual(res_user.status_code, status.HTTP_200_OK)
        self.assertEqual(res_user.json()['activeRide']['dbId'], str(r_cust.id))

        # Explicit ?role=DRIVER overrides user.role == USER and returns r_drv
        res_explicit_drv = self.driver_client.get('/api/rides/active/?role=DRIVER')
        self.assertEqual(res_explicit_drv.status_code, status.HTTP_200_OK)
        self.assertEqual(res_explicit_drv.json()['activeRide']['dbId'], str(r_drv.id))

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


    def test_booking_rechecks_locked_customer_mode(self):
        payload=self._quote_payload(self.client)
        stale=User.objects.get(pk=self.customer.pk)
        User.objects.filter(pk=self.customer.pk).update(role=UserRole.DRIVER)
        # An already authenticated request captured the old role before a competing switch committed.
        simulated=APIClient()
        simulated.force_authenticate(user=stale)
        res=simulated.post('/api/rides/request/',payload,format='json')
        self.assertEqual(res.status_code,403,res.data)
        self.assertFalse(Ride.objects.filter(customer_id=stale.pk).exists())

    def test_current_trip_tracking_survives_compliance_expiry_but_no_new_offers(self):
        req=self._book();self.assertEqual(req.status_code,201,req.data)
        rid=req.data['dbId']
        self.assertEqual(self.driver_client.post(f'/api/rides/{rid}/accept/',{},format='json').status_code,200)
        DriverProfile.objects.filter(pk=self.driver_profile.pk).update(is_online=False,approval_status=ApprovalStatus.PENDING)
        self._set_location(self.driver_profile,when=timezone.now()-timedelta(seconds=5))
        fresh={'latitude':10.0541,'longitude':76.6185,'accuracy':4,'timestamp':int(timezone.now().timestamp()*1000)}
        with patch('api.views.transmit',return_value=True):
            loc=self.driver_client.post('/api/driver/location/update/',fresh,format='json')
        self.assertEqual(loc.status_code,200,loc.data)
        ticket=self.driver_client.post('/api/telemetry/ticket/',{},format='json')
        self.assertEqual(ticket.status_code,200,ticket.data)
        from django.conf import settings
        intro=APIClient().post('/api/telemetry/introspect/',{'ticket':ticket.data['ticket'],'rideId':rid},format='json',
                              HTTP_X_TELEMETRY_SECRET=settings.TELEMETRY_INTERNAL_SECRET)
        self.assertEqual(intro.status_code,200,intro.data)
        self.assertTrue(intro.data['member'])
        self.assertFalse(intro.data['online'])
        self.assertFalse(intro.data['offer'])
        self.assertEqual(self.driver_client.get('/api/driver/available-rides/').data['count'],0)
        self.assertEqual(self.driver_client.post(f'/api/rides/{rid}/cancel/',{'reason':'synthetic safety'},format='json').status_code,200)
        self._set_location(self.driver_profile,when=timezone.now()-timedelta(seconds=5))
        fresh['timestamp']=int(timezone.now().timestamp()*1000)
        self.assertEqual(self.driver_client.post('/api/driver/location/update/',fresh,format='json').status_code,403)

    def test_driver_duty_location_nearby_and_incoming(self):
        cust_toggle=self.client.post('/api/driver/duty/toggle/',{},format='json')
        self.assertEqual(cust_toggle.status_code,404)
        dash=self.driver_client.get('/api/driver/dashboard/')
        self.assertEqual(dash.status_code,200)
        self.assertTrue(dash.data['isDriver'])

        nearby=self.client.get('/api/drivers/nearby/?lat=10.054&lng=76.6185&radius=15')
        self.assertEqual(nearby.status_code,200)
        self.assertEqual(len(nearby.data['drivers']),1)
        self.assertNotEqual(nearby.data['drivers'][0]['driverId'],str(self.driver.pk))
        self.assertLessEqual(nearby.data['drivers'][0]['distanceKm'],2)

        self._set_location(self.driver_profile,when=timezone.now()-timedelta(minutes=10))
        nearby_stale=self.client.get('/api/drivers/nearby/?lat=10.054&lng=76.6185')
        self.assertEqual(nearby_stale.data['drivers'],[])
        loc_res=self.driver_client.post('/api/driver/location/update/',{
            'latitude':10.0542,'longitude':76.6185,'accuracy':4.0,
            'timestamp':int(timezone.now().timestamp()*1000)},format='json')
        self.assertEqual(loc_res.status_code,200,loc_res.data)
        self.assertEqual(len(self.client.get('/api/drivers/nearby/?lat=10.054&lng=76.6185').data['drivers']),1)

        self.assertFalse(self.driver_client.post('/api/driver/duty/toggle/',{},format='json').data['isOnline'])
        self.assertEqual(self.client.get('/api/drivers/nearby/?lat=10.054&lng=76.6185').data['drivers'],[])
        self.assertTrue(self.driver_client.post('/api/driver/duty/toggle/',{},format='json').data['isOnline'])
        self._set_location(self.driver_profile)

        # A database request alone is not a durable offer.
        phantom=Ride.objects.create(customer=self.male_customer,vehicle_category=self.auto_cat,estimated_fare=Decimal('90'))
        self.assertIsNone(self.driver_client.get('/api/driver/incoming-ride/').data['pendingOffer'])
        req=self._book()
        self.assertEqual(req.status_code,201,req.data)
        inc=self.driver_client.get('/api/driver/incoming-ride/')
        self.assertEqual(inc.status_code,200)
        self.assertEqual(inc.data['pendingOffer']['dbId'],req.data['dbId'])
        self.assertNotEqual(inc.data['pendingOffer']['dbId'],str(phantom.pk))
        self.assertNotIn('otpPin',inc.data['pendingOffer'])


    def test_ride_request_pink_guard_stale_cancel_and_409_in_flight(self):
        pink_block=self.male_client.post('/api/rides/request/',{'category':'pink'},format='json')
        self.assertEqual(pink_block.status_code,403)
        self.assertEqual(pink_block.data['code'],'PINK_CAB_WOMEN_ONLY')

        self.pink_cat.name='Pink Ride (Women)'
        self.pink_cat.display_order=0
        self.pink_cat.save()
        # No unrelated category substitution, even when Pink sorts first.
        unavailable=self.male_client.post('/api/rides/request/',{'category':'ride'},format='json')
        self.assertEqual(unavailable.status_code,400)
        standard=VehicleCategory.objects.create(name='Standard',code='STANDARD',service_type=ServiceType.STANDARD)
        ride_ok=self._book(self.male_client,category='ride')
        self.assertEqual(ride_ok.status_code,201,ride_ok.data)
        self.assertEqual(Ride.objects.get(pk=ride_ok.data['dbId']).vehicle_category_id,standard.pk)
        self.assertEqual(self.male_client.post(f"/api/rides/{ride_ok.data['dbId']}/cancel/",{},format='json').status_code,200)

        self.assertEqual(self.client.post('/api/rides/request/',{'category':'auto','pickup':None,'destination':None},format='json').status_code,400)
        r1=self._book()
        self.assertEqual(r1.status_code,201,r1.data)
        ride_id=r1.data['dbId']
        self.assertEqual(r1.data['status'],RideStatus.REQUESTED)
        self.assertIsNone(r1.data['driver'])
        self.assertIsNone(r1.data['otpPin'])
        offer=TelemetryEvent.objects.filter(path='/api/rides/dispatch',payload__rideId=ride_id).first()
        self.assertIsNotNone(offer)
        self.assertNotIn('otpPin',offer.payload)

        duplicate=self._book()
        self.assertEqual(duplicate.status_code,409,duplicate.data)
        self.assertEqual(Ride.objects.get(pk=ride_id).status,RideStatus.REQUESTED)

        # A genuinely expired request becomes terminal, without deleting financial history.
        now=timezone.now()
        Ride.objects.get(pk=ride_id).dispatch_attempts.update(deadline_at=now-timedelta(seconds=1),
            next_round_at=now-timedelta(seconds=1))
        self._set_location(self.driver_profile)
        r2=self._book()
        self.assertEqual(r2.status_code,201,r2.data)
        self.assertEqual(Ride.objects.get(pk=ride_id).status,RideStatus.CANCELLED)
        self.assertEqual(RideCancellation.objects.get(ride_id=ride_id).reason,'NO_DRIVER_AVAILABLE')
        self.assertTrue(Ride.objects.get(pk=ride_id).payments.exists())
        self.assertEqual(self.driver_client.post(f"/api/rides/{r2.data['dbId']}/accept/",{},format='json').status_code,200)
        self.assertEqual(self._book().status_code,409)


    def test_ride_accept_auth_conflict_and_busy_driver_409(self):
        self._set_location(self.driver2_profile)
        r1=self._book()
        self.assertEqual(r1.status_code,201,r1.data)
        rid=r1.data['dbId']
        self.assertEqual(RideOffer.objects.filter(attempt__ride_id=rid,status=OfferStatus.OPEN).count(),2)
        self.assertEqual(APIClient().post(f'/api/rides/{rid}/accept/',{},format='json').status_code,401)
        self.assertEqual(self.client.post(f'/api/rides/{rid}/accept/',{},format='json').status_code,401)
        acc1=self.driver_client.post(f'/api/rides/{rid}/accept/',{},format='json')
        self.assertEqual(acc1.status_code,200,acc1.data)
        self.assertEqual(acc1.data['status'],RideStatus.ACCEPTED)
        self.assertTrue(TelemetryEvent.objects.filter(path='/api/rides/status-update',payload__rideId=rid).exists())
        self.assertEqual(self.driver2_client.post(f'/api/rides/{rid}/accept/',{},format='json').status_code,409)
        r2=self._book(self.male_client)
        self.assertEqual(r2.status_code,201,r2.data)
        self.assertEqual(self.driver_client.post(f"/api/rides/{r2.data['dbId']}/accept/",{},format='json').status_code,409)

    @patch('api.views.push_telemetry_event')
    def test_ride_status_lifecycle_otp_settlement_and_terminal_guard(self, mock_push):
        req = self._book()
        self.assertEqual(req.status_code, status.HTTP_201_CREATED)
        ride_id = req.json()['dbId']
        self.assertIsNone(req.json()['otpPin'])

        # Detail & active ride must not expose hardcoded '4821'
        detail = self.client.get(f'/api/rides/{ride_id}/')
        self.assertEqual(detail.status_code, status.HTTP_200_OK)
        self.assertIsNone(detail.json()['otpPin'])
        self.assertTrue(detail.json()['otpRequired'])

        active = self.client.get('/api/rides/active/')
        self.assertEqual(active.status_code, status.HTTP_200_OK)
        self.assertIsNone(active.json()['activeRide']['otpPin'])

        # Unauthenticated or non-assigned driver cannot update ride status
        self.assertEqual(
            APIClient().post(f'/api/rides/{ride_id}/update-status/', {'status': 'DRIVER_ARRIVED'}, format='json').status_code,
            status.HTTP_401_UNAUTHORIZED,
        )
        self.assertEqual(
            self.driver_client.post(f'/api/rides/{ride_id}/update-status/', {'status': 'IN_PROGRESS', 'pin': '0000'}, format='json').status_code,
            status.HTTP_404_NOT_FOUND,
        )

        # Accept -> cannot jump straight from ACCEPTED to IN_PROGRESS or COMPLETED (409)
        self.assertEqual(self.driver_client.post(f'/api/rides/{ride_id}/accept/', {}, format='json').status_code, status.HTTP_200_OK)
        real_pin=self.client.get(f'/api/rides/{ride_id}/').data['otpPin']
        self.assertRegex(real_pin,r'^\d{4}$')
        bad_jump = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'IN_PROGRESS', 'pin': real_pin},
            format='json',
        )
        self.assertEqual(bad_jump.status_code, status.HTTP_409_CONFLICT)

        # Customer & unrelated driver cannot transition ride to DRIVER_ARRIVED / COMPLETED (403)
        self.assertEqual(
            self.client.post(f'/api/rides/{ride_id}/update-status/', {'status': 'DRIVER_ARRIVED'}, format='json').status_code,
            status.HTTP_403_FORBIDDEN,
        )
        self.assertEqual(
            self.driver2_client.post(f'/api/rides/{ride_id}/update-status/', {'status': 'DRIVER_ARRIVED'}, format='json').status_code,
            status.HTTP_404_NOT_FOUND,
        )

        # DRIVER_ARRIVED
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
        self.assertNotIn('completionOtp', started.json())

        # Customer sees 4-digit Arrival/Completion OTP while IN_PROGRESS; driver must never see it
        cust_detail = self.client.get(f'/api/rides/{ride_id}/')
        self.assertEqual(cust_detail.status_code, status.HTTP_200_OK)
        self.assertIsNone(cust_detail.json()['otpPin'])
        completion_pin = cust_detail.json()['completionOtp']
        self.assertIsNotNone(completion_pin)
        self.assertRegex(completion_pin, r'^\d{4}$')

        cust_active = self.client.get('/api/rides/active/')
        self.assertEqual(cust_active.status_code, status.HTTP_200_OK)
        self.assertEqual(cust_active.json()['activeRide']['completionOtp'], completion_pin)
        self.assertIsNone(cust_active.json()['activeRide']['otpPin'])

        drv_detail = self.driver_client.get(f'/api/rides/{ride_id}/')
        self.assertEqual(drv_detail.status_code, status.HTTP_200_OK)
        self.assertIsNone(drv_detail.json()['otpPin'])
        self.assertIsNone(drv_detail.json()['completionOtp'])

        drv_active = self.driver_client.get('/api/rides/active/')
        self.assertEqual(drv_active.status_code, status.HTTP_200_OK)
        self.assertIsNone(drv_active.json()['activeRide']['otpPin'])
        self.assertIsNone(drv_active.json()['activeRide']['completionOtp'])

        # Missing or wrong Arrival OTP -> 400 Bad Request, no settlement created
        missing_arrival = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'COMPLETED', 'distance_km': 7.5, 'duration_minutes': 22},
            format='json',
        )
        self.assertEqual(missing_arrival.status_code, status.HTTP_400_BAD_REQUEST)
        wrong_arrival_pin = '0000' if completion_pin != '0000' else '9999'
        wrong_arrival = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'COMPLETED', 'arrival_pin': wrong_arrival_pin},
            format='json',
        )
        self.assertEqual(wrong_arrival.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertEqual(RideSettlement.objects.filter(ride_id=ride_id).count(), 0)

        # Completion records earned value, not a withdrawable credit before receipt/capture.
        comp1 = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'COMPLETED', 'arrival_pin': completion_pin, 'distance_km': 7.5, 'duration_minutes': 22},
            format='json',
        )
        self.assertEqual(comp1.status_code, status.HTTP_200_OK)
        self.assertEqual(RideSettlement.objects.filter(ride_id=ride_id).count(), 1)
        self.assertEqual(DriverLedgerEntry.objects.filter(ride_id=ride_id, entry_type=LedgerEntryType.RIDE_EARNING).count(), 0)
        self.assertEqual(Ride.objects.get(id=ride_id).completion_pin, '')
        self.assertIsNone(self.client.get(f'/api/rides/{ride_id}/').json()['completionOtp'])

        # Duplicate COMPLETED cannot create another settlement or financial credit.
        comp2 = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'COMPLETED'},
            format='json',
        )
        self.assertEqual(comp2.status_code, status.HTTP_409_CONFLICT)
        self.assertEqual(DriverLedgerEntry.objects.filter(ride_id=ride_id, entry_type=LedgerEntryType.RIDE_EARNING).count(), 0)

        reopen = self.driver_client.post(
            f'/api/rides/{ride_id}/update-status/',
            {'status': 'DRIVER_ARRIVED'},
            format='json',
        )
        self.assertEqual(reopen.status_code, status.HTTP_409_CONFLICT)


    def test_cancel_and_reject_ride(self):
        req=self._book();self.assertEqual(req.status_code,201,req.data)
        rid=req.data['dbId']
        rej=self.driver_client.post(f'/api/rides/{rid}/reject/',{},format='json')
        self.assertEqual(rej.status_code,200,rej.data)
        self.assertEqual(Ride.objects.get(pk=rid).status,RideStatus.REQUESTED)
        self.assertEqual(RideOffer.objects.get(attempt__ride_id=rid,driver=self.driver).status,OfferStatus.DECLINED)
        self.assertIsNone(self.driver_client.get('/api/driver/incoming-ride/').data['pendingOffer'])
        canc=self.client.post(f'/api/rides/{rid}/cancel/',{'reason':'Changed plans','cancelled_by':'DRIVER'},format='json')
        self.assertEqual(canc.status_code,200,canc.data)
        self.assertEqual(Ride.objects.get(pk=rid).status,RideStatus.CANCELLED)
        self.assertEqual(RideCancellation.objects.get(ride_id=rid).cancelled_by,'USER')
        self.assertEqual(RideCancellation.objects.get(ride_id=rid).cancellation_charge,Decimal('0'))
        self.assertTrue(TelemetryEvent.objects.filter(path='/api/rides/status-update',payload__rideId=rid,payload__status='CANCELLED').exists())
        self.assertEqual(self.client.post(f'/api/rides/{rid}/cancel/',{},format='json').status_code,409)
        self.assertEqual(RideCancellation.objects.filter(ride_id=rid).count(),1)

    @patch('api.views.push_telemetry_event')
    def test_cancel_completed_ride_returns_409(self, _mock_push):
        req = self._book()
        self.assertEqual(req.status_code, status.HTTP_201_CREATED)
        ride_id = req.json()['dbId']
        self.assertIsNone(req.json()['otpPin'])

        # Another customer has an active REQUESTED ride that must never be touched by fallback
        other_req = self._book(self.male_client)
        self.assertEqual(other_req.status_code, status.HTTP_201_CREATED)
        other_ride_id = other_req.json()['dbId']

        self.assertEqual(self.driver_client.post(f'/api/rides/{ride_id}/accept/', {}, format='json').status_code, status.HTTP_200_OK)
        real_pin=self.client.get(f'/api/rides/{ride_id}/').data['otpPin']
        self.assertRegex(real_pin,r'^\d{4}$')
        self.assertEqual(
            self.driver_client.post(f'/api/rides/{ride_id}/update-status/', {'status': 'DRIVER_ARRIVED'}, format='json').status_code,
            status.HTTP_200_OK,
        )
        self.assertEqual(
            self.driver_client.post(f'/api/rides/{ride_id}/update-status/', {'status': 'IN_PROGRESS', 'pin': real_pin}, format='json').status_code,
            status.HTTP_200_OK,
        )
        completion_pin = self.client.get(f'/api/rides/{ride_id}/').json()['completionOtp']
        self.assertRegex(completion_pin, r'^\d{4}$')
        self.assertEqual(
            self.driver_client.post(
                f'/api/rides/{ride_id}/update-status/',
                {'status': 'COMPLETED', 'arrival_pin': completion_pin},
                format='json',
            ).status_code,
            status.HTTP_200_OK,
        )

        # Unauthenticated cancel -> 401
        self.assertEqual(APIClient().post(f'/api/rides/{ride_id}/cancel/', {}, format='json').status_code, status.HTTP_401_UNAUTHORIZED)

        # Cancelling completed ride by UUID or KL-TRIP prefix -> 409 and does NOT touch other customer's ride
        canc_completed = self.client.post(f'/api/rides/{ride_id}/cancel/', {'reason': 'Too late'}, format='json')
        self.assertEqual(canc_completed.status_code, status.HTTP_409_CONFLICT)

        prefix_code = f"KL-TRIP-{ride_id[:6].upper()}"
        canc_prefix = self.client.post(f'/api/rides/{prefix_code}/cancel/', {'reason': 'Too late prefix'}, format='json')
        self.assertEqual(canc_prefix.status_code, status.HTTP_409_CONFLICT)

        # Unknown / cross-user ride ID -> 404 (no global fallback)
        self.assertEqual(self.client.post('/api/rides/KL-TRIP-DEADBE/cancel/', {}, format='json').status_code, status.HTTP_404_NOT_FOUND)
        self.assertEqual(self.client.post(f'/api/rides/{other_ride_id}/cancel/', {}, format='json').status_code, status.HTTP_404_NOT_FOUND)
        self.assertEqual(self.client.get(f'/api/rides/{other_ride_id}/').status_code, status.HTTP_404_NOT_FOUND)
        self.assertEqual(self.client.get('/api/rides/KL-TRIP-DEADBE/').status_code, status.HTTP_404_NOT_FOUND)

        self.assertEqual(Ride.objects.get(id=ride_id).status, RideStatus.COMPLETED)
        self.assertEqual(Ride.objects.get(id=other_ride_id).status, RideStatus.REQUESTED)
        self.assertEqual(RideCancellation.objects.filter(ride_id=ride_id).count(), 0)

    @override_settings(TAZKI_ROUTES_API_KEY='', TAZKI_ALLOW_ESTIMATED_ROUTES=True)
    def test_fare_estimation_and_coupons(self):
        from payments.models import FareQuote

        coords = {'pickup_lat': 10.054, 'pickup_lng': 76.618, 'dest_lat': 10.027, 'dest_lng': 76.308}
        fare_res = self.client.post('/api/rides/estimate-fare/', {**coords, 'category': 'AUTO'}, format='json')
        self.assertEqual(fare_res.status_code, status.HTTP_200_OK, fare_res.data)
        estimate = fare_res.data['estimates'][0]
        quote = FareQuote.objects.get(pk=estimate['quoteId'])
        self.assertEqual(quote.customer_id, self.customer.id)
        self.assertEqual(quote.category_id, self.auto_cat.id)
        self.assertEqual(quote.gross_fare, Decimal(str(estimate['estimatedFare'])))
        self.assertEqual(quote.route_source, 'ESTIMATED_DEV')
        self.assertGreater(quote.expires_at, timezone.now())

        coupons_res = self.client.get('/api/coupons/')
        self.assertEqual(coupons_res.status_code, status.HTTP_200_OK)
        self.assertEqual(coupons_res.json()[0]['code'], 'KERALAGO50')

        valid_coupon = self.client.post('/api/rides/apply-coupon/', {'code': 'KERALAGO50', 'fare': 100}, format='json')
        self.assertEqual(valid_coupon.status_code, status.HTTP_200_OK)
        self.assertEqual(valid_coupon.json()['discount'], 50.0)
        coupon_quote = self.client.post('/api/rides/estimate-fare/',
            {**coords, 'category': 'AUTO', 'couponCode': 'KERALAGO50'}, format='json')
        self.assertEqual(coupon_quote.status_code, status.HTTP_200_OK, coupon_quote.data)
        discounted = FareQuote.objects.get(pk=coupon_quote.data['estimates'][0]['quoteId'])
        self.assertEqual(discounted.coupon_id, self.coupon.id)
        self.assertGreater(discounted.discount, 0)
        self.assertEqual(discounted.gross_fare, quote.gross_fare-discounted.discount)
        invalid_coupon = self.client.post('/api/rides/apply-coupon/', {'code': 'INVALID99', 'fare': 100}, format='json')
        self.assertEqual(invalid_coupon.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertEqual(self.client.post('/api/rides/estimate-fare/', {**coords, 'category': 'AUTO', 'couponCode': 'INVALID99'}, format='json').status_code, 400)
        with override_settings(TAZKI_ROUTES_API_KEY='', TAZKI_ALLOW_ESTIMATED_ROUTES=False):
            self.assertEqual(self.client.post('/api/rides/estimate-fare/', coords, format='json').status_code, 400)

    @override_settings(DEBUG=True, TAZKI_ONLINE_PAYMENTS_ENABLED=True, TAZKI_TEST_PAYMENTS_ENABLED=True,
                       TAZKI_WALLET_ENABLED=True, RAZORPAY_KEY_ID='rzp_test_fixture',
                       RAZORPAY_KEY_SECRET='synthetic-checkout-secret', RAZORPAY_WEBHOOK_SECRET='synthetic-webhook-secret')
    def test_wallet_topup_payment_order_and_webhook_hmac(self):
        from payments.models import MoneyPosting, PaymentIntent, PaymentWebhookEvent
        for amount in (0, 250):
            denied = self.client.post('/api/customer/wallet/topup/', {'amount': amount}, format='json')
            self.assertEqual(denied.status_code, status.HTTP_410_GONE)
        self.assertFalse(CustomerWalletTransaction.objects.filter(wallet__user=self.customer).exists())

        with patch('payments.services.razorpay_service.requests.post', side_effect=_mock_provider_order('order_wallet_test')) as provider:
            order_res = self.client.post('/api/payments/create-order/',
                {'purpose':'WALLET_TOPUP','amount':500,'idempotency_key':'wallet:hmac-test'},format='json')
        self.assertEqual(order_res.status_code, status.HTTP_201_CREATED, order_res.data)
        self.assertEqual(order_res.data['amount'],50000)
        self.assertEqual(provider.call_count,1)
        intent=PaymentIntent.objects.get(provider_order_id=order_res.data['orderId'])
        entity=_captured_entity(intent.provider_order_id,'pay_hmac_123',50000)
        raw_body=json.dumps({'event':'payment.captured','payload':{'payment':{'entity':entity}}}).encode()
        for signature in ('deadbeef','sandbox',''):
            rejected=APIClient().post('/api/payments/webhook/',raw_body,content_type='application/json',
                HTTP_X_RAZORPAY_SIGNATURE=signature,HTTP_X_RAZORPAY_EVENT_ID='evt_wrong')
            self.assertEqual(rejected.status_code,status.HTTP_403_FORBIDDEN)
        self.assertEqual(CustomerWallet.objects.get(user=self.customer).balance,0)
        # Missing contact is permitted because exact order binding, not phone data, determines owner.
        # Signed unknown orders and amounts are rejected even in DEBUG.
        self.assertEqual(_send_fixture_webhook({**entity,'order_id':'order_unknown'},'evt_unknown').status_code,404)
        self.assertEqual(_send_fixture_webhook({**entity,'amount':0},'evt_zero').status_code,400)
        self.assertEqual(_send_fixture_webhook({**entity,'amount':60000},'evt_wrong_amount').status_code,409)
        self.assertEqual(_send_fixture_webhook({**entity,'currency':'USD'},'evt_wrong_currency').status_code,409)
        self.assertEqual(CustomerWallet.objects.get(user=self.customer).balance,0)
        for event_id in ('evt_hmac_valid','evt_hmac_valid','evt_hmac_replay'):
            self.assertEqual(_send_fixture_webhook(entity,event_id).status_code,200)
        wallet=CustomerWallet.objects.get(user=self.customer)
        self.assertEqual(wallet.balance,Decimal(500))
        self.assertEqual(CustomerWalletTransaction.objects.filter(wallet=wallet,gateway_reference='pay_hmac_123').count(),1)
        self.assertEqual(MoneyPosting.objects.filter(intent=intent).count(),1)
        self.assertEqual(PaymentWebhookEvent.objects.filter(intent=intent).count(),2)

    def test_review_targets_selected_completed_trip(self):
        rides = [
            Ride.objects.create(customer=self.customer, driver=self.driver, vehicle_category=self.auto_cat,
                                status=RideStatus.COMPLETED, estimated_fare=Decimal('100.00'))
            for _ in range(2)
        ]
        for rating, ride in enumerate(rides, start=3):
            data = {'ride_id': str(ride.id), 'rating': rating}
            response = self.client.post('/api/reviews/submit/', data, format='json')
            self.assertEqual(response.status_code, status.HTTP_201_CREATED)
            review = Review.objects.get(ride=ride, reviewer=self.customer, reviewee=self.driver)
            self.assertEqual(review.rating, rating)
            self.assertEqual(review.comment, '')
            self.assertEqual(self.male_client.post('/api/reviews/submit/', data, format='json').status_code, 404)

    def test_driver_safety_actions(self):
        ride = Ride.objects.create(customer=self.customer, driver=self.driver, vehicle_category=self.auto_cat,
                                   status=RideStatus.IN_PROGRESS, estimated_fare=Decimal('100.00'))
        data = {'latitude': 9.97, 'longitude': 76.32, 'rideId': str(ride.id)}
        response = self.driver_client.post('/api/support/sos/', data, format='json')
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()['emergencyContactsNotified'], 0)
        alert = SOSAlert.objects.get(pk=response.json()['alertId'])
        self.assertEqual(alert.user, self.driver)
        self.assertEqual(alert.ride, ride)
        self.assertEqual(alert.latitude, Decimal('9.97'))
        ticket = self.driver_client.post('/api/support/ticket/', {
            'subject': 'Driver support', 'description': 'Payout question', 'category': 'GENERAL'
        }, format='json')
        self.assertEqual(ticket.status_code, 201)
        self.assertEqual(SupportTicket.objects.get().user, self.driver)

    def test_sos_requires_valid_position_and_identity(self):
        for data in [{}, {'latitude': 91, 'longitude': 0}, {'latitude': 0, 'longitude': 'NaN'}]:
            self.assertEqual(self.driver_client.post('/api/support/sos/', data, format='json').status_code, 400)
        for path in ['sos', 'ticket']:
            self.assertEqual(APIClient().post(f'/api/support/{path}/', {}, format='json').status_code, 401)
        self.assertFalse(SOSAlert.objects.exists())
        self.assertFalse(SupportTicket.objects.exists())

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


    def test_pink_cab_driver_enforcement_and_incoming_filtering(self):
        female_driver,_,female_client=self._verified_partner('pink-driver',self.pink_cat)
        pink_req=self._book(category='pink')
        self.assertEqual(pink_req.status_code,201,pink_req.data)
        rid=pink_req.data['dbId']
        self.assertEqual(APIClient().get('/api/driver/incoming-ride/').status_code,401)
        self.assertIsNone(self.driver_client.get('/api/driver/incoming-ride/').data['pendingOffer'])
        male_acc=self.driver_client.post(f'/api/rides/{rid}/accept/',{},format='json')
        self.assertEqual(male_acc.status_code,403,male_acc.data)
        self.assertEqual(male_acc.data['code'],'PINK_CAB_WOMEN_ONLY')
        inc=female_client.get('/api/driver/incoming-ride/')
        self.assertEqual(inc.status_code,200)
        self.assertEqual(inc.data['pendingOffer']['dbId'],rid)
        acc=female_client.post(f'/api/rides/{rid}/accept/',{},format='json')
        self.assertEqual(acc.status_code,200,acc.data)
        self.assertEqual(Ride.objects.get(pk=rid).driver_id,female_driver.pk)


    def test_request_ride_malformed_nested_null_and_type_guards(self):
        payload=self._quote_payload(self.client)
        malformed=[
            {'pickup':{'lat':None}}, {'pickup':{'title':None}},
            {'pickup':'bad-string'}, {'destination':'bad-string'},
            {'pickup':{'lat':91,'lng':76.6185}}, {'quoteId':None},
            {'quoteId':'bad-id'}, {'destination':{'lat':'NaN','lng':76.63}},
        ]
        for bad in malformed:
            res=self.client.post('/api/rides/request/',{**payload,**bad},format='json')
            self.assertEqual(res.status_code,400,f'Payload {bad}: {res.status_code} {res.data}')
        # Untrusted fare/distance/duration are ignored, never prices or zero/default routes.
        res=self.client.post('/api/rides/request/',{**payload,'fare':'bad','distanceKm':-100,'durationMinutes':999999},format='json')
        self.assertEqual(res.status_code,201,res.data)
        ride=Ride.objects.get(pk=res.data['dbId'])
        self.assertEqual(ride.estimated_fare,ride.fare_quote.gross_fare)
        self.assertEqual(ride.estimated_distance_km,ride.fare_quote.distance_km)
        self.assertEqual(ride.estimated_duration_minutes,ride.fare_quote.duration_minutes)

    def test_notify_user_accepts_channel_id_and_sound(self):
        from api.notifications import notify_user

        # Safely returns False when profile has no push token
        self.assertFalse(
            notify_user(self.customer, 'Test', 'No token', {'k': 'v'}, channel_id='ride-offers', sound='default')
        )

        UserProfile.objects.filter(user=self.customer).update(push_token='ExponentPushToken[test123]')
        self.customer.refresh_from_db()
        with patch('api.notifications.send_push_notification', return_value=True) as mock_send:
            ok = notify_user(
                self.customer,
                'Ride Alert',
                'Driver assigned',
                {'rideId': '123'},
                channel_id='ride-updates',
                sound='default',
            )
            self.assertTrue(ok)
            mock_send.assert_called_once_with(
                'ExponentPushToken[test123]',
                'Ride Alert',
                'Driver assigned',
                {'rideId': '123'},
                channel_id='ride-updates',
                sound='default',
            )


    def test_request_ride_dispatches_and_notifies_nearby_online_drivers(self):
        from rides.services.outbox import transmit_offer_push
        self._set_location(self.driver2_profile,'9.50','76.10')
        UserProfile.objects.filter(user=self.driver).update(push_token='ExpoPushToken[synthetic-driver]')
        req=self._book(km='30.2',minutes=45)
        self.assertEqual(req.status_code,201,req.data)
        rid=req.data['dbId']
        ride=Ride.objects.get(pk=rid)
        offers=RideOffer.objects.filter(attempt__ride=ride)
        self.assertEqual(list(offers.values_list('driver_id',flat=True)),[self.driver.pk])
        event=TelemetryEvent.objects.get(path='/api/rides/dispatch',payload__rideId=rid)
        self.assertEqual(event.payload['driverIds'],[str(self.driver.pk)])
        self.assertEqual(event.payload['driverNetEarnings'],float(ride.fare_quote.driver_net))
        self.assertEqual(event.payload['pickup']['address'],'')
        self.assertNotIn('customerName',event.payload)
        self.assertNotIn('otpPin',event.payload)
        self.assertNotIn('completionOtp',event.payload)
        push=TelemetryEvent.objects.get(path='push:ride-offer',payload__offerId=offers.first().pk)
        with patch('api.notifications.notify_user',return_value=True) as notify:
            self.assertTrue(transmit_offer_push(push.payload))
            call=notify.call_args
            self.assertEqual(call.args[0].pk,self.driver.pk)
            self.assertEqual(call.kwargs['channel_id'],'ride-offers')
            self.assertEqual(call.kwargs['sound'],'default')
            self.assertEqual(call.kwargs['data']['rideId'],rid)
            self.assertNotIn('otpPin',call.kwargs['data'])


    def test_driver_available_rides_feed_guards_filtering_earnings_and_sorting(self):
        self.assertEqual(APIClient().get('/api/driver/available-rides/').status_code,401)
        self.assertEqual(self.client.get('/api/driver/available-rides/').status_code,401)
        no_profile=User.objects.create(email='noprof@example.invalid',role=UserRole.DRIVER)
        no_client=APIClient();no_client.credentials(HTTP_AUTHORIZATION=f'Bearer {generate_jwt_token(no_profile)}')
        self.assertEqual(no_client.get('/api/driver/available-rides/').status_code,404)

        def customer_client(name):
            user=User.objects.create(email=f'{name}@example.invalid',role=UserRole.USER,is_active=True)
            UserProfile.objects.create(user=user,gender='FEMALE')
            client=APIClient();client.credentials(HTTP_AUTHORIZATION=f'Bearer {generate_jwt_token(user)}')
            return user,client
        cust3,client3=customer_client('third');cust4,client4=customer_client('fourth')
        cust5,client5=customer_client('fifth')
        _,_,female_client=self._verified_partner('pink-feed',self.pink_cat)
        near=self._book(km='5.5',minutes=14);self.assertEqual(near.status_code,201,near.data)
        farther=self._book(self.male_client,pickup={'title':'Farther','address':'Private','lat':10.064,'lng':76.6185},
                            km='6',minutes=16)
        self.assertEqual(farther.status_code,201,farther.data)
        far=self._book(client3,pickup={'title':'Far','address':'Private','lat':9.98,'lng':76.28},km='18',minutes=32)
        self.assertEqual(far.status_code,201,far.data)
        no_stop=Ride.objects.create(customer=cust4,vehicle_category=self.auto_cat,estimated_fare=Decimal('100'))
        pink=self._book(client5,category='pink')
        self.assertEqual(pink.status_code,201,pink.data)
        self.driver_profile.is_online=False;self.driver_profile.save(update_fields=['is_online'])
        self.assertEqual(self.driver_client.get('/api/driver/available-rides/').data,
                         {'isOnline':False,'hasActiveRide':False,'count':0,'rides':[]})
        self.driver_profile.is_online=True;self.driver_profile.save(update_fields=['is_online'])
        self._set_location(self.driver_profile)
        data=self.driver_client.get('/api/driver/available-rides/?lat=NaN&lng=999').data
        self.assertTrue(data['isOnline']);self.assertFalse(data['hasActiveRide'])
        self.assertEqual([r['dbId'] for r in data['rides']],[near.data['dbId'],farther.data['dbId']])
        self.assertNotIn(far.data['dbId'],[r['dbId'] for r in data['rides']])
        self.assertNotIn(str(no_stop.pk),[r['dbId'] for r in data['rides']])
        first=data['rides'][0]
        ride=Ride.objects.get(pk=near.data['dbId'])
        self.assertEqual(first['grossFare'],float(ride.fare_quote.gross_fare))
        self.assertEqual(first['driverNetEarnings'],float(ride.fare_quote.driver_net))
        self.assertEqual(first['tripDistanceKm'],5.5)
        self.assertLess(first['distanceToCustomerKm'],data['rides'][1]['distanceToCustomerKm'])
        self.assertEqual(first['pickup']['address'],'')
        self.assertNotIn('customerName',first)
        fem=female_client.get('/api/driver/available-rides/?lat=10.054&lng=76.6185').data
        self.assertEqual([r['dbId'] for r in fem['rides']],[pink.data['dbId']])
        acc=self.driver_client.post(f'/api/rides/{ride.pk}/accept/',{},format='json')
        self.assertEqual(acc.status_code,200,acc.data)
        self.assertEqual(acc.data['fare'],float(ride.fare_quote.gross_fare))
        self.assertEqual(acc.data['driverEarnings'],float(ride.fare_quote.driver_net))
        self.assertEqual(acc.data['distanceKm'],5.5)
        self.assertEqual(acc.data['durationMins'],14)
        self.assertEqual(acc.data['pickup']['title'],'Near Pickup')
        self.assertEqual(acc.data['destination']['title'],'Near Drop')
        self.assertEqual(acc.data['customer']['name'],'Arun Kumar')
        self.assertNotIn('otpPin',acc.data);self.assertNotIn('completionOtp',acc.data)
        self.assertEqual(self.driver_client.get('/api/driver/available-rides/').data,
                         {'isOnline':True,'hasActiveRide':True,'count':0,'rides':[]})

# Independent, deterministic finance fixtures. Provider requests always mocked.
def _quoted_ride(customer, driver, category, gross, ride_status=RideStatus.COMPLETED,
                 payment_method='CASH', create_payment=True):
    from payments.models import FareQuote, Payment
    from payments.services.fare_service import consume_quote

    gross=Decimal(str(gross))
    now=timezone.now()
    cfg=FareConfig.objects.create(category=category,base_fare=gross,per_km_rate=0,per_minute_rate=0,
        minimum_fare=gross,cancellation_fee=0,platform_commission_percent=15,effective_from=now-timedelta(minutes=1))
    comm=(gross*Decimal('0.15')).quantize(Decimal('0.01'))
    quote=FareQuote.objects.create(customer=customer,category=category,fare_config=cfg,pickup_lat=Decimal('10.054'),
        pickup_lng=Decimal('76.618'),dest_lat=Decimal('10.073'),dest_lng=Decimal('76.635'),
        distance_km=Decimal('2'),duration_minutes=10,route_source='ESTIMATED_DEV',base_fare=gross,
        distance_charge=0,duration_charge=0,discount=0,gross_fare=gross,platform_commission=comm,
        driver_net=gross-comm,expires_at=now+timedelta(minutes=5))
    ride=Ride.objects.create(customer=customer,driver=driver,vehicle_category=category,status=ride_status,
        estimated_fare=gross,estimated_distance_km=quote.distance_km,estimated_duration_minutes=quote.duration_minutes,
        final_fare=gross if ride_status==RideStatus.COMPLETED else None,
        started_at=now-timedelta(minutes=2),completed_at=now if ride_status==RideStatus.COMPLETED else None)
    consume_quote(quote,ride)
    if ride_status==RideStatus.COMPLETED:
        RideSettlement.objects.create(ride=ride,gross_fare=gross,platform_commission=comm,driver_net_earnings=gross-comm)
    elif ride_status==RideStatus.IN_PROGRESS:
        ride.set_completion_pin('8123')
        ride.save(update_fields=['completion_pin','completion_pin_hash'])
    if create_payment:
        Payment.objects.create(ride=ride,amount=gross,payment_method=payment_method)
    return ride


def _mock_provider_order(order_id):
    from unittest.mock import Mock
    def create(*args, **kwargs):
        sent=kwargs['json']
        return Mock(json=lambda:{'id':order_id,'amount':sent['amount'],'currency':'INR','receipt':sent['receipt']})
    return create


def _captured_entity(order_id,payment_id,amount_paise):
    return {'id':payment_id,'order_id':order_id,'amount':amount_paise,'currency':'INR','status':'captured','captured':True}


def _fixture_signature(order_id,payment_id):
    return hmac.new(b'synthetic-checkout-secret',f'{order_id}|{payment_id}'.encode(),hashlib.sha256).hexdigest()


def _send_fixture_webhook(entity,event_id):
    raw=json.dumps({'event':'payment.captured','payload':{'payment':{'entity':entity}}}).encode()
    sig=hmac.new(b'synthetic-webhook-secret',raw,hashlib.sha256).hexdigest()
    return APIClient().post('/api/payments/webhook/',raw,content_type='application/json',
        HTTP_X_RAZORPAY_SIGNATURE=sig,HTTP_X_RAZORPAY_EVENT_ID=event_id)


def _fixture_users(suffix):
    customer=User.objects.create(mobile_number=f'+9198470{suffix}',email=f'cust{suffix}@example.test',
        full_name='Synthetic Customer',role=UserRole.USER,is_active=True)
    driver=User.objects.create(mobile_number=f'+9194471{suffix}',email=f'drv{suffix}@example.test',
        full_name='Synthetic Driver',role=UserRole.DRIVER,is_active=True)
    UserProfile.objects.create(user=customer,gender='FEMALE')
    UserProfile.objects.create(user=driver,gender='MALE')
    DriverProfile.objects.create(user=driver,license_number=f'KL-TEST-{suffix}',approval_status=ApprovalStatus.APPROVED)
    cat=VehicleCategory.objects.create(name='Auto Finance',code=f'AUTO_{suffix}',service_type=ServiceType.AUTO,
        description='Auto',capacity=3,is_active=True)
    return customer,driver,cat


def _api_with_token(token):
    c=APIClient()
    c.credentials(HTTP_AUTHORIZATION=f'Bearer {token}')
    return c


class ConcurrentRideCompletionTests(APITransactionTestCase):
    @patch('api.views.push_telemetry_event')
    @patch('api.views.notify_user')
    def test_concurrent_complete_creates_single_ledger_entry(self, _mock_notify, _mock_push):
        """One completed-trip earning snapshot; no cash-out until verified collection."""
        from payments.models import MoneyPosting, PaymentStatus, Payment
        from threading import Barrier
        customer,driver,cat=_fixture_users('55555')
        ride=_quoted_ride(customer,driver,cat,200,ride_status=RideStatus.IN_PROGRESS)
        drv_token=generate_jwt_token(driver)
        barrier=Barrier(2)

        def call_complete():
            connections.close_all()
            try:
                c=_api_with_token(drv_token)
                barrier.wait(timeout=10)
                return c.post(f'/api/rides/{ride.id}/update-status/',
                    {'status':'COMPLETED','arrival_pin':'8123','distance_km':999,'duration_minutes':999},format='json').status_code
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            codes=sorted(pool.map(lambda _:call_complete(),range(2)))
        self.assertEqual(codes,[200,409])
        self.assertEqual(RideSettlement.objects.filter(ride_id=ride.id).count(),1)
        self.assertEqual(RideSettlement.objects.get(ride=ride).driver_net_earnings,Decimal(170))
        self.assertFalse(DriverLedgerEntry.objects.filter(ride_id=ride.id).exists())
        self.assertFalse(MoneyPosting.objects.filter(ride=ride).exists())
        self.assertFalse(Payment.objects.filter(ride=ride,status=PaymentStatus.SUCCESS).exists())
        ride.refresh_from_db()
        self.assertEqual(ride.final_fare,Decimal(200))
        self.assertIsNone(ride.actual_distance_km)
        self.assertLess(ride.actual_duration_minutes,999)


    @override_settings(KYC_MANUAL_REVIEW_ENABLED=True,KYC_PROVIDER='MANUAL',DISPATCH_SERVICE_BOUNDS='9,76,11,77')
    def test_concurrent_same_ride_accept_and_same_driver_two_rides_return_200_and_409(self):
        from django.db import connection
        if connection.vendor!='postgresql':
            self.skipTest('PostgreSQL row-lock test')
        category=VehicleCategory.objects.create(name='Auto',code='AUTO_CONC',service_type=ServiceType.AUTO)
        def verified_driver(name):
            user=User.objects.create(email=f'{name}@example.invalid',role=UserRole.DRIVER,is_active=True)
            profile=DriverProfile.objects.create(user=user,license_number='TEST-'+name,is_online=True)
            vehicle=Vehicle.objects.create(driver=profile,category=category,registration_number='TEST-'+name,
                make='Synthetic',model='Synthetic',manufacture_year=2023,capacity=3)
            create_verified_driver_evidence(profile,vehicle)
            DriverCurrentLocation.objects.create(driver=profile,latitude=Decimal('10.054'),longitude=Decimal('76.6185'),accuracy_meters=5)
            DriverGPSClock.objects.create(driver=profile,last_fix_at=timezone.now())
            return user
        a=verified_driver('concurrent-a');b=verified_driver('concurrent-b')
        def create_ride(name):
            customer=User.objects.create(email=f'{name}@example.invalid',role=UserRole.USER,is_active=True)
            ride=Ride.objects.create(customer=customer,vehicle_category=category,estimated_fare=Decimal('150'))
            RideStop.objects.create(ride=ride,stop_type=StopType.PICKUP,latitude=Decimal('10.054'),longitude=Decimal('76.6185'),address='Synthetic pickup')
            RideStop.objects.create(ride=ride,stop_type=StopType.DESTINATION,latitude=Decimal('10.06'),longitude=Decimal('76.63'),address='Synthetic drop')
            attempt=dispatch.start_attempt(ride)
            self.assertEqual(dispatch.advance_attempt(attempt.pk),2)
            return ride
        ride_a=create_ride('concurrent-customer-a')
        ride_b=create_ride('concurrent-customer-b')
        ride_c=create_ride('concurrent-customer-c')
        tok1=generate_jwt_token(a);tok2=generate_jwt_token(b)
        def race(pairs):
            barrier=Barrier(2)
            def accept_with(pair):
                token,ride_uuid=pair
                connections.close_all()
                try:
                    client=APIClient();client.credentials(HTTP_AUTHORIZATION=f'Bearer {token}')
                    barrier.wait(8)
                    return client.post(f'/api/rides/{ride_uuid}/accept/',{},format='json').status_code
                finally: connections.close_all()
            with ThreadPoolExecutor(max_workers=2) as pool:
                return sorted(list(pool.map(accept_with,pairs)))
        self.assertEqual(race([(tok1,ride_a.pk),(tok2,ride_a.pk)]),[200,409])
        ride_a.refresh_from_db()
        free_tok=tok2 if ride_a.driver_id==a.pk else tok1
        self.assertEqual(race([(free_tok,ride_b.pk),(free_tok,ride_c.pk)]),[200,409])
        self.assertEqual(Ride.objects.filter(status=RideStatus.ACCEPTED,driver_id__in=[a.pk,b.pk]).count(),2)

    @override_settings(TAZKI_ONLINE_PAYMENTS_ENABLED=True, TAZKI_TEST_PAYMENTS_ENABLED=True,
                       RAZORPAY_KEY_ID='rzp_test_fixture', RAZORPAY_KEY_SECRET='synthetic-checkout-secret',
                       RAZORPAY_WEBHOOK_SECRET='synthetic-webhook-secret')
    def test_concurrent_pay_cash_vs_verify_payment_serializes_cleanly(self):
        from payments.models import MoneyPosting, Payment, PaymentIntent, PaymentMethod, PaymentStatus
        from threading import Barrier
        from unittest.mock import Mock
        customer,driver,cat=_fixture_users('77771')
        cust_token=generate_jwt_token(customer)
        drv_token=generate_jwt_token(driver)

        for idx,with_intent in enumerate((True,False)):
            ride=_quoted_ride(customer,driver,cat,220,payment_method=PaymentMethod.UPI,create_payment=with_intent)
            order_id=f'order_conc_{idx}'
            payment_id=f'pay_conc_{idx}'
            if with_intent:
                with patch('payments.services.razorpay_service.requests.post',side_effect=_mock_provider_order(order_id)):
                    res=_api_with_token(cust_token).post('/api/payments/create-order/',
                        {'ride_id':str(ride.id),'purpose':'RIDE_PAYMENT','idempotency_key':f'order:conc:{idx}'},format='json')
                    self.assertEqual(res.status_code,201,res.data)
                self.assertTrue(PaymentIntent.objects.filter(ride=ride,provider_order_id=order_id).exists())
            barrier=Barrier(2)
            def call_pay_cash():
                connections.close_all()
                try:
                    c=_api_with_token(cust_token)
                    barrier.wait(timeout=10)
                    return c.post(f'/api/rides/{ride.id}/pay-cash/',{},format='json')
                finally:
                    connections.close_all()
            def call_verify():
                connections.close_all()
                try:
                    c=_api_with_token(cust_token)
                    barrier.wait(timeout=10)
                    return c.post('/api/payments/verify/',{'razorpay_order_id':order_id,'razorpay_payment_id':payment_id,
                        'razorpay_signature':_fixture_signature(order_id,payment_id),'purpose':'RIDE_PAYMENT','ride_id':str(ride.id)},format='json')
                finally:
                    connections.close_all()
            entity=_captured_entity(order_id,payment_id,22000)
            with patch('payments.services.razorpay_service.requests.get',return_value=Mock(json=lambda:entity)) as mocked_fetch:
                connections.close_all()
                with ThreadPoolExecutor(max_workers=2) as pool:
                    cash_fut=pool.submit(call_pay_cash)
                    verify_fut=pool.submit(call_verify)
                    cash_res,verify_res=cash_fut.result(),verify_fut.result()
                if with_intent:
                    self.assertEqual(cash_res.status_code,409,cash_res.data)
                    self.assertEqual(verify_res.status_code,200,verify_res.data)
                    self.assertEqual(mocked_fetch.call_count,1)
                    self.assertEqual(Payment.objects.get(ride=ride,status=PaymentStatus.SUCCESS).payment_method,PaymentMethod.UPI)
                else:
                    self.assertEqual(cash_res.status_code,200,cash_res.data)
                    self.assertEqual(cash_res.data['paymentStatus'],PaymentStatus.PENDING)
                    self.assertEqual(verify_res.status_code,404,verify_res.data)
                    self.assertFalse(mocked_fetch.called)
                    self.assertFalse(Payment.objects.filter(ride=ride,status=PaymentStatus.SUCCESS).exists())
                    self.assertFalse(MoneyPosting.objects.filter(ride=ride).exists())
                    confirm=_api_with_token(drv_token).post(f'/api/rides/{ride.id}/confirm-cash/',{},format='json')
                    self.assertEqual(confirm.status_code,200,confirm.data)
                    self.assertEqual(Payment.objects.get(ride=ride,status=PaymentStatus.SUCCESS).payment_method,PaymentMethod.CASH)
            self.assertEqual(Payment.objects.filter(ride=ride,status=PaymentStatus.SUCCESS).count(),1)
            self.assertEqual(MoneyPosting.objects.filter(ride=ride).count(),1)

    def test_concurrent_pay_cash_twice_with_zero_payments_returns_paid_and_already_paid(self):
        """Passenger selection is pending; repeated actual driver receipt posts only once."""
        from payments.models import MoneyPosting, Payment, PaymentMethod, PaymentStatus
        from threading import Barrier
        customer,driver,cat=_fixture_users('77772')
        ride=_quoted_ride(customer,driver,cat,190,create_payment=False)
        cust_token=generate_jwt_token(customer)
        drv_token=generate_jwt_token(driver)

        def race(token,url):
            barrier=Barrier(2)
            def call(_):
                connections.close_all()
                try:
                    c=_api_with_token(token)
                    barrier.wait(timeout=10)
                    return c.post(url,{},format='json')
                finally:
                    connections.close_all()
            with ThreadPoolExecutor(max_workers=2) as pool:
                return list(pool.map(call,range(2)))
        results=race(cust_token,f'/api/rides/{ride.id}/pay-cash/')
        self.assertEqual([r.status_code for r in results],[200,200])
        self.assertEqual([r.data['paymentStatus'] for r in results],[PaymentStatus.PENDING]*2)
        self.assertEqual(Payment.objects.filter(ride=ride).count(),1)
        self.assertFalse(MoneyPosting.objects.filter(ride=ride).exists())

        results=race(drv_token,f'/api/rides/{ride.id}/confirm-cash/')
        self.assertEqual([r.status_code for r in results],[200,200])
        self.assertEqual([r.data['paymentStatus'] for r in results],[PaymentStatus.SUCCESS]*2)
        self.assertEqual(Payment.objects.filter(ride=ride,status=PaymentStatus.SUCCESS,payment_method=PaymentMethod.CASH).count(),1)
        post=MoneyPosting.objects.get(ride=ride)
        self.assertEqual(post.cash_held_delta,190)
        self.assertEqual(post.driver_available_delta,0)
        self.assertEqual(post.driver_debt_delta,Decimal('28.50'))


@override_settings(TAZKI_ONLINE_PAYMENTS_ENABLED=True, TAZKI_TEST_PAYMENTS_ENABLED=True,
                   RAZORPAY_KEY_ID='rzp_test_fixture', RAZORPAY_KEY_SECRET='synthetic-checkout-secret',
                   RAZORPAY_WEBHOOK_SECRET='synthetic-webhook-secret')
class PaymentGatewayAndCODTests(APITestCase):
    def setUp(self):
        self.customer,self.driver,self.cat=_fixture_users('01122')
        self.cust_client=_api_with_token(generate_jwt_token(self.customer))
        self.drv_client=_api_with_token(generate_jwt_token(self.driver))

    def _order(self,ride,order_id):
        with patch('payments.services.razorpay_service.requests.post',side_effect=_mock_provider_order(order_id)):
            response=self.cust_client.post('/api/payments/create-order/',
                {'ride_id':str(ride.id),'purpose':'RIDE_PAYMENT','amount':1,'idempotency_key':f'order:{ride.id}'},format='json')
        self.assertEqual(response.status_code,201,response.data)
        self.assertEqual(response.data['orderId'],order_id)
        self.assertEqual(response.data['amount'],int(ride.final_fare*100))
        self.assertFalse(response.data['isSandbox'])
        return response

    def _callback(self,ride,order_id,payment_id):
        return {'razorpay_order_id':order_id,'razorpay_payment_id':payment_id,
                'razorpay_signature':_fixture_signature(order_id,payment_id),'purpose':'RIDE_PAYMENT','ride_id':str(ride.id)}

    def test_upi_order_verify_and_idempotency_for_ride(self):
        from payments.models import Payment, PaymentMethod, PaymentStatus, MoneyPosting, PaymentIntent
        from unittest.mock import Mock
        ride=_quoted_ride(self.customer,self.driver,self.cat,150,payment_method=PaymentMethod.UPI)
        order_id,payment_id='order_rzp_12345','pay_rzp_999'
        self._order(ride,order_id)
        callback=self._callback(ride,order_id,payment_id)
        bad=self.cust_client.post('/api/payments/verify/',{**callback,'razorpay_signature':'wrong_sig'},format='json')
        self.assertEqual(bad.status_code,403)
        # Valid signature alone never marks a pending authorization paid.
        entity=_captured_entity(order_id,payment_id,15000)
        with patch('payments.services.razorpay_service.requests.get',return_value=Mock(json=lambda:{**entity,'status':'authorized','captured':False})):
            self.assertEqual(self.cust_client.post('/api/payments/verify/',callback,format='json').status_code,409)
        self.assertFalse(MoneyPosting.objects.filter(ride=ride).exists())
        with patch('payments.services.razorpay_service.requests.get',return_value=Mock(json=lambda:entity)):
            for _ in range(2):
                res=self.cust_client.post('/api/payments/verify/',callback,format='json')
                self.assertEqual(res.status_code,200,res.data)
                self.assertEqual(res.data['paymentStatus'],PaymentStatus.SUCCESS)
        self.assertEqual(_send_fixture_webhook(entity,'evt:ride'.replace(':','_')).status_code,200)
        self.assertEqual(Payment.objects.filter(ride=ride,status=PaymentStatus.SUCCESS).count(),1)
        self.assertEqual(PaymentIntent.objects.get(ride=ride).provider_payment_id,payment_id)
        post=MoneyPosting.objects.get(ride=ride)
        self.assertEqual(post.driver_available_delta,Decimal('127.50'))
        self.assertEqual(post.driver_debt_delta,0)

    def test_cash_on_delivery_confirmation_by_driver(self):
        from payments.models import PaymentMethod,PaymentStatus,MoneyPosting
        ride=_quoted_ride(self.customer,self.driver,self.cat,95)
        self.assertEqual(self.cust_client.post(f'/api/rides/{ride.id}/confirm-cash/',{},format='json').status_code,403)
        for _ in range(2):
            confirmed=self.drv_client.post(f'/api/rides/{ride.id}/confirm-cash/',{},format='json')
            self.assertEqual(confirmed.status_code,200,confirmed.data)
            self.assertEqual(confirmed.data['paymentStatus'],PaymentStatus.SUCCESS)
            self.assertEqual(confirmed.data['paymentMethod'],PaymentMethod.CASH)
        post=MoneyPosting.objects.get(ride=ride)
        self.assertEqual(post.driver_available_delta,0)
        self.assertEqual(post.cash_held_delta,95)
        self.assertEqual(post.driver_debt_delta,Decimal('14.25'))

    def test_customer_pay_cash_settlement_and_guards(self):
        from payments.models import Payment,PaymentMethod,PaymentStatus,MoneyPosting
        other=User.objects.create(mobile_number='+919847009988',full_name='Other',role=UserRole.USER)
        other_client=_api_with_token(generate_jwt_token(other))
        in_progress=_quoted_ride(self.customer,self.driver,self.cat,120,ride_status=RideStatus.IN_PROGRESS)
        url=f'/api/rides/{in_progress.id}/pay-cash/'
        self.assertEqual(APIClient().post(url,{},format='json').status_code,401)
        self.assertEqual(self.drv_client.post(url,{},format='json').status_code,403)
        self.assertEqual(other_client.post(url,{},format='json').status_code,404)
        self.assertEqual(self.cust_client.post(url,{},format='json').status_code,409)

        ride=_quoted_ride(self.customer,self.driver,self.cat,140,payment_method=PaymentMethod.UPI)
        url=f'/api/rides/{ride.id}/pay-cash/'
        self.assertEqual(self.cust_client.post(f'/api/rides/{ride.id}/confirm-cash/',{},format='json').status_code,403)
        for _ in range(2):
            res=self.cust_client.post(url,{},format='json')
            self.assertEqual(res.status_code,200,res.data)
            self.assertEqual(res.data['status'],'awaiting_driver_confirmation')
            self.assertEqual(res.data['paymentStatus'],PaymentStatus.PENDING)
            self.assertEqual(res.data['paymentMethod'],PaymentMethod.CASH)
            self.assertEqual(res.data['amount'],140.0)
        self.assertFalse(MoneyPosting.objects.filter(ride=ride).exists())
        self.assertEqual(self.cust_client.post('/api/payments/create-order/',
            {'purpose':'RIDE_PAYMENT','ride_id':str(ride.id),'idempotency_key':'cash-selected-ride'},format='json').status_code,409)
        confirmed=self.drv_client.post(f'/api/rides/{ride.id}/confirm-cash/',{},format='json')
        self.assertEqual(confirmed.status_code,200)
        self.assertEqual(confirmed.data['paymentStatus'],PaymentStatus.SUCCESS)
        self.assertEqual(self.cust_client.post(url,{},format='json').data['paymentStatus'],PaymentStatus.SUCCESS)
        self.assertEqual(MoneyPosting.objects.filter(ride=ride).count(),1)

        upi_paid=_quoted_ride(self.customer,self.driver,self.cat,180,payment_method=PaymentMethod.UPI)
        order_id,payment_id='order_paid_1','pay_paid_1'
        self._order(upi_paid,order_id)
        self.assertEqual(_send_fixture_webhook(_captured_entity(order_id,payment_id,18000),'evt_paid1').status_code,200)
        self.assertEqual(self.cust_client.post(f'/api/rides/{upi_paid.id}/pay-cash/',{},format='json').status_code,409)
        self.assertEqual(Payment.objects.filter(ride=upi_paid,status=PaymentStatus.SUCCESS).count(),1)
        legacy=Ride.objects.create(customer=self.customer,driver=self.driver,vehicle_category=self.cat,
            status=RideStatus.COMPLETED,estimated_fare=10,final_fare=10)
        self.assertEqual(self.cust_client.post(f'/api/rides/{legacy.id}/pay-cash/',{},format='json').status_code,409)
        self.assertFalse(MoneyPosting.objects.filter(ride=legacy).exists())

    def test_non_customer_cannot_create_or_verify_ride_payment(self):
        other=User.objects.create(mobile_number='+919847008877',full_name='Other',role=UserRole.USER)
        other_client=_api_with_token(generate_jwt_token(other))
        ride=_quoted_ride(self.customer,self.driver,self.cat,160)
        order_id,payment_id='order_unauth_1','pay_unauth_1'
        self._order(ride,order_id)
        create={'ride_id':str(ride.id),'purpose':'RIDE_PAYMENT','idempotency_key':'unauthorized:order'}
        callback=self._callback(ride,order_id,payment_id)
        for client,create_code,verify_code in [(APIClient(),401,401),(self.drv_client,403,404),(other_client,404,404)]:
            self.assertEqual(client.post('/api/payments/create-order/',create,format='json').status_code,create_code)
            self.assertEqual(client.post('/api/payments/verify/',callback,format='json').status_code,verify_code)
        # Invalid principals cannot probe or capture another owner's intent.
        from payments.models import MoneyPosting
        self.assertFalse(MoneyPosting.objects.filter(ride=ride).exists())


class DriverKycVerificationTests(APITestCase):
    def setUp(self):
        from rest_framework.test import APIClient
        from accounts.authentication import generate_jwt_token
        self.cat, _ = VehicleCategory.objects.get_or_create(
            code='AUTO',
            defaults={'name': 'Auto', 'capacity': 3, 'service_type': 'AUTO'}
        )
        self.user = User.objects.create_user(mobile_number='+919800000011', full_name='Arjun Menon', role=UserRole.USER)
        self.other_user = User.objects.create_user(mobile_number='+919800000012', full_name='Rahul Nair', role=UserRole.USER)
        self.admin_user = User.objects.create_user(mobile_number='+919800000099', full_name='Admin User', role=UserRole.ADMIN, is_staff=True)

        self.user_client = APIClient()
        self.user_client.credentials(HTTP_AUTHORIZATION=f"Bearer {generate_jwt_token(self.user)}")

        self.other_client = APIClient()
        self.other_client.credentials(HTTP_AUTHORIZATION=f"Bearer {generate_jwt_token(self.other_user)}")

        self.admin_client = APIClient()
        self.admin_client.credentials(HTTP_AUTHORIZATION=f"Bearer {generate_jwt_token(self.admin_user)}")

    def test_driver_contact_for_email_account(self):
        self.user.mobile_number = None
        self.user.save(update_fields=['mobile_number'])
        response = self.user_client.post('/api/driver/register/', {
            'full_name': '  Arjun Kumar  ', 'mobile_number': '98000 00013',
            'license_number': 'KL-07-2022-0045892', 'registration_number': 'KL 07 CA 4589',
        }, format='json')
        self.assertEqual(response.status_code, 201, response.data)
        self.user.refresh_from_db()
        self.assertEqual(self.user.mobile_number, '+919800000013')
        self.assertEqual(self.user.full_name, 'Arjun Kumar')
        self.assertEqual(response.data['user']['phone'], self.user.mobile_number)

    def test_driver_contact_validation(self):
        for phone, code in [('123', 400), ('9800000012', 409)]:
            response = self.user_client.post('/api/driver/register/', {
                'mobile_number': phone, 'full_name': 'Changed Name',
            }, format='json')
            self.assertEqual(response.status_code, code)
        self.user.refresh_from_db()
        self.assertEqual(self.user.mobile_number, '+919800000011')
        self.assertEqual(self.user.full_name, 'Arjun Menon')

    def test_verhoeff_and_format_validators(self):
        from drivers.services.validators import (
            validate_aadhaar_verhoeff,
            normalize_and_validate_rc,
            normalize_and_validate_dl,
            mask_aadhaar,
        )
        # Valid Verhoeff 12-digit test number (not starting with 0/1)
        ok, cleaned = validate_aadhaar_verhoeff('9999 9999 0019')
        self.assertTrue(ok)
        self.assertEqual(cleaned, '999999990019')
        self.assertEqual(mask_aadhaar(cleaned), 'XXXX-XXXX-0019')

        # Invalid checksum & invalid leading digit
        self.assertFalse(validate_aadhaar_verhoeff('999999990018')[0])
        self.assertFalse(validate_aadhaar_verhoeff('199999990019')[0])

        # RC & DL
        rc_ok, rc_norm = normalize_and_validate_rc('kl07ca4589')
        self.assertTrue(rc_ok)
        self.assertEqual(rc_norm, 'KL 07 CA 4589')
        self.assertFalse(normalize_and_validate_rc('INVALID')[0])

        dl_ok, dl_norm = normalize_and_validate_dl('KL0720220045892')
        self.assertTrue(dl_ok)
        self.assertEqual(dl_norm, 'KL-07-2022-0045892')
        self.assertFalse(normalize_and_validate_dl('12345')[0])

    def test_registration_rejects_public_documents_and_sandbox_cannot_approve(self):
        rejected = self.user_client.post('/api/driver/register/', {
            'license_number': 'KL-07-2022-0045892', 'registration_number': 'KL 07 CA 4589',
            'documents': {'dlUrl': 'https://example.invalid/unverified.jpg'},
        }, format='json')
        self.assertEqual(rejected.status_code, 400)
        self.assertFalse(DriverProfile.objects.filter(user=self.user).exists())
        with override_settings(DEBUG=True, KYC_PROVIDER='SANDBOX'):
            response = self.user_client.post('/api/driver/kyc/verify-dl/', {
                'license_number': 'KL-07-2022-0045892', 'simulation': True,
            }, format='json')
            self.assertEqual(response.status_code, 200)
            self.assertFalse(response.data['verified'])
            self.assertFalse(DriverProfile.objects.filter(user=self.user).exists())



class EmailAndGoogleAuthTests(APITestCase):
    def test_mobile_login_is_rejected_and_email_otp_works(self):
        # Mobile-only send-otp and auth_login are rejected
        mob_send = self.client.post('/api/auth/send-otp/', {'mobile_number': '9999999999'}, format='json')
        self.assertEqual(mob_send.status_code, status.HTTP_400_BAD_REQUEST)

        mob_login = self.client.post('/api/auth/login/', {'phone': '9999999999'}, format='json')
        self.assertEqual(mob_login.status_code, status.HTTP_410_GONE)

        # Email OTP registration & login
        with patch('accounts.views.send_email_otp', return_value={'success': True, 'message': 'sent'}) as mock_mail:
            reg_send = self.client.post('/api/auth/send-otp/', {
                'mode': 'REGISTER',
                'email': 'newrider@example.com',
                'full_name': 'New Rider',
                'role': 'USER',
            }, format='json')
            self.assertEqual(reg_send.status_code, status.HTTP_200_OK)
            otp_code = mock_mail.call_args.kwargs['otp_code']

        reg_verify = self.client.post('/api/auth/verify-otp/', {
            'mode': 'REGISTER',
            'email': 'newrider@example.com',
            'otp': otp_code,
            'challenge_id': reg_send.data['challenge_id'],
            'full_name': 'New Rider',
            'role': 'USER',
        }, format='json')
        self.assertEqual(reg_verify.status_code, status.HTTP_200_OK)
        self.assertTrue(reg_verify.data['success'])
        self.assertEqual(reg_verify.data['user']['email'], 'newrider@example.com')

    def test_google_sign_in_creates_and_authenticates_user(self):
        from unittest.mock import MagicMock
        nonce = self.client.post('/api/auth/google/challenge/', {}, format='json').data['nonce']
        fake_resp = MagicMock()
        fake_resp.status_code = 200
        fake_resp.json.return_value = {
            'email': 'googleuser@gmail.com', 'email_verified': 'true',
            'name': 'Google Traveler', 'sub': 'synthetic-google-subject',
            'aud': 'synthetic-google-client', 'iss': 'https://accounts.google.com',
            'exp': str(int((timezone.now() + timedelta(minutes=5)).timestamp())),
            'nonce': nonce,
        }
        with patch.dict('os.environ', {'GOOGLE_OAUTH_CLIENT_IDS': 'synthetic-google-client'}), patch('accounts.views.requests.get', return_value=fake_resp):
            res = self.client.post('/api/auth/google/', {
                'id_token': 'mock-google-id-token', 'role': 'USER', 'nonce': nonce,
            }, format='json')
            self.assertEqual(res.status_code, status.HTTP_200_OK)
            self.assertTrue(res.data['success'])
            self.assertEqual(res.data['provider'], 'GOOGLE')
            self.assertEqual(res.data['user']['email'], 'googleuser@gmail.com')
            self.assertTrue(res.data['token'])
            replay = self.client.post('/api/auth/google/', {'id_token': 'mock-google-id-token', 'nonce': nonce}, format='json')
            self.assertEqual(replay.status_code, 401)
            bad_nonce = self.client.post('/api/auth/google/challenge/', {}, format='json').data['nonce']
            fake_resp.json.return_value = {
                **fake_resp.json.return_value, 'email_verified': 'false', 'nonce': bad_nonce,
            }
            bad_res = self.client.post('/api/auth/google/', {
                'id_token': 'mock-google-id-token', 'nonce': bad_nonce,
            }, format='json')
            self.assertEqual(bad_res.status_code, 401)
