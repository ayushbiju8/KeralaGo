"""Sanitize images and encrypt evidence in the database. No public media service."""
import base64
import hashlib
import io
import os
import warnings
from cryptography.fernet import Fernet, InvalidToken
from PIL import Image, UnidentifiedImageError

MAX_UPLOAD_BYTES = 1536 * 1024
MAX_PIXELS = 8_000_000
RETENTION_DAYS = 30


class EvidenceError(Exception):
    pass


def cipher():
    try:
        return Fernet(os.environ["KYC_MEDIA_ENCRYPTION_KEY"].encode("ascii"))
    except (KeyError, ValueError, UnicodeError):
        raise EvidenceError("Private document storage is not configured.")


def sanitize_image(encoded):
    if not isinstance(encoded, str) or len(encoded) > (MAX_UPLOAD_BYTES * 4 // 3 + 4):
        raise EvidenceError("Image must be at most 1.5 MB.")
    try:
        raw = base64.b64decode(encoded, validate=True)
        if not raw or len(raw) > MAX_UPLOAD_BYTES:
            raise EvidenceError("Image must be at most 1.5 MB.")
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw)) as image:
                if image.format not in {"JPEG", "PNG"} or image.width * image.height > MAX_PIXELS:
                    raise EvidenceError("Use a JPEG or PNG image of at most 8 megapixels.")
                # Decode and re-encode to avoid storing metadata, appended payload or active content.
                image.load()
                output = io.BytesIO()
                image.convert("RGB").save(output, format="JPEG", quality=90, optimize=True)
        if output.tell() > MAX_UPLOAD_BYTES:
            raise EvidenceError("Please choose a smaller image.")
        return output.getvalue()
    except (ValueError, OSError, UnidentifiedImageError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise EvidenceError("Use a valid JPEG or PNG image.")


def encrypt_image(encoded):
    key = cipher()
    raw = sanitize_image(encoded)
    return key.encrypt(raw), hashlib.sha256(raw).hexdigest()


def decrypt_image(evidence):
    try:
        raw = cipher().decrypt(bytes(evidence.ciphertext))
    except InvalidToken:
        raise EvidenceError("Private image is no longer accessible.")
    if hashlib.sha256(raw).hexdigest() != evidence.content_sha256:
        raise EvidenceError("Private image failed the integrity check.")
    return base64.b64encode(raw).decode("ascii")
