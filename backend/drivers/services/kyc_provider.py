import os
import uuid
import requests
from datetime import date, timedelta
from .validators import (
    validate_aadhaar_verhoeff,
    mask_aadhaar,
    normalize_and_validate_rc,
    normalize_and_validate_dl,
)


class KycProviderError(Exception):
    """Raised when an external KYC provider call fails."""


def get_kyc_provider_name() -> str:
    return os.getenv("KYC_PROVIDER", "SANDBOX").strip().upper() or "SANDBOX"


def _cashfree_headers() -> dict:
    client_id = os.getenv("CASHFREE_CLIENT_ID", "").strip()
    client_secret = os.getenv("CASHFREE_CLIENT_SECRET", "").strip()
    if not client_id or not client_secret:
        raise KycProviderError("Cashfree Verification credentials are not configured.")
    return {
        "x-client-id": client_id,
        "x-client-secret": client_secret,
        "Content-Type": "application/json",
    }


def _cashfree_base_url() -> str:
    env = os.getenv("CASHFREE_ENV", "SANDBOX").strip().upper()
    if env == "PROD" or env == "PRODUCTION":
        return "https://api.cashfree.com/verification"
    return "https://sandbox.cashfree.com/verification"


def initiate_aadhaar_otp(aadhaar_number: str) -> dict:
    """
    Send Aadhaar OKYC OTP via configured provider (SANDBOX or CASHFREE).
    """
    is_valid, result = validate_aadhaar_verhoeff(aadhaar_number)
    if not is_valid:
        raise KycProviderError(result)

    cleaned = result
    provider = get_kyc_provider_name()

    if provider == "CASHFREE":
        resp = requests.post(
            f"{_cashfree_base_url()}/offline-aadhaar/otp",
            json={"aadhaar_number": cleaned},
            headers=_cashfree_headers(),
            timeout=15,
        )
        data = resp.json() if resp.content else {}
        if resp.status_code not in (200, 201):
            raise KycProviderError(data.get("message", "Failed to send Aadhaar OTP via Cashfree."))
        return {
            "provider": "CASHFREE",
            "ref_id": str(data.get("ref_id") or ""),
            "masked_aadhaar": mask_aadhaar(cleaned),
            "message": "OTP sent to Aadhaar-linked mobile number.",
        }

    # SANDBOX mode: deterministic reference ID; OTP '123456' succeeds
    return {
        "provider": "SANDBOX",
        "ref_id": f"SBX-AAD-{uuid.uuid4().hex[:10].upper()}",
        "masked_aadhaar": mask_aadhaar(cleaned),
        "message": "Sandbox OTP sent. Use 123456 to verify.",
    }


def verify_aadhaar_otp(ref_id: str, otp: str, fallback_name: str = "", aadhaar_number: str = "") -> dict:
    """
    Verify Aadhaar OKYC OTP and return sanitized demographic details.
    """
    provider = get_kyc_provider_name()
    otp_clean = str(otp or "").strip()

    if provider == "CASHFREE":
        resp = requests.post(
            f"{_cashfree_base_url()}/offline-aadhaar/verify",
            json={"ref_id": ref_id, "otp": otp_clean},
            headers=_cashfree_headers(),
            timeout=15,
        )
        data = resp.json() if resp.content else {}
        if resp.status_code not in (200, 201) or str(data.get("status", "")).upper() != "VALID":
            raise KycProviderError(data.get("message", "Aadhaar OTP verification failed."))
        return {
            "verified": True,
            "provider": "CASHFREE",
            "ref_id": str(data.get("ref_id") or ref_id),
            "name": data.get("name", ""),
            "dob": data.get("dob", ""),
            "gender": data.get("gender", ""),
            "address": data.get("address", ""),
            "masked_aadhaar": mask_aadhaar(aadhaar_number) if aadhaar_number else "",
        }

    # SANDBOX mode
    if otp_clean != "123456":
        raise KycProviderError("Invalid OTP. In Sandbox mode, enter 123456.")

    return {
        "verified": True,
        "provider": "SANDBOX",
        "ref_id": ref_id or f"SBX-AAD-{uuid.uuid4().hex[:8].upper()}",
        "name": fallback_name or "KeralaGO Driver",
        "dob": "1994-05-15",
        "gender": "M",
        "address": "Ernakulam, Kerala",
        "masked_aadhaar": mask_aadhaar(aadhaar_number) if aadhaar_number else "XXXX-XXXX-0000",
    }


def verify_vehicle_rc(registration_number: str, fallback_owner_name: str = "") -> dict:
    """
    Verify Vehicle RC via Vahan/Parivahan API (CASHFREE or SANDBOX).
    """
    is_valid, normalized_or_err = normalize_and_validate_rc(registration_number)
    if not is_valid:
        raise KycProviderError(normalized_or_err)

    compact_plate = normalized_or_err.replace(" ", "")
    provider = get_kyc_provider_name()

    if provider == "CASHFREE":
        resp = requests.post(
            f"{_cashfree_base_url()}/vehicle-rc",
            json={"vehicle_number": compact_plate, "verification_id": f"RC-{uuid.uuid4().hex[:12]}"},
            headers=_cashfree_headers(),
            timeout=15,
        )
        data = resp.json() if resp.content else {}
        if resp.status_code not in (200, 201) or str(data.get("status", "")).upper() != "VALID":
            raise KycProviderError(data.get("message", "Vehicle RC verification failed."))
        return {
            "verified": True,
            "provider": "CASHFREE",
            "ref_id": str(data.get("reference_id") or ""),
            "registration_number": normalized_or_err,
            "owner_name": data.get("owner_name", ""),
            "make": data.get("vehicle_manufacturer_name", ""),
            "model": data.get("model", ""),
            "fuel_type": data.get("type", ""),
            "vehicle_class": data.get("class", ""),
            "rc_expiry": data.get("reg_upto") or None,
            "insurance_expiry": data.get("vehicle_insurance_upto") or None,
            "puc_expiry": data.get("pucc_upto") or None,
            "is_commercial": "TRANSPORT" in str(data.get("class", "")).upper() or "CAB" in str(data.get("class", "")).upper(),
        }

    # SANDBOX mode
    today = date.today()
    return {
        "verified": True,
        "provider": "SANDBOX",
        "ref_id": f"SBX-RC-{uuid.uuid4().hex[:10].upper()}",
        "registration_number": normalized_or_err,
        "owner_name": fallback_owner_name or "KeralaGO Driver",
        "make": "",
        "model": "",
        "fuel_type": "CNG / Petrol",
        "vehicle_class": "THREE WHEELER (T)",
        "rc_expiry": (today + timedelta(days=365 * 5)).isoformat(),
        "insurance_expiry": (today + timedelta(days=300)).isoformat(),
        "puc_expiry": (today + timedelta(days=150)).isoformat(),
        "is_commercial": True,
    }


def verify_driving_license(license_number: str, dob: str = "", fallback_name: str = "") -> dict:
    """
    Verify Driving License via Sarathi API (CASHFREE or SANDBOX).
    """
    is_valid, normalized_or_err = normalize_and_validate_dl(license_number)
    if not is_valid:
        raise KycProviderError(normalized_or_err)

    compact_dl = normalized_or_err.replace("-", "")
    provider = get_kyc_provider_name()

    if provider == "CASHFREE":
        if not dob:
            raise KycProviderError("Date of birth (YYYY-MM-DD) is required for Driving License verification.")
        resp = requests.post(
            f"{_cashfree_base_url()}/driving-license",
            json={
                "dl_number": compact_dl,
                "dob": dob,
                "verification_id": f"DL-{uuid.uuid4().hex[:12]}",
            },
            headers=_cashfree_headers(),
            timeout=15,
        )
        data = resp.json() if resp.content else {}
        if resp.status_code not in (200, 201) or str(data.get("status", "")).upper() != "VALID":
            raise KycProviderError(data.get("message", "Driving License verification failed."))
        return {
            "verified": True,
            "provider": "CASHFREE",
            "ref_id": str(data.get("reference_id") or ""),
            "license_number": normalized_or_err,
            "holder_name": data.get("name", ""),
            "dob": data.get("dob", dob),
            "valid_upto": data.get("validity", {}).get("transport") or data.get("validity", {}).get("non_transport"),
            "vehicle_classes": data.get("cov_details", []),
            "status": "ACTIVE",
        }

    # SANDBOX mode
    today = date.today()
    return {
        "verified": True,
        "provider": "SANDBOX",
        "ref_id": f"SBX-DL-{uuid.uuid4().hex[:10].upper()}",
        "license_number": normalized_or_err,
        "holder_name": fallback_name or "KeralaGO Driver",
        "dob": dob or "1994-05-15",
        "valid_upto": (today + timedelta(days=365 * 8)).isoformat(),
        "vehicle_classes": ["3W-TR", "LMV-TR"],
        "status": "ACTIVE",
    }
