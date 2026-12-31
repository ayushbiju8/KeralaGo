from django.contrib.auth.models import Permission
from django.test import override_settings
from rest_framework.test import APITestCase, APIClient
from accounts.models import User, UserRole
from rides.models import Ride, RideStatus
from support.models import SOSAlert, SOSIncidentEvent
from vehicles.models import ServiceType, VehicleCategory


class SosPrivacyTests(APITestCase):
    def setUp(self):
        self.driver = User.objects.create(email="driver@example.invalid", role=UserRole.DRIVER)
        self.rider = User.objects.create(email="rider@example.invalid", role=UserRole.USER)
        self.other = User.objects.create(email="other@example.invalid", role=UserRole.USER)
        self.operator = User.objects.create(email="operator@example.invalid", role=UserRole.ADMIN, is_staff=True)
        self.operator.user_permissions.add(*Permission.objects.filter(codename__in=("view_sosalert", "change_sosalert")))
        category = VehicleCategory.objects.create(name="Test", code="TST", service_type=ServiceType.AUTO, capacity=3)
        self.ride = Ride.objects.create(customer=self.rider, driver=self.driver, vehicle_category=category,
                                        status=RideStatus.IN_PROGRESS, estimated_fare=100)
        self.driver_client = APIClient(); self.driver_client.force_authenticate(self.driver)
        self.other_client = APIClient(); self.other_client.force_authenticate(self.other)
        self.operator_client = APIClient(); self.operator_client.force_authenticate(self.operator)
        self.payload = {"latitude": 10, "longitude": 76, "rideId": str(self.ride.pk), "accuracyMeters": 17}

    def test_only_scoped_participants_can_record_and_no_dispatch(self):
        self.assertEqual(self.other_client.post("/api/support/sos/", self.payload, format="json").status_code, 404)
        self.assertEqual(self.driver_client.post("/api/support/sos/", {**self.payload, "latitude": "nan"}, format="json").status_code, 400)
        result = self.driver_client.post("/api/support/sos/", self.payload, format="json")
        self.assertEqual(result.status_code, 201, result.data)
        self.assertFalse(result.data["dispatchConfirmed"])
        self.assertEqual(result.data["emergencyContactsNotified"], 0)
        replay = self.driver_client.post("/api/support/sos/", self.payload, format="json")
        self.assertEqual(replay.data["alertId"], result.data["alertId"])
        self.assertEqual(SOSAlert.objects.count(), 1)
        self.assertEqual(self.other_client.get("/api/admin/sos/").status_code, 403)
        self.assertEqual(self.operator_client.get("/api/admin/sos/").status_code, 200)
        self.assertTrue(SOSIncidentEvent.objects.filter(action="VIEWED").exists())

    @override_settings(DEBUG=True)
    def test_test_alerts_separate_and_operator_transition_audited(self):
        alert = self.driver_client.post("/api/support/sos/", {**self.payload, "simulation": True}, format="json")
        self.assertTrue(alert.data["simulation"])
        self.assertEqual(self.operator_client.get("/api/admin/sos/").data["alerts"], [])
        self.assertEqual(len(self.operator_client.get("/api/admin/sos/?simulation=true").data["alerts"]), 1)
        path = f"/api/admin/sos/{alert.data['alertId']}/transition/"
        self.assertEqual(self.operator_client.post(path, {"status": "RESOLVED", "reason": "Simulation"}, format="json").status_code, 409)
        for status in ["ACKNOWLEDGED", "RESOLVED"]:
            result = self.operator_client.post(path, {"status": status, "reason": "Synthetic response"}, format="json")
            self.assertEqual(result.status_code, 200)
            self.assertFalse(result.data["dispatchConfirmed"])
        self.assertEqual(SOSIncidentEvent.objects.filter(action="RESOLVED").count(), 1)
