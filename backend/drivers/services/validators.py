import hashlib
import re
from django.conf import settings

# Verhoeff algorithm tables for 12-digit Aadhaar checksum validation
_VERHOEFF_D = (
    (0, 1, 2, 3, 4, 5, 6, 7, 8, 9),
    (1, 2, 3, 4, 0, 6, 7, 8, 9, 5),
    (2, 3, 4, 0, 1, 7, 8, 9, 5, 6),
    (3, 4, 0, 1, 2, 8, 9, 5, 6, 7),
    (4, 0, 1, 2, 3, 9, 5, 6, 7, 8),
    (5, 9, 8, 7, 6, 0, 4, 3, 2, 1),
    (6, 5, 9, 8, 7, 1, 0, 4, 3, 2),
    (7, 6, 5, 9, 8, 2, 1, 0, 4, 3),
    (8, 7, 6, 5, 9, 3, 2, 1, 0, 4),
    (9, 8, 7, 6, 5, 4, 3, 2, 1, 0),
)

_VERHOEFF_P = (
    (0, 1, 2, 3, 4, 5, 6, 7, 8, 9),
    (1, 5, 7, 6, 2, 8, 3, 0, 9, 4),
    (5, 8, 0, 3, 7, 9, 6, 1, 4, 2),
    (8, 9, 1, 6, 0, 4, 3, 5, 2, 7),
    (9, 4, 5, 3, 1, 2, 6, 8, 7, 0),
    (4, 2, 8, 6, 5, 7, 3, 9, 0, 1),
    (2, 7, 9, 3, 8, 0, 6, 4, 1, 5),
    (7, 0, 4, 6, 9, 1, 3, 2, 5, 8),
)

# Standard Indian RTO plate (e.g. KL 07 CA 4589, KL07CA4589) or BH series (22 BH 1234 AB)
_RTO_PLATE_RE = re.compile(r"^[A-Z]{2}[0-9]{1,2}[A-Z]{1,3}[0-9]{4}$")
_BH_PLATE_RE = re.compile(r"^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$")

# Indian Sarathi DL format: 2-letter state + 2-digit RTO + 4-digit year + 7-digit serial (15 chars)
_DL_RE = re.compile(r"^[A-Z]{2}[0-9]{2}(19|20)[0-9]{2}[0-9]{7}$")


def clean_aadhaar(aadhaar_number: str) -> str:
    """Strip whitespace and hyphens from an Aadhaar string."""
    return re.sub(r"[\s\-]+", "", str(aadhaar_number or "")).strip()


def validate_aadhaar_verhoeff(aadhaar_number: str) -> tuple[bool, str]:
    """
    Validate a 12-digit Indian Aadhaar number using UIDAI rules and Verhoeff checksum.
    Returns (is_valid, error_message_or_cleaned_value).
    """
    cleaned = clean_aadhaar(aadhaar_number)
    if not cleaned.isdigit() or len(cleaned) != 12:
        return False, "Aadhaar number must be exactly 12 digits."
    if cleaned[0] in ("0", "1"):
        return False, "Aadhaar number cannot start with 0 or 1."

    checksum = 0
    for idx, ch in enumerate(reversed(cleaned)):
        checksum = _VERHOEFF_D[checksum][_VERHOEFF_P[idx % 8][int(ch)]]

    if checksum != 0:
        return False, "Invalid Aadhaar number (checksum verification failed)."
    return True, cleaned


def mask_aadhaar(aadhaar_number: str) -> str:
    """Return UIDAI-compliant masked Aadhaar string (XXXX-XXXX-1234)."""
    cleaned = clean_aadhaar(aadhaar_number)
    last4 = cleaned[-4:] if len(cleaned) >= 4 else cleaned
    return f"XXXX-XXXX-{last4}"


def hash_aadhaar(aadhaar_number: str) -> str:
    """Return salted SHA-256 hex digest of a cleaned Aadhaar number."""
    cleaned = clean_aadhaar(aadhaar_number)
    salt = getattr(settings, "SECRET_KEY", "keralago-kyc-salt")
    payload = f"{salt}:{cleaned}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def normalize_and_validate_rc(reg_number: str) -> tuple[bool, str]:
    """
    Normalize and validate an Indian vehicle registration number (RC).
    Returns (is_valid, normalized_plate_or_error).
    """
    compact = re.sub(r"[\s\-]+", "", str(reg_number or "")).upper()
    if not compact:
        return False, "Vehicle registration number is required."

    if _RTO_PLATE_RE.match(compact):
        # Format cleanly as e.g. KL 07 CA 4589
        match = re.match(r"^([A-Z]{2})([0-9]{1,2})([A-Z]{1,3})([0-9]{4})$", compact)
        if match:
            st, rto, series, num = match.groups()
            return True, f"{st} {rto.zfill(2)} {series} {num}"
        return True, compact

    if _BH_PLATE_RE.match(compact):
        match = re.match(r"^([0-9]{2})(BH)([0-9]{4})([A-Z]{1,2})$", compact)
        if match:
            yr, bh, num, series = match.groups()
            return True, f"{yr} {bh} {num} {series}"
        return True, compact

    return False, "Invalid vehicle registration format (expected e.g. KL 07 CA 4589)."


def normalize_and_validate_dl(license_number: str) -> tuple[bool, str]:
    """
    Normalize and validate an Indian Driving License number (Sarathi format).
    Returns (is_valid, normalized_dl_or_error).
    """
    compact = re.sub(r"[\s\-/]+", "", str(license_number or "")).upper()
    if not compact:
        return False, "Driving license number is required."

    if _DL_RE.match(compact):
        formatted = f"{compact[:2]}-{compact[2:4]}-{compact[4:8]}-{compact[8:]}"
        return True, formatted

    return False, "Invalid Driving License format (expected e.g. KL-07-2022-0045892)."


def names_match(name_a: str, name_b: str) -> float:
    """
    Compute token-based similarity between two names (0.0 to 1.0).
    Handles middle initials and reordered tokens common in Indian names.
    """
    tokens_a = {t for t in re.split(r"[\s\.]+", str(name_a or "").lower().strip()) if len(t) > 1}
    tokens_b = {t for t in re.split(r"[\s\.]+", str(name_b or "").lower().strip()) if len(t) > 1}
    if not tokens_a or not tokens_b:
        return 0.0
    intersection = tokens_a & tokens_b
    union = tokens_a | tokens_b
    return round(len(intersection) / len(union), 2)
