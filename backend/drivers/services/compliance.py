"""Driver eligibility is independent of client flags and previous bulk approvals."""
import os
from django.utils.crypto import salted_hmac
from django.conf import settings
from django.utils import timezone
from drivers.models import ApprovalStatus, DocumentType
from accounts.models import UserRole

# Manual issuer review is explicitly enabled only after the business owner
# approves data protection, retention, issuer-check procedure and reviewer training.
CONSENT_VERSION = "kyc-v1"
MANUAL_PROVIDER = "ISSUER_MANUAL_V1"


def manual_review_enabled():
    return getattr(settings, "KYC_MANUAL_REVIEW_ENABLED", os.getenv("KYC_MANUAL_REVIEW_ENABLED", "").lower() == "true") is True and getattr(settings, "KYC_PROVIDER", os.getenv("KYC_PROVIDER", "DISABLED")).strip().upper() == "MANUAL"


def applicant_fingerprint(profile):
    return salted_hmac("kyc-applicant-v1", f"{profile.pk}|{profile.user.full_name}|{profile.date_of_birth}").hexdigest()


def vehicle_fingerprint(vehicle):
    return salted_hmac("kyc-vehicle-v1", f"{vehicle.pk}|{vehicle.registration_number}|{vehicle.category_id}|{vehicle.make}|{vehicle.model}|{vehicle.manufacture_year}|{vehicle.ownership_type}|{vehicle.capacity}").hexdigest() if vehicle else None


def document_is_verified(document, *, today=None):
    today = today or timezone.localdate()
    return (
        isinstance(document.verified_data, dict)
        and document.is_current
        and document.review_status == ApprovalStatus.APPROVED
        and document.verification_provider == MANUAL_PROVIDER
        and bool(document.verification_reference_id)
        and bool(document.reviewed_by_id)
        and document.reviewed_at is not None
        and document.verified_data.get("consentVersion") == CONSENT_VERSION
        and document.verified_data.get("issuerChecked") is True
        and document.expires_at is not None
        and document.expires_at >= today
    )


def compliance_ready(profile):
    """Return true only for complete, fresh evidence bound to this driver and vehicle."""
    if not profile.user.is_active or not manual_review_enabled():
        return False
    vehicle = profile.vehicles.filter(is_active=True).first()
    if not vehicle or not vehicle.category.is_active:
        return False
    docs = {doc.document_type: doc for doc in profile.documents.filter(is_current=True)}
    verified = {typ: doc for typ, doc in docs.items() if document_is_verified(doc)}
    identity = verified.get(DocumentType.IDENTITY) or verified.get(DocumentType.AADHAAR)
    dl = verified.get(DocumentType.DRIVING_LICENSE)
    rc = verified.get(DocumentType.RC)
    insurance = verified.get(DocumentType.INSURANCE)
    if not all((identity, dl, rc, insurance)):
        return False
    normalize = lambda value: str(value).replace(" ", "").replace("-", "").upper()
    return (
        normalize(dl.document_number) == normalize(profile.license_number)
        and normalize(rc.document_number) == normalize(vehicle.registration_number)
        and all(d.verified_data.get("vehicleId") == str(vehicle.id) for d in (rc, insurance))
        and all(d.verified_data.get("applicantId") == str(profile.id) for d in (identity, dl, rc, insurance))
        and all(d.verified_data.get("subjectFingerprint") == applicant_fingerprint(profile) for d in (identity, dl))
        and all(d.verified_data.get("vehicleFingerprint") == vehicle_fingerprint(vehicle) for d in (rc, insurance))
        and all(profile.compliance_events.filter(document=d, actor_id=d.reviewed_by_id, action="DOCUMENT_APPROVE").exists()
                for d in (identity, dl, rc, insurance))
    )


def driver_is_eligible(profile):
    return bool(profile and profile.approval_status == ApprovalStatus.APPROVED
                and profile.approved_by_id and profile.approved_at
                and profile.compliance_events.filter(actor_id=profile.approved_by_id, action="DRIVER_APPROVE").exists()
                and compliance_ready(profile))


def eligible_driver_profiles(qs):
    ids = [p.pk for p in qs.select_related("user") if driver_is_eligible(p)]
    return qs.filter(pk__in=ids)


def suspend_if_ineligible(profile):
    if profile.user.role != UserRole.DRIVER or not driver_is_eligible(profile):
        if profile.is_online:
            # Don't overwrite a newer online transition or newly granted approval.
            type(profile).objects.filter(
                pk=profile.pk, is_online=True, online_since=profile.online_since, approved_at=profile.approved_at,
            ).update(is_online=False, online_since=None)
            profile.is_online = False
            profile.online_since = None
    return profile


def invalidate_approval(profile):
    """Call while holding the profile row lock on material changes."""
    profile.approval_status = ApprovalStatus.PENDING
    profile.approved_by = None
    profile.approved_at = None
    profile.is_online = False
    profile.online_since = None
    profile.needs_manual_review = True
    profile.is_dl_verified = False
    profile.is_aadhaar_verified = False
    profile.vehicles.filter(is_active=True).update(is_rc_verified=False)
    profile.scheduled_approval_at = None
    profile.save(update_fields=[
        "approval_status", "approved_by", "approved_at", "is_online", "online_since",
        "needs_manual_review", "is_dl_verified", "is_aadhaar_verified", "scheduled_approval_at", "updated_at",
    ])


def effective_approval_status(profile):
    if profile.approval_status == ApprovalStatus.APPROVED and not driver_is_eligible(profile):
        return ApprovalStatus.PENDING
    return profile.approval_status
