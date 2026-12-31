"""KYC endpoints: explicit simulation, private scoped evidence, and separate issuer/driver reviews."""
from datetime import timedelta
from django.conf import settings
from django.core import signing
from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils import timezone
from django.utils.dateparse import parse_date
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from accounts.models import UserRole
from .models import (
    ApprovalStatus, DocumentType, DriverDocument, DriverProfile, DriverDocumentEvidence,
    DriverComplianceEvent, DriverUploadGrant, SandboxKycChallenge,
)
from .services.compliance import (
    CONSENT_VERSION, MANUAL_PROVIDER, manual_review_enabled, document_is_verified,
    compliance_ready, driver_is_eligible, invalidate_approval, suspend_if_ineligible,
    applicant_fingerprint, vehicle_fingerprint, effective_approval_status,
)
from .services.private_media import cipher, encrypt_image, decrypt_image, EvidenceError, RETENTION_DAYS
from .services.validators import normalize_and_validate_rc, normalize_and_validate_dl, hash_aadhaar


def _applicant(request, *, lock=False):
    user = request.user
    if user.role not in (UserRole.USER, UserRole.DRIVER) or user.is_staff or user.is_superuser:
        return None
    qs = DriverProfile.objects.filter(user=user)
    return (qs.select_for_update() if lock else qs).first()


def _staff(request, *permissions):
    user = request.user
    if user.is_active and user.is_staff and user.role == UserRole.ADMIN and user.has_perms(permissions):
        return user
    return None


def _deny():
    return Response({"error": "Access denied."}, status=403)


def _event(profile, user, action, document=None, reason=""):
    DriverComplianceEvent.objects.create(
        driver=profile, actor=user, action=action, document=document, reason=reason[:500]
    )


def _reason(request):
    reason = request.data.get("reason")
    return reason.strip() if isinstance(reason, str) and 5 <= len(reason.strip()) <= 500 else ""


def _visible_status(doc):
    if doc.review_status == ApprovalStatus.APPROVED and not document_is_verified(doc):
        return "EXPIRED" if doc.expires_at and doc.expires_at < timezone.localdate() else "PENDING"
    return doc.review_status


def _document_data(doc):
    # No external URLs, no raw applicant numbers, no raw issuer metadata.
    stored = DriverDocumentEvidence.objects.filter(document=doc, deleted_at__isnull=True,
                                                expires_at__gt=timezone.now()).exists()
    return {
        "id": str(doc.pk), "type": doc.document_type, "title": doc.get_document_type_display(),
        "status": _visible_status(doc), "number": ("••••" + doc.document_number[-4:]) if doc.document_number else "",
        "provider": doc.verification_provider or "SUBMITTED",
        "createdAt": doc.created_at.isoformat(), "expiresAt": doc.expires_at.isoformat() if doc.expires_at else None,
        "rejectionReason": doc.rejection_reason, "hasPrivateEvidence": stored,
    }


@api_view(["GET", "POST"])
@permission_classes([IsAuthenticated])
def driver_documents_view(request):
    profile = _applicant(request)
    if not profile:
        return _deny()
    if request.method == "POST":
        return Response({"error": "Request a private upload authorization; public file URLs are not accepted."}, status=400)
    existing = {d.document_type: _document_data(d) for d in profile.documents.filter(is_current=True)}
    result = []
    for dtype, label in DocumentType.choices:
        doc = existing.get(dtype, {})
        result.append({
            "type": dtype, "title": label, "description": "Private document, reviewed independently",
            "status": doc.get("status", "MISSING"), "documentNumber": doc.get("number"),
            "documentId": doc.get("id"), "fileUrl": None, "hasPrivateEvidence": doc.get("hasPrivateEvidence", False),
        })
    return Response(result, headers={"Cache-Control": "no-store"})


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@transaction.atomic
def driver_document_upload_grant(request):
    if not manual_review_enabled():
        return Response({"error": "Private document intake is not enabled. Contact support."}, status=503)
    profile = _applicant(request, lock=True)
    if not profile:
        return _deny()
    dtype = request.data.get("documentType")
    if dtype not in DocumentType.values or dtype == DocumentType.AADHAAR or request.data.get("consent") is not True:
        return Response({"error": "Select a document and consent to private review."}, status=400)
    try:
        cipher()
    except EvidenceError as exc:
        return Response({"error": str(exc)}, status=503)
    recent = timezone.now() - timedelta(hours=1)
    if DriverUploadGrant.objects.filter(driver=profile, expires_at__gt=recent).count() >= 20:
        return Response({"error": "Too many requests. Try again later."}, status=429)
    grant = DriverUploadGrant.objects.create(driver=profile, document_type=dtype,
                                             expires_at=timezone.now() + timedelta(minutes=5))
    signed = signing.dumps({"grant": str(grant.pk), "user": str(request.user.pk)}, salt="private-kyc-upload-v1")
    return Response({"uploadToken": signed, "consentVersion": CONSENT_VERSION, "expiresIn": 300},
                    status=201, headers={"Cache-Control": "no-store"})


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@transaction.atomic
def driver_document_upload(request):
    if not manual_review_enabled():
        return Response({"error": "Private document intake is not enabled."}, status=503)
    profile = _applicant(request, lock=True)
    if not profile:
        return _deny()
    try:
        claims = signing.loads(request.data.get("uploadToken", ""), salt="private-kyc-upload-v1", max_age=300)
        if claims["user"] != str(request.user.pk):
            raise signing.BadSignature
        grant = DriverUploadGrant.objects.select_for_update().filter(
            pk=claims["grant"], driver=profile, used_at__isnull=True, expires_at__gt=timezone.now()
        ).first()
    except (signing.BadSignature, ValidationError, ValueError, KeyError, TypeError):
        grant = None
    if not grant or request.data.get("consentVersion") != CONSENT_VERSION:
        return Response({"error": "Upload authorization expired or already used."}, status=403)
    if grant.document_type == DocumentType.AADHAAR:
        return Response({"error": "Use alternative identity proof. Aadhaar document uploads are unavailable."}, status=400)
    from rides.models import Ride, RideStatus
    if Ride.objects.filter(driver=request.user, status__in=(RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS)).exists():
        return Response({"error": "Finish your current ride before changing compliance documents."}, status=409)
    dtype = grant.document_type
    number = request.data.get("documentNumber")
    if not isinstance(number, str) or not 1 <= len(number.strip()) <= 100:
        return Response({"error": "Enter a document reference."}, status=400)
    number = number.strip()
    vehicle = profile.vehicles.filter(is_active=True).first()
    if dtype == DocumentType.DRIVING_LICENSE:
        ok, number = normalize_and_validate_dl(number)
        if not ok or number != profile.license_number:
            return Response({"error": "Document reference must match the registered driving licence."}, status=400)
    if dtype == DocumentType.RC:
        ok, number = normalize_and_validate_rc(number)
        if not ok or not vehicle or number != vehicle.registration_number:
            return Response({"error": "Document reference must match the active vehicle."}, status=400)
    # Store only a masked/reference value for identity proof, never a full ID number.
    if dtype == DocumentType.IDENTITY:
        if len(number) > 4 or not number.isalnum():
            return Response({"error": "Use only the last four characters of the alternative identity reference."}, status=400)
    try:
        ciphertext, digest = encrypt_image(request.data.get("imageBase64"))
    except EvidenceError as exc:
        return Response({"error": str(exc)}, status=400)
    profile.documents.filter(document_type=dtype, is_current=True).update(is_current=False)
    doc = DriverDocument.objects.create(
        driver=profile, document_type=dtype, document_number=number, file_url="", review_status=ApprovalStatus.PENDING,
        verification_provider="PRIVATE_SUBMISSION", verified_data={"applicantId": str(profile.pk),
            "vehicleId": str(vehicle.pk) if vehicle else None, "consentVersion": CONSENT_VERSION,
            "subjectFingerprint": applicant_fingerprint(profile), "vehicleFingerprint": vehicle_fingerprint(vehicle)},
    )
    now = timezone.now()
    DriverDocumentEvidence.objects.create(
        document=doc, ciphertext=ciphertext, content_sha256=digest, consent_at=now,
        consent_version=CONSENT_VERSION, expires_at=now + timedelta(days=RETENTION_DAYS),
    )
    grant.used_at = now
    grant.save(update_fields=["used_at"])
    invalidate_approval(profile)
    _event(profile, request.user, "SUBMITTED", doc)
    return Response({"success": True, "documentId": str(doc.pk), "status": "PENDING"},
                    status=201, headers={"Cache-Control": "no-store"})


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def driver_document_evidence(request, doc_id):
    doc = DriverDocument.objects.select_related("driver").filter(pk=doc_id).first()
    if not doc:
        return Response({"error": "Evidence not found."}, status=404)
    staff = _staff(request, "drivers.view_driverdocument")
    if doc.driver.user_id != request.user.pk and not staff:
        return Response({"error": "Evidence not found."}, status=404)
    evidence = DriverDocumentEvidence.objects.filter(document=doc, deleted_at__isnull=True,
                                                       expires_at__gt=timezone.now()).first()
    if not evidence:
        return Response({"error": "Evidence not available."}, status=404)
    try:
        image = decrypt_image(evidence)
    except EvidenceError:
        return Response({"error": "Evidence not available."}, status=503)
    _event(doc.driver, request.user, "EVIDENCE_VIEWED", doc)
    return Response({"imageDataUri": "data:image/jpeg;base64," + image},
                    headers={"Cache-Control": "private, no-store", "Pragma": "no-cache"})


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@transaction.atomic
def admin_verify_document(request, doc_id):
    reviewer = _staff(request, "drivers.change_driverdocument")
    if not reviewer:
        return _deny()
    # Lock parent first, consistent with submission and approval lock ordering.
    pending = DriverDocument.objects.filter(pk=doc_id, is_current=True).first()
    if not pending:
        return Response({"error": "Current document not found."}, status=404)
    profile = DriverProfile.objects.select_for_update().get(pk=pending.driver_id)
    doc = DriverDocument.objects.select_for_update().filter(pk=doc_id, is_current=True).first()
    if not doc:
        return Response({"error": "Document was superseded."}, status=409)
    action = request.data.get("action")
    reason = _reason(request)
    if action not in ("APPROVE", "REJECT") or not reason:
        return Response({"error": "Specify the review action and reason."}, status=400)
    now = timezone.now()
    if action == "APPROVE":
        if not manual_review_enabled():
            return Response({"error": "Issuer review is not configured."}, status=503)
        if doc.review_status != ApprovalStatus.PENDING or doc.verification_provider != "PRIVATE_SUBMISSION":
            return Response({"error": "A pending private submission is required."}, status=409)
        if not DriverDocumentEvidence.objects.filter(document=doc, expires_at__gt=now, deleted_at__isnull=True).exists():
            return Response({"error": "Private evidence is unavailable."}, status=409)
        if not DriverComplianceEvent.objects.filter(document=doc, actor=reviewer, action="EVIDENCE_VIEWED").exists():
            return Response({"error": "Inspect the private evidence before approving it."}, status=409)
        ref = request.data.get("issuerReference")
        try:
            expiry = parse_date(str(request.data.get("expiresAt", "")))
        except ValueError:
            expiry = None
        if (request.data.get("issuerChecked") is not True or not isinstance(ref, str) or
                not 5 <= len(ref.strip()) <= 120 or not expiry or expiry < timezone.localdate()):
            return Response({"error": "Record independent issuer verification, reference and valid expiry."}, status=400)
        doc.review_status = ApprovalStatus.APPROVED
        doc.verification_provider = MANUAL_PROVIDER
        doc.verification_reference_id = ref.strip()
        doc.expires_at = expiry
        doc.verified_data = {**doc.verified_data, "issuerChecked": True}
        doc.rejection_reason = ""
    else:
        doc.review_status = ApprovalStatus.REJECTED
        doc.rejection_reason = reason
    doc.reviewed_by = reviewer
    doc.reviewed_at = now
    doc.save()
    invalidate_approval(profile)
    _event(profile, reviewer, "DOCUMENT_" + action, doc, reason)
    return Response({"success": True, "status": doc.review_status, "message": "Document review recorded. Driver approval is separate."})


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def admin_driver_kyc_list(request):
    reviewer = _staff(request, "drivers.view_driverprofile", "drivers.view_driverdocument")
    if not reviewer:
        return _deny()
    qs = DriverProfile.objects.select_related("user").all()
    profiles = list(qs)
    statuses = {p.pk: effective_approval_status(p) for p in profiles}
    summary = {s.lower(): sum(status == s for status in statuses.values()) for s in ApprovalStatus.values}
    summary["total"] = len(profiles)
    if request.query_params.get("flagged", "").lower() in ("true", "1"):
        profiles = [p for p in profiles if p.needs_manual_review]
    status_filter = request.query_params.get("status", "").upper()
    if status_filter in ApprovalStatus.values:
        profiles = [p for p in profiles if statuses[p.pk] == status_filter]
    items = []
    for p in profiles[:100]:
        v = p.vehicles.filter(is_active=True).first()
        suspend_if_ineligible(p)
        items.append({
            "driverId": str(p.pk), "name": p.user.full_name, "phone": "••••" + (p.user.mobile_number or "")[-4:],
            "licenseNumber": "••••" + p.license_number[-4:], "aadhaarMasked": "Alternative identity proof accepted",
            "isAadhaarVerified": False, "isDlVerified": any(document_is_verified(d) for d in p.documents.filter(document_type=DocumentType.DRIVING_LICENSE)),
            "approvalStatus": statuses[p.pk], "canApprove": compliance_ready(p), "isEligible": driver_is_eligible(p),
            "needsManualReview": p.needs_manual_review,
            "kycRejectionReason": p.kyc_rejection_reason, "reviewFlagReason": p.review_flag_reason,
            "vehicle": {"plate": v.registration_number, "make": v.make, "model": v.model,
                        "ownershipType": v.ownership_type, "category": v.category.name, "color": v.color} if v else None,
            "documents": [_document_data(d) for d in p.documents.filter(is_current=True)],
        })
    return Response({"provider": "MANUAL_ISSUER_REVIEW", "drivers": items, "summary": summary, "count": len(items)},
                    headers={"Cache-Control": "no-store"})


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@transaction.atomic
def admin_review_driver_kyc(request, driver_id):
    reviewer = _staff(request, "drivers.change_driverprofile")
    if not reviewer:
        return _deny()
    profile = DriverProfile.objects.select_for_update().filter(pk=driver_id).first()
    if not profile:
        return Response({"error": "Driver not found."}, status=404)
    action = request.data.get("action")
    reason = _reason(request)
    if action not in ("APPROVE", "REJECT") or not reason:
        return Response({"error": "Specify the decision and reason."}, status=400)
    if action == "APPROVE":
        if not compliance_ready(profile):
            return Response({"error": "All independent current, issuer-verified documents are required."}, status=409)
        profile.approval_status = ApprovalStatus.APPROVED
        profile.approved_by = reviewer
        profile.approved_at = timezone.now()
        profile.kyc_rejection_reason = ""
        profile.is_dl_verified = True
        profile.is_aadhaar_verified = profile.documents.filter(document_type=DocumentType.AADHAAR,
            is_current=True, review_status=ApprovalStatus.APPROVED, verification_provider=MANUAL_PROVIDER).exists()
        profile.vehicles.filter(is_active=True).update(is_rc_verified=True)
        profile.needs_manual_review = False
        profile.review_flag_reason = ""
    else:
        profile.approval_status = ApprovalStatus.REJECTED
        profile.approved_by = None
        profile.approved_at = None
        profile.kyc_rejection_reason = reason
    profile.is_online = False
    profile.online_since = None
    profile.scheduled_approval_at = None
    profile.save()
    _event(profile, reviewer, "DRIVER_" + action, reason=reason)
    return Response({"success": True, "approvalStatus": profile.approval_status, "message": "Driver decision recorded."})


def _sandbox_allowed(request):
    import os
    return (settings.DEBUG and getattr(settings, "KYC_PROVIDER", os.getenv("KYC_PROVIDER", "")).upper() == "SANDBOX"
            and request.user.role in (UserRole.USER, UserRole.DRIVER) and not request.user.is_staff
            and request.data.get("simulation") is True)


def _sandbox_unavailable():
    return Response({"error": "Electronic verification is not enabled. Simulation requires explicit test mode."}, status=503)


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@transaction.atomic
def kyc_aadhaar_send_otp(request):
    if not _sandbox_allowed(request):
        return _sandbox_unavailable()
    # Do not accept genuine identifiers; fixed synthetic fixture only.
    if request.data.get("aadhaar_number") != "999999990019":
        return Response({"error": "Only synthetic test identity is accepted in simulation."}, status=400)
    from accounts.models import User
    User.objects.select_for_update().get(pk=request.user.pk)
    now = timezone.now()
    if SandboxKycChallenge.objects.filter(user=request.user, expires_at__gt=now - timedelta(minutes=10)).count() >= 5:
        return Response({"error": "Too many simulated requests."}, status=429)
    challenge = SandboxKycChallenge.objects.create(user=request.user, identifier_hash=hash_aadhaar("sandbox-fixture"),
                                                   expires_at=now + timedelta(minutes=5))
    return Response({"success": True, "simulation": True, "provider": "SANDBOX", "refId": str(challenge.pk),
                     "maskedAadhaar": "XXXX-XXXX-0019", "message": "Simulation only, no OTP sent. Use 123456."})


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@transaction.atomic
def kyc_aadhaar_verify_otp(request):
    if not _sandbox_allowed(request):
        return _sandbox_unavailable()
    try:
        challenge = SandboxKycChallenge.objects.select_for_update().filter(
            pk=request.data.get("ref_id"), user=request.user, expires_at__gt=timezone.now(), consumed_at__isnull=True).first()
    except (ValidationError, ValueError, TypeError):
        challenge = None
    if not challenge or challenge.attempts >= 5:
        return Response({"error": "Invalid or expired test challenge."}, status=400)
    challenge.attempts += 1
    valid = request.data.get("otp") == "123456" and request.data.get("aadhaar_number") == "999999990019"
    if valid:
        challenge.consumed_at = timezone.now()
    challenge.save(update_fields=["attempts", "consumed_at"])
    if not valid:
        return Response({"error": "Invalid test challenge."}, status=400)
    return Response({"success": True, "simulation": True, "verified": False, "provider": "SANDBOX",
                     "maskedAadhaar": "XXXX-XXXX-0019", "message": "Test challenge complete; no identity verified."})


@api_view(["POST"])
@permission_classes([IsAuthenticated])
def kyc_verify_rc(request):
    if not _sandbox_allowed(request):
        return _sandbox_unavailable()
    if request.data.get("registration_number") != "KL 07 CA 4589":
        return Response({"error": "Only synthetic test vehicle is accepted."}, status=400)
    return Response({"success": True, "simulation": True, "verified": False, "provider": "SANDBOX",
                     "message": "Test response only; no RC verified."})


@api_view(["POST"])
@permission_classes([IsAuthenticated])
def kyc_verify_dl(request):
    if not _sandbox_allowed(request):
        return _sandbox_unavailable()
    if request.data.get("license_number") != "KL-07-2022-0045892":
        return Response({"error": "Only synthetic test licence is accepted."}, status=400)
    return Response({"success": True, "simulation": True, "verified": False, "provider": "SANDBOX",
                     "message": "Test response only; no licence verified."})
