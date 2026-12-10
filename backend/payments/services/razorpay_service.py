"""
KeralaGo Razorpay & UPI Payment Gateway Service

Handles:
1. Razorpay Orders API creation (India UPI Intent, QR, Cards)
2. Cryptographic HMAC-SHA256 Payment Signature Verification (/payments/verify/)
3. Cryptographic HMAC-SHA256 Webhook Signature Verification (/payments/webhook/)
"""

import hmac
import hashlib
import logging
import uuid
from decimal import Decimal
from typing import Dict, Any, Optional
import requests
from django.conf import settings

logger = logging.getLogger(__name__)

RAZORPAY_ORDERS_URL = "https://api.razorpay.com/v1/orders"
RAZORPAY_WEBHOOK_SECRET = getattr(settings, 'RAZORPAY_WEBHOOK_SECRET', '') or 'whsec_keralago_sha256_mock'


def get_razorpay_keys() -> tuple[str, str, str]:
    """Reads Razorpay keys dynamically from Django settings."""
    key_id = (getattr(settings, 'RAZORPAY_KEY_ID', '') or '').strip()
    key_secret = (getattr(settings, 'RAZORPAY_KEY_SECRET', '') or '').strip()
    webhook_secret = (getattr(settings, 'RAZORPAY_WEBHOOK_SECRET', '') or RAZORPAY_WEBHOOK_SECRET).strip()
    return key_id, key_secret, webhook_secret


def is_razorpay_configured() -> bool:
    """Returns True when real Razorpay API keys are configured."""
    key_id, key_secret, _ = get_razorpay_keys()
    return bool(key_id and key_secret)


def create_payment_order(
    amount_inr: Decimal,
    receipt_id: str,
    notes: Optional[Dict[str, Any]] = None,
    description: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Creates a Razorpay order (amounts in paise: ₹1 = 100 paise).
    Calls Razorpay's live Orders API when RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET are set;
    falls back to a local sandbox order when keys are not yet configured.
    """
    key_id, key_secret, _ = get_razorpay_keys()
    amount_paise = int((Decimal(str(amount_inr)) * 100).quantize(Decimal('1')))
    clean_notes = {str(k): str(v)[:250] for k, v in (notes or {}).items()}
    order_desc = description or f"KeralaGO Payment ₹{amount_inr}"

    order_id = None
    is_sandbox = True

    if key_id and key_secret:
        try:
            res = requests.post(
                RAZORPAY_ORDERS_URL,
                auth=(key_id, key_secret),
                json={
                    "amount": amount_paise,
                    "currency": "INR",
                    "receipt": receipt_id[:40],
                    "payment_capture": 1,
                    "notes": clean_notes,
                },
                timeout=10,
            )
            data = res.json() if res.headers.get('content-type', '').startswith('application/json') else {}
            if res.status_code in (200, 201) and data.get('id'):
                order_id = data['id']
                is_sandbox = False
            else:
                err_desc = (data.get('error') or {}).get('description') or f"HTTP {res.status_code}"
                logger.error(f"[Razorpay] Order creation failed: {err_desc}")
                raise ValueError(f"Razorpay order creation failed: {err_desc}")
        except requests.RequestException as exc:
            logger.error(f"[Razorpay] Network error creating order: {exc}")
            raise ValueError(f"Unable to reach Razorpay gateway: {exc}")
    else:
        order_id = f"order_sandbox_{uuid.uuid4().hex[:14]}"
        is_sandbox = True

    return {
        "orderId": order_id,
        "amount": amount_paise,
        "amountInr": float(amount_inr),
        "currency": "INR",
        "receipt": receipt_id,
        "keyId": key_id,
        "isSandbox": is_sandbox,
        "name": "KeralaGO",
        "description": order_desc,
        "prefill": {
            "name": clean_notes.get("userName", "Customer"),
            "contact": clean_notes.get("userPhone", ""),
            "email": clean_notes.get("userEmail", ""),
        },
        "theme": {
            "color": "#10B981",
        },
        "notes": clean_notes,
    }


def verify_payment_signature(order_id: str, payment_id: str, signature: str) -> bool:
    """
    Verifies Razorpay Checkout payment signature:
    HMAC_SHA256(RAZORPAY_KEY_SECRET, f"{order_id}|{payment_id}") == signature
    """
    if not order_id or not payment_id or not signature:
        return False

    _, key_secret, _ = get_razorpay_keys()
    if not key_secret:
        # Allow sandbox-only verification when keys are unset in DEBUG/test mode
        return bool(settings.DEBUG and order_id.startswith("order_sandbox_") and signature.strip() == "sandbox_signature")

    message = f"{order_id.strip()}|{payment_id.strip()}".encode('utf-8')
    expected_sig = hmac.new(
        key=key_secret.encode('utf-8'),
        msg=message,
        digestmod=hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected_sig, signature.strip())


def verify_webhook_signature(payload_bytes: bytes, signature_header: str) -> bool:
    """
    Cryptographically verifies the HMAC SHA-256 signature sent by the Payment Gateway webhook.
    """
    _, _, webhook_secret = get_razorpay_keys()
    if not signature_header or not webhook_secret:
        return False

    try:
        expected_sig = hmac.new(
            key=webhook_secret.encode('utf-8'),
            msg=payload_bytes,
            digestmod=hashlib.sha256,
        ).hexdigest()
        return hmac.compare_digest(expected_sig, signature_header.strip())
    except Exception as exc:
        logger.warning(f"[RazorpayWebhook] Verification error: {exc}")
        return False
