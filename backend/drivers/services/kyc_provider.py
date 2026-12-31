"""Provider boundary: live issuer adapters must be independently validated before enabling."""
import os


class KycProviderError(Exception):
    pass


def get_kyc_provider_name():
    return os.getenv("KYC_PROVIDER", "DISABLED").strip().upper() or "DISABLED"


def _unavailable(*args, **kwargs):
    raise KycProviderError("External issuer verification has not been configured and validated.")


initiate_aadhaar_otp = _unavailable
verify_aadhaar_otp = _unavailable
verify_vehicle_rc = _unavailable
verify_driving_license = _unavailable
