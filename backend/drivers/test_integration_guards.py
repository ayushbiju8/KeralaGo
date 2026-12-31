"""Cross-domain KYC regression tests, using only synthetic identities and credentials."""
from datetime import timedelta
from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APIClient, APITestCase
from accounts.authentication import issue_session
from accounts.models import User, UserRole, UserProfile
from drivers.models import ApprovalStatus, DriverProfile, DriverDocument
from drivers.tests_helpers import create_verified_driver_evidence
from rides.models import Ride, RideStatus
from vehicles.models import ServiceType, Vehicle, VehicleCategory


@override_settings(KYC_MANUAL_REVIEW_ENABLED=True, KYC_PROVIDER="MANUAL")
class KycIntegrationGuardTests(APITestCase):
    def setUp(self):
        self.cat = VehicleCategory.objects.create(code="AUTO", name="Auto", service_type=ServiceType.AUTO, capacity=3)
        self.passenger = User.objects.create(email="passenger@example.invalid", mobile_number="+919999999901", full_name="Passenger", role=UserRole.USER)
        self.driver = User.objects.create(email="driver@example.invalid", mobile_number="+919999999902", full_name="Driver", role=UserRole.DRIVER)
        UserProfile.objects.create(user=self.driver, is_customer_enabled=True)
        self.profile = DriverProfile.objects.create(user=self.driver, license_number="KL-07-2022-0045892")
        self.vehicle = Vehicle.objects.create(driver=self.profile, category=self.cat, registration_number="KL 07 CA 4589",
                                              make="Test", model="Test", manufacture_year=2025, capacity=3)
        self.pass_session = issue_session(self.passenger)
        self.pass_client = APIClient()
        self.pass_client.credentials(HTTP_AUTHORIZATION=f"Bearer {self.pass_session['token']}")
        self.driver_client = APIClient()
        self.driver_client.credentials(HTTP_AUTHORIZATION=f"Bearer {issue_session(self.driver)['token']}")
        self.registration = dict(full_name="Pending Applicant", mobile_number="+919999999901",
            license_number="KL-07-2022-0045893", registration_number="KL 07 CA 4590", vehicle_category_code="AUTO")

    def test_roles_cannot_change_while_requesting_passenger_ride(self):
        ride = Ride.objects.create(customer=self.passenger, vehicle_category=self.cat, status=RideStatus.REQUESTED, estimated_fare=100)
        denied = self.pass_client.post("/api/driver/register/", self.registration, format="json")
        self.assertEqual(denied.status_code, 409, denied.data)
        self.passenger.refresh_from_db()
        self.assertEqual(self.passenger.role, UserRole.USER)
        self.assertFalse(DriverProfile.objects.filter(user=self.passenger).exists())
        # SOS during the matching stage still records a scoped private incident.
        result = self.pass_client.post("/api/support/sos/", {"latitude": 10, "longitude": 76, "rideId": str(ride.pk)}, format="json")
        self.assertEqual(result.status_code, 201, result.data)
        self.assertFalse(result.data["dispatchConfirmed"])

    def test_unknown_category_rejected_before_account_mutation(self):
        denied = self.pass_client.post("/api/driver/register/", {**self.registration, "vehicle_category_code": "UNKNOWN"}, format="json")
        self.assertEqual(denied.status_code, 400, denied.data)
        self.passenger.refresh_from_db()
        self.assertEqual(self.passenger.role, UserRole.USER)
        self.assertFalse(DriverProfile.objects.filter(user=self.passenger).exists())

    def test_pending_registration_token_reissue_and_refresh(self):
        result = self.pass_client.post("/api/driver/register/", self.registration, format="json")
        self.assertEqual(result.status_code, 201, result.data)
        self.assertEqual(result.data["approvalStatus"], ApprovalStatus.PENDING)
        self.assertEqual(result.data["user"]["role"], UserRole.DRIVER)
        self.assertEqual(self.pass_client.get("/api/driver/documents/").status_code, 401)
        self.pass_client.credentials(HTTP_AUTHORIZATION=f"Bearer {result.data['token']}")
        self.assertEqual(self.pass_client.get("/api/driver/documents/").status_code, 200)
        self.assertEqual(self.pass_client.post("/api/driver/duty/toggle/", {}, format="json").status_code, 403)
        renewed = APIClient().post("/api/auth/refresh/", {"refresh_token": self.pass_session["refresh_token"]}, format="json")
        self.assertEqual(renewed.status_code, 200, renewed.data)
        self.assertEqual(renewed.data["user"]["role"], UserRole.DRIVER)

    def test_expired_driver_dashboard_and_customer_role_cannot_toggle(self):
        create_verified_driver_evidence(self.profile, self.vehicle)
        self.profile.is_online = True
        self.profile.online_since = timezone.now() - timedelta(minutes=1)
        self.profile.save()
        self.assertTrue(self.driver_client.get("/api/driver/dashboard/").data["driver"]["isOnline"])
        DriverDocument.objects.filter(driver=self.profile, document_type="RC").update(expires_at=timezone.localdate()-timedelta(days=1))
        dashboard = self.driver_client.get("/api/driver/dashboard/")
        self.assertEqual(dashboard.data["approvalStatus"], ApprovalStatus.PENDING)
        self.assertFalse(dashboard.data["driver"]["isOnline"])
        self.profile.refresh_from_db()
        self.assertFalse(self.profile.is_online)
        # Restore only synthetic compliant evidence and switch to customer mode.
        create_verified_driver_evidence(self.profile, self.vehicle)
        switched = self.driver_client.post("/api/auth/switch-role/", {"role": UserRole.USER}, format="json")
        self.assertEqual(switched.status_code, 200, switched.data)
        self.driver_client.credentials(HTTP_AUTHORIZATION=f"Bearer {switched.data['token']}")
        self.assertEqual(self.driver_client.post("/api/driver/duty/toggle/", {}, format="json").status_code, 403)
        self.profile.refresh_from_db()
        self.assertFalse(self.profile.is_online)


from concurrent.futures import ThreadPoolExecutor
from threading import Event, current_thread
from unittest.mock import patch
from django.db import connection, connections, close_old_connections, transaction
from rest_framework.test import APITransactionTestCase


@override_settings(KYC_MANUAL_REVIEW_ENABLED=True, KYC_PROVIDER="MANUAL")
class KycAssignmentRaceTests(APITransactionTestCase):
    def test_registration_rechecks_assignment_after_waiting_for_profile_lock(self):
        if connection.vendor != "postgresql":
            self.skipTest("Requires PostgreSQL row locks")
        category = VehicleCategory.objects.create(code="AUTO", name="Auto", service_type=ServiceType.AUTO, capacity=3)
        driver = User.objects.create(email="race-driver@example.invalid", mobile_number="+919999999905",
                                     role=UserRole.DRIVER, full_name="Synthetic Driver")
        customer = User.objects.create(email="race-rider@example.invalid", role=UserRole.USER)
        profile = DriverProfile.objects.create(user=driver, license_number="KL-07-2022-0045892")
        vehicle = Vehicle.objects.create(driver=profile, category=category, registration_number="KL 07 CA 4589",
                                         make="Test", model="Test", manufacture_year=2025, capacity=3)
        create_verified_driver_evidence(profile, vehicle)
        ride = Ride.objects.create(customer=customer, vehicle_category=category, status=RideStatus.REQUESTED, estimated_fare=100)
        token = issue_session(driver)["token"]
        lock_acquired, request_started = Event(), Event()

        def complete_assignment():
            close_old_connections()
            try:
                with transaction.atomic():
                    locked_ride = Ride.objects.select_for_update().get(pk=ride.pk)
                    DriverProfile.objects.select_for_update().get(pk=profile.pk)
                    lock_acquired.set()
                    assert request_started.wait(5)
                    locked_ride.driver_id = driver.pk
                    locked_ride.vehicle_id = vehicle.pk
                    locked_ride.status = RideStatus.ACCEPTED
                    locked_ride.accepted_at = timezone.now()
                    locked_ride.save()
            finally:
                connections.close_all()

        def resubmit():
            close_old_connections()
            try:
                assert lock_acquired.wait(5)
                client = APIClient()
                client.credentials(HTTP_AUTHORIZATION=f"Bearer {token}")
                return client.post("/api/driver/register/", {
                    "full_name": "Synthetic Driver", "mobile_number": "+919999999905",
                    "license_number": "KL-07-2022-0045893", "registration_number": "KL 07 CA 4590",
                    "vehicle_category_code": "AUTO",
                }, format="json")
            finally:
                connections.close_all()

        real_select_for_update = DriverProfile.objects.select_for_update
        def signal_profile_query(*args, **kwargs):
            if current_thread().name.startswith("kyc-register"):
                request_started.set()
            return real_select_for_update(*args, **kwargs)

        with patch.object(DriverProfile.objects, "select_for_update", side_effect=signal_profile_query):
            with ThreadPoolExecutor(max_workers=1, thread_name_prefix="kyc-assign") as assign_pool, \
                 ThreadPoolExecutor(max_workers=1, thread_name_prefix="kyc-register") as register_pool:
                assigning = assign_pool.submit(complete_assignment)
                registering = register_pool.submit(resubmit)
                assigning.result(timeout=15)
                response = registering.result(timeout=15)
        self.assertEqual(response.status_code, 409, response.data)
        profile.refresh_from_db()
        self.assertEqual(profile.license_number, "KL-07-2022-0045892")
        ride.refresh_from_db()
        self.assertEqual(ride.status, RideStatus.ACCEPTED)
