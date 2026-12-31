"""Synthetic integration and concurrency checks for durable dispatch and telemetry."""
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from decimal import Decimal
import threading
from unittest.mock import patch

from django.db import connection, connections, close_old_connections
from django.test import TestCase, TransactionTestCase, override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from accounts.authentication import generate_jwt_token
from accounts.models import AuthSession, User, UserRole
from drivers.models import DriverProfile, DriverCurrentLocation, ApprovalStatus
from drivers.tests_helpers import create_verified_driver_evidence
from rides.models import Ride, RideStop, RideStatus, StopType, RideOffer, OfferStatus, RideCancellation, TelemetryEvent, DriverGPSClock
from rides.services import dispatch
from vehicles.models import Vehicle, VehicleCategory, ServiceType

SETTINGS = dict(KYC_MANUAL_REVIEW_ENABLED=True, KYC_PROVIDER='MANUAL',
                DISPATCH_SERVICE_BOUNDS='-1,-1,1,1', TELEMETRY_INTERNAL_SECRET='synthetic-test-transport',
                EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')


class DispatchFixtures:
    def build(self):
        self.category = VehicleCategory.objects.create(name='Auto',code='AUTO',service_type=ServiceType.AUTO)
        self.other_category = VehicleCategory.objects.create(name='Bike',code='BIKE',service_type=ServiceType.BIKE)
        self.customer=User.objects.create(email='customer@example.invalid',role=UserRole.USER,is_active=True)
        self.now=timezone.now()
    def driver(self, name, km, *, category=None, eligible=True, stale=False):
        user=User.objects.create(email=name+'@example.invalid',role=UserRole.DRIVER,is_active=True)
        profile=DriverProfile.objects.create(user=user,license_number='synthetic-'+name,
            is_online=True,approval_status=ApprovalStatus.APPROVED)
        vehicle=Vehicle.objects.create(driver=profile,category=category or self.category,
            registration_number='FIX-'+name,make='Synthetic', model='Synthetic',manufacture_year=2025,capacity=3)
        if eligible:
            create_verified_driver_evidence(profile,vehicle)
        loc=DriverCurrentLocation.objects.create(driver=profile,latitude=Decimal(str(round(km/111.19492664,6))),
            longitude=0,accuracy_meters=5)
        DriverCurrentLocation.objects.filter(pk=loc.pk).update(
            recorded_at=self.now-timedelta(seconds=60) if stale else self.now)
        DriverGPSClock.objects.create(driver=profile,last_fix_at=self.now-timedelta(seconds=60) if stale else self.now)
        return user
    def ride(self, customer=None):
        ride=Ride.objects.create(customer=customer or self.customer,vehicle_category=self.category,
            estimated_fare=Decimal('100'),estimated_distance_km=Decimal('3'),estimated_duration_minutes=10)
        ride.set_trip_pin('9876');ride.save()
        RideStop.objects.create(ride=ride,stop_type=StopType.PICKUP,latitude=0,longitude=0,address='Private pickup')
        RideStop.objects.create(ride=ride,stop_type=StopType.DESTINATION,latitude=Decimal('0.01'),longitude=0,address='Private destination')
        return ride
    def client_for(self,user):
        client=APIClient()
        client.credentials(HTTP_AUTHORIZATION='Bearer '+generate_jwt_token(user))
        return client


@override_settings(**SETTINGS)
class DispatchTests(DispatchFixtures,TestCase):
    def setUp(self): self.build()

    def test_radius_deadline_and_filters(self):
        inner=self.driver('inner',1.99); next_round=self.driver('next',2.01)
        edge=self.driver('edge',4.99); outside=self.driver('outside',5.01)
        self.driver('wrong',1,category=self.other_category)
        self.driver('unapproved',1,eligible=False)
        self.driver('stale',1,stale=True)
        ride=self.ride()
        attempt=dispatch.start_attempt(ride,now=self.now)
        self.assertEqual(dispatch.advance_attempt(attempt.pk,self.now),1)
        self.assertEqual(list(attempt.offers.values_list('driver_id',flat=True)),[inner.pk])
        self.assertEqual(dispatch.advance_attempt(attempt.pk,self.now+timedelta(seconds=7)),0)
        self.assertEqual(dispatch.advance_attempt(attempt.pk,self.now+timedelta(seconds=8)),1)
        self.assertEqual(dispatch.advance_attempt(attempt.pk,self.now+timedelta(seconds=16)),0)
        self.assertEqual(dispatch.advance_attempt(attempt.pk,self.now+timedelta(seconds=24)),1)
        self.assertEqual(set(attempt.offers.values_list('driver_id',flat=True)),{inner.pk,next_round.pk,edge.pk})
        self.assertFalse(attempt.offers.filter(driver=outside).exists())
        self.assertEqual(TelemetryEvent.objects.filter(path='/api/rides/dispatch').count(),3)
        for event in TelemetryEvent.objects.filter(path='/api/rides/dispatch'):
            self.assertEqual(len(event.payload['driverIds']),1)
            self.assertNotIn('otpPin',event.payload)
            self.assertEqual(event.payload['pickup']['address'],'')
        self.assertEqual(dispatch.advance_attempt(attempt.pk,self.now+timedelta(seconds=30)),0)
        ride.refresh_from_db()
        self.assertEqual(ride.status,RideStatus.CANCELLED)
        self.assertEqual(ride.cancellation.reason,'NO_DRIVER_AVAILABLE')
        self.assertEqual(attempt.offers.filter(status=OfferStatus.EXPIRED).count(),3)
        self.assertTrue(Ride.objects.filter(pk=ride.pk).exists())

    def test_offer_only_accept_and_rematch(self):
        a=self.driver('a',0.5);b=self.driver('b',1); outsider=self.driver('out',3)
        ride=self.ride();attempt=dispatch.start_attempt(ride,now=self.now)
        dispatch.advance_attempt(attempt.pk,self.now)
        ca=self.client_for(a);cb=self.client_for(b);co=self.client_for(outsider)
        self.assertEqual(co.get('/api/driver/available-rides/').data['count'],0)
        self.assertEqual(co.post(f'/api/rides/{ride.pk}/accept/',{},format='json').status_code,403)
        result=ca.post(f'/api/rides/{ride.pk}/accept/',{},format='json')
        self.assertEqual(result.status_code,200,result.data)
        ride.refresh_from_db();self.assertEqual(ride.driver_id,a.pk)
        self.assertNotEqual(cb.post(f'/api/rides/{ride.pk}/accept/',{},format='json').status_code,200)
        result=ca.post(f'/api/rides/{ride.pk}/cancel/',{'reason':'synthetic reassignment','cancelled_by':'USER'},format='json')
        self.assertEqual(result.status_code,200,result.data)
        ride.refresh_from_db()
        self.assertEqual(ride.status,RideStatus.REQUESTED);self.assertIsNone(ride.driver_id)
        self.assertNotEqual(ride.start_pin,'9876')
        self.assertFalse(dispatch.open_offers(a).filter(attempt__ride=ride).exists())
        self.assertTrue(dispatch.open_offers(b).filter(attempt__ride=ride).exists())
        self.assertEqual(ca.get(f'/api/rides/{ride.pk}/').status_code,404)
        result=cb.post(f'/api/rides/{ride.pk}/accept/',{},format='json')
        self.assertEqual(result.status_code,200,result.data)
        ride.refresh_from_db();self.assertEqual(ride.driver_id,b.pk)

    def test_geo_and_gps_replay_guards(self):
        driver=self.driver('gps',1)
        customer=self.client_for(self.customer)
        snapshot=customer.get('/api/drivers/nearby/?lat=0&lng=0&radius=15').data['drivers']
        self.assertEqual(len(snapshot),1);self.assertNotEqual(snapshot[0]['driverId'],str(driver.pk))
        c=self.client_for(driver)
        stamp=int(timezone.now().timestamp()*1000)
        body=dict(latitude=0.01,longitude=0.0,accuracy=5,timestamp=stamp)
        # make the previous server fix old enough to avoid one-second frequency guard
        DriverCurrentLocation.objects.filter(driver__user=driver).update(recorded_at=timezone.now()-timedelta(seconds=5))
        with patch('api.views.transmit',return_value=True):
            self.assertEqual(c.post('/api/driver/location/update/',body,format='json').status_code,200)
            self.assertEqual(c.post('/api/driver/location/update/',body,format='json').status_code,409)
            self.assertEqual(c.post('/api/driver/location/update/',{**body,'timestamp':stamp-60000},format='json').status_code,400)
            self.assertEqual(c.post('/api/driver/location/update/',{**body,'latitude':95},format='json').status_code,400)
        self.assertEqual(customer.post('/api/driver/location/update/',body,format='json').status_code,401)

    def test_ticket_role_ownership_revoke(self):
        driver=self.driver('ticketdriver',1);other=self.driver('ticketother',1)
        ride=self.ride();ride.driver=driver;ride.status=RideStatus.ACCEPTED;ride.save()
        c=self.client_for(self.customer);d=self.client_for(driver);o=self.client_for(other)
        ct=c.post('/api/telemetry/ticket/',{},format='json').data['ticket']
        dt=d.post('/api/telemetry/ticket/',{},format='json').data['ticket']
        ot=o.post('/api/telemetry/ticket/',{},format='json').data['ticket']
        def introspect(ticket,secret='synthetic-test-transport'):
            return APIClient().post('/api/telemetry/introspect/',{'ticket':ticket,'rideId':str(ride.pk)},format='json',
                                    HTTP_X_TELEMETRY_SECRET=secret)
        self.assertEqual(introspect(ct,'wrong').status_code,403)
        self.assertTrue(introspect(ct).data['member']);self.assertTrue(introspect(dt).data['member'])
        self.assertEqual(introspect(ot).status_code,404)
        ride.driver=other;ride.save()
        self.assertEqual(introspect(dt).status_code,404)
        self.assertTrue(introspect(ot).data['member'])
        AuthSession.objects.filter(user=other).update(revoked_at=timezone.now())
        self.assertEqual(introspect(ot).status_code,401)


@override_settings(**SETTINGS)
class DispatchConcurrencyTests(DispatchFixtures,TransactionTestCase):
    def setUp(self): self.build()

    def test_two_drivers_only_one_winner(self):
        if connection.vendor!='postgresql':
            self.skipTest('real PostgreSQL row locking required')
        a=self.driver('race-a',1);b=self.driver('race-b',1.2)
        ride=self.ride();attempt=dispatch.start_attempt(ride,now=self.now)
        dispatch.advance_attempt(attempt.pk,self.now)
        barrier=threading.Barrier(2)
        def run(user):
            close_old_connections()
            try:
                client=self.client_for(user);barrier.wait(8)
                return client.post(f'/api/rides/{ride.pk}/accept/',{},format='json').status_code
            finally: connections.close_all()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results=list(pool.map(run,(a,b)))
        self.assertEqual(results.count(200),1,results)
        self.assertEqual(RideOffer.objects.filter(attempt=attempt,status=OfferStatus.ACCEPTED).count(),1)
        ride.refresh_from_db();self.assertIn(ride.driver_id,(a.pk,b.pk))
