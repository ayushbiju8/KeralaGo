import base64
from datetime import timedelta
from io import BytesIO
from unittest.mock import patch
from cryptography.fernet import Fernet
from PIL import Image
from django.contrib.auth.models import Permission
from django.core.management import call_command
from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APITestCase, APIClient
from accounts.models import User, UserRole
from drivers.models import DriverProfile, DriverDocument, DriverDocumentEvidence, DriverComplianceEvent, DriverUploadGrant, ApprovalStatus
from drivers.services.compliance import driver_is_eligible
from vehicles.models import ServiceType, Vehicle, VehicleCategory


@override_settings(KYC_MANUAL_REVIEW_ENABLED=True, KYC_PROVIDER="MANUAL")
class KycSecurityTests(APITestCase):
    def setUp(self):
        key = Fernet.generate_key().decode()
        env = patch.dict("os.environ", {"KYC_MEDIA_ENCRYPTION_KEY": key})
        env.start()
        self.addCleanup(env.stop)
        self.driver = User.objects.create(email="driver@example.invalid", full_name="Test Driver", role=UserRole.DRIVER)
        self.other = User.objects.create(email="other@example.invalid", role=UserRole.DRIVER)
        self.admin = User.objects.create(email="reviewer@example.invalid", role=UserRole.ADMIN, is_staff=True)
        self.unprivileged_staff = User.objects.create(email="unprivileged@example.invalid", role=UserRole.ADMIN, is_staff=True)
        self.admin.user_permissions.add(*Permission.objects.filter(codename__in=(
            "view_driverprofile", "view_driverdocument", "change_driverdocument", "change_driverprofile")))
        self.profile = DriverProfile.objects.create(user=self.driver, license_number="KL-07-2022-0045892")
        self.other_profile = DriverProfile.objects.create(user=self.other, license_number="KL-07-2022-0045893")
        category = VehicleCategory.objects.create(name="Test Auto", code="TST", service_type=ServiceType.AUTO, capacity=3)
        self.vehicle = Vehicle.objects.create(driver=self.profile, category=category, registration_number="KL 07 CA 4589",
                                              make="Synthetic", model="Test", manufacture_year=2025, capacity=3)
        self.driver_client = APIClient(); self.driver_client.force_authenticate(self.driver)
        self.other_client = APIClient(); self.other_client.force_authenticate(self.other)
        self.admin_client = APIClient(); self.admin_client.force_authenticate(self.admin)
        self.staff_client = APIClient(); self.staff_client.force_authenticate(self.unprivileged_staff)
        out = BytesIO(); Image.new("RGB", (32, 32), color="white").save(out, format="PNG")
        self.raw = out.getvalue()
        self.base64 = base64.b64encode(self.raw).decode("ascii")

    def grant(self, dtype="IDENTITY", client=None):
        return (client or self.driver_client).post("/api/driver/documents/upload-grant/",
                                                  {"documentType": dtype, "consent": True}, format="json")

    def upload(self, dtype="IDENTITY", number="TEST", client=None, token=None, **extra):
        client = client or self.driver_client
        if not token:
            grant = self.grant(dtype, client)
            self.assertEqual(grant.status_code, 201, grant.data)
            token = grant.data["uploadToken"]
        return client.post("/api/driver/documents/upload/", {
            "uploadToken": token, "consentVersion": "kyc-v1", "documentNumber": number, "imageBase64": self.base64, **extra,
        }, format="json")

    def approve(self, doc_id, **extra):
        return self.admin_client.post(f"/api/admin/driver-documents/{doc_id}/verify/", {
            "action": "APPROVE", "reason": "Synthetic independent issuer review",
            "issuerReference": "test-reference", "issuerChecked": True,
            "expiresAt": (timezone.localdate() + timedelta(days=30)).isoformat(), **extra,
        }, format="json")

    def test_default_disabled_and_sandbox_never_approved(self):
        with override_settings(KYC_MANUAL_REVIEW_ENABLED=False, KYC_PROVIDER="DISABLED", DEBUG=False):
            self.assertEqual(self.grant().status_code, 503)
            self.assertEqual(self.driver_client.post("/api/driver/kyc/verify-dl/", {}, format="json").status_code, 503)
        with override_settings(KYC_PROVIDER="SANDBOX", DEBUG=True):
            self.assertEqual(self.driver_client.post("/api/driver/kyc/verify-dl/", {
                "simulation": True, "license_number": self.profile.license_number,
            }, format="json").data["verified"], False)
            self.assertFalse(DriverDocument.objects.exists())
            self.assertFalse(driver_is_eligible(self.profile))
        with override_settings(KYC_PROVIDER="SANDBOX", DEBUG=False):
            self.assertEqual(self.driver_client.post("/api/driver/kyc/verify-dl/", {
                "simulation": True, "license_number": self.profile.license_number,
            }, format="json").status_code, 503)

    def test_simulated_otp_bound_single_use_and_no_verification(self):
        with override_settings(KYC_PROVIDER="SANDBOX", DEBUG=True):
            challenge = self.driver_client.post("/api/driver/kyc/aadhaar/send-otp/", {
                "simulation": True, "aadhaar_number": "999999990019",
            }, format="json")
            self.assertEqual(challenge.status_code, 200, challenge.data)
            payload = {"simulation": True, "aadhaar_number": "999999990019", "otp": "123456", "ref_id": challenge.data["refId"]}
            self.assertEqual(self.other_client.post("/api/driver/kyc/aadhaar/verify-otp/", payload, format="json").status_code, 400)
            result = self.driver_client.post("/api/driver/kyc/aadhaar/verify-otp/", payload, format="json")
            self.assertEqual(result.status_code, 200, result.data)
            self.assertFalse(result.data["verified"])
            self.assertEqual(self.driver_client.post("/api/driver/kyc/aadhaar/verify-otp/", payload, format="json").status_code, 400)
            self.profile.refresh_from_db()
            self.assertFalse(self.profile.is_aadhaar_verified)
            self.assertFalse(DriverDocument.objects.exists())

    def test_no_untrusted_urls_or_arbitrary_doc_types(self):
        self.assertEqual(self.driver_client.post("/api/driver/documents/", {"fileUrl": "https://example.invalid/test"}, format="json").status_code, 400)
        self.assertEqual(self.grant("AADHAAR").status_code, 400)
        self.assertEqual(self.grant("UNKNOWN").status_code, 400)
        self.assertEqual(self.driver_client.post("/api/driver/documents/upload-grant/", {"documentType": "IDENTITY"}, format="json").status_code, 400)
        self.assertFalse(DriverDocument.objects.exists())

    def test_private_grant_bound_expiry_replay_and_encryption(self):
        token = self.grant().data["uploadToken"]
        self.assertEqual(self.upload(client=self.other_client, token=token).status_code, 403)
        self.assertEqual(self.upload(token=token, imageBase64="malformed").status_code, 400)
        created = self.upload(token=token)
        self.assertEqual(created.status_code, 201, created.data)
        self.assertEqual(self.upload(token=token).status_code, 403)
        doc = DriverDocument.objects.get(pk=created.data["documentId"])
        evidence = doc.evidence
        self.assertNotEqual(evidence.ciphertext, self.raw)
        self.assertTrue(bytes(evidence.ciphertext).startswith(b"gAAAA"))
        self.assertEqual(doc.file_url, "")
        self.assertEqual(doc.review_status, ApprovalStatus.PENDING)
        self.assertEqual(self.other_client.get(f"/api/driver/documents/{doc.pk}/evidence/").status_code, 404)
        self.assertEqual(self.staff_client.get(f"/api/driver/documents/{doc.pk}/evidence/").status_code, 404)
        signed_get = self.driver_client.get(f"/api/driver/documents/{doc.pk}/evidence/")
        self.assertEqual(signed_get.status_code, 200)
        self.assertIn("no-store", signed_get.headers["Cache-Control"])
        self.assertTrue(signed_get.data["imageDataUri"].startswith("data:image/jpeg;base64,"))
        self.assertTrue(DriverComplianceEvent.objects.filter(document=doc, action="EVIDENCE_VIEWED", actor=self.driver).exists())
        expired = self.grant().data["uploadToken"]
        DriverUploadGrant.objects.filter(driver=self.profile, used_at__isnull=True).update(expires_at=timezone.now()-timedelta(seconds=1))
        self.assertEqual(self.upload(token=expired).status_code, 403)

    def test_document_binding_review_and_separate_approval(self):
        self.assertEqual(self.upload("DRIVING_LICENSE", "KL-07-2022-0045893").status_code, 400)
        self.assertEqual(self.upload("RC", "KL 07 CA 4590").status_code, 400)
        self.assertEqual(self.admin_client.post(f"/api/admin/driver-kyc/{self.profile.pk}/review/",
                                               {"action": "APPROVE", "reason": "No evidence"}, format="json").status_code, 409)
        refs = (("IDENTITY", "TEST"), ("DRIVING_LICENSE", self.profile.license_number),
                ("RC", self.vehicle.registration_number), ("INSURANCE", "TEST-POLICY"))
        for dtype, number in refs:
            doc_id = self.upload(dtype, number).data["documentId"]
            self.assertEqual(self.approve(doc_id).status_code, 409)  # must inspect private evidence
            self.assertEqual(self.admin_client.get(f"/api/driver/documents/{doc_id}/evidence/").status_code, 200)
            self.assertEqual(self.approve(doc_id, issuerChecked=False).status_code, 400)
            self.assertEqual(self.approve(doc_id).status_code, 200)
        self.profile.refresh_from_db()
        self.assertFalse(driver_is_eligible(self.profile))
        self.assertEqual(self.staff_client.post(f"/api/admin/driver-kyc/{self.profile.pk}/review/",
                                               {"action": "APPROVE", "reason": "Not authorized"}, format="json").status_code, 403)
        response = self.admin_client.post(f"/api/admin/driver-kyc/{self.profile.pk}/review/",
                                          {"action": "APPROVE", "reason": "Independent review complete"}, format="json")
        self.assertEqual(response.status_code, 200, response.data)
        self.profile.refresh_from_db()
        self.assertTrue(driver_is_eligible(self.profile))
        self.assertEqual(self.driver_client.post("/api/driver/duty/toggle/", {}, format="json").status_code, 200)
        # Expired documents disable matching and duty despite historical approval.
        DriverDocument.objects.filter(driver=self.profile, document_type="RC").update(expires_at=timezone.localdate()-timedelta(days=1))
        self.profile.refresh_from_db()
        self.assertFalse(driver_is_eligible(self.profile))
        self.assertEqual(self.driver_client.post("/api/driver/duty/toggle/", {}, format="json").status_code, 403)
        self.profile.refresh_from_db()
        self.assertFalse(self.profile.is_online)

    def test_replacement_retains_history_and_revokes_approval(self):
        first = self.upload().data["documentId"]
        self.admin_client.get(f"/api/driver/documents/{first}/evidence/")
        self.assertEqual(self.approve(first).status_code, 200)
        second = self.upload().data["documentId"]
        self.assertNotEqual(first, second)
        self.assertFalse(DriverDocument.objects.get(pk=first).is_current)
        self.assertEqual(DriverDocument.objects.get(pk=second).review_status, ApprovalStatus.PENDING)
        self.assertEqual(self.approve(first).status_code, 404)

    def test_media_retention_and_privacy(self):
        doc_id = self.upload().data["documentId"]
        DriverDocumentEvidence.objects.filter(document_id=doc_id).update(expires_at=timezone.now()-timedelta(seconds=1))
        self.assertEqual(self.driver_client.get(f"/api/driver/documents/{doc_id}/evidence/").status_code, 404)
        call_command("purge_expired_kyc_media")
        self.assertTrue(DriverDocumentEvidence.objects.get(document_id=doc_id).ciphertext)
        call_command("purge_expired_kyc_media", apply=True)
        self.assertFalse(DriverDocumentEvidence.objects.get(document_id=doc_id).ciphertext)
        self.assertTrue(DriverDocument.objects.filter(pk=doc_id).exists())
        self.assertEqual(self.staff_client.get("/api/admin/driver-kyc/").status_code, 403)
        listing = self.admin_client.get("/api/admin/driver-kyc/")
        self.assertEqual(listing.status_code, 200)
        self.assertNotIn("bankDetails", listing.data["drivers"][0])
