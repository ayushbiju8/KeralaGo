"""Synthetic driver eligibility fixtures. Import only from test modules."""
from datetime import timedelta
from uuid import uuid4
from django.utils import timezone
from accounts.models import User, UserRole
from drivers.models import ApprovalStatus, DocumentType, DriverDocument, DriverComplianceEvent
from drivers.services.compliance import CONSENT_VERSION, MANUAL_PROVIDER, applicant_fingerprint, vehicle_fingerprint


def create_verified_driver_evidence(profile, vehicle, reviewer=None):
    if reviewer is None:
        reviewer = User.objects.create(role=UserRole.ADMIN, is_staff=True, is_superuser=True,
                                       email=f"reviewer-{uuid4().hex}@example.invalid")
    now = timezone.now()
    for dtype, number in ((DocumentType.IDENTITY, "TEST"), (DocumentType.DRIVING_LICENSE, profile.license_number),
                          (DocumentType.RC, vehicle.registration_number), (DocumentType.INSURANCE, "SYNTHETIC")):
        doc, _ = DriverDocument.objects.update_or_create(driver=profile, document_type=dtype, is_current=True, defaults={
            "document_number": number, "file_url": "", "review_status": ApprovalStatus.APPROVED,
            "reviewed_by": reviewer, "reviewed_at": now, "verification_provider": MANUAL_PROVIDER,
            "verification_reference_id": "synthetic-fixture", "expires_at": timezone.localdate() + timedelta(days=90),
            "verified_data": {"applicantId": str(profile.pk), "vehicleId": str(vehicle.pk),
                              "issuerChecked": True, "consentVersion": CONSENT_VERSION,
                              "subjectFingerprint": applicant_fingerprint(profile), "vehicleFingerprint": vehicle_fingerprint(vehicle)},
        })
        DriverComplianceEvent.objects.create(driver=profile, document=doc, actor=reviewer, action="DOCUMENT_APPROVE",
                                             reason="Synthetic test evidence")
    profile.approved_by = reviewer
    profile.approved_at = now
    profile.approval_status = ApprovalStatus.APPROVED
    profile.is_dl_verified = True
    profile.needs_manual_review = False
    profile.save()
    vehicle.is_rc_verified = True
    vehicle.save(update_fields=["is_rc_verified"])
    DriverComplianceEvent.objects.create(driver=profile, actor=reviewer, action="DRIVER_APPROVE",
                                         reason="Synthetic test fixture")
    return profile
