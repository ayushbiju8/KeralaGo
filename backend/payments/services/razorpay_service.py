"""Razorpay server API. Never simulate payment success or use fallback secrets."""
import hashlib
import hmac
import re
from decimal import Decimal
from django.conf import settings
import requests

RAZORPAY_ORDERS_URL = "https://api.razorpay.com/v1/orders"
RAZORPAY_WEBHOOK_SECRET = ''  # legacy import compatibility; no usable default


def get_razorpay_keys():
    return tuple((getattr(settings, name, '') or '').strip() for name in (
        'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'))


def is_razorpay_configured():
    key_id, key_secret, webhook_secret = get_razorpay_keys()
    return bool(key_id and key_secret and webhook_secret and (
        (key_id.startswith('rzp_test_') and getattr(settings, 'TAZKI_TEST_PAYMENTS_ENABLED', False))
        or (key_id.startswith('rzp_live_') and getattr(settings, 'TAZKI_LIVE_PAYMENTS_ENABLED', False))))


def create_payment_order(amount_inr, receipt_id, notes=None, description=None):
    """Return a real provider order. Any uncertain outcome remains unresolved locally."""
    if not is_razorpay_configured():
        raise ValueError("Online payment is not configured.")
    key_id, key_secret, _ = get_razorpay_keys()
    amount = int(Decimal(str(amount_inr)) * 100)
    try:
        response = requests.post(RAZORPAY_ORDERS_URL, auth=(key_id, key_secret),
            json={'amount': amount, 'currency': 'INR', 'receipt': receipt_id,
                  'notes': notes or {}}, timeout=(3, 8))
        response.raise_for_status()
        entity = response.json()
        if (not isinstance(entity.get('id'), str) or not re.fullmatch(r'order_[A-Za-z0-9_]+', entity['id'])
                or entity.get('amount') != amount or entity.get('currency') != 'INR'
                or entity.get('receipt') != receipt_id):
            raise ValueError()
    except (requests.RequestException, ValueError, KeyError, TypeError):
        raise ValueError("Order not confirmed. Do not retry with a different payment method; reconciliation may be required.") from None
    return {'orderId': entity['id']}


def fetch_payment(payment_id):
    if not is_razorpay_configured() or not re.fullmatch(r'pay_[A-Za-z0-9_]{1,140}', payment_id):
        raise ValueError("Unable to verify payment.")
    key_id, key_secret, _ = get_razorpay_keys()
    try:
        response = requests.get(f'https://api.razorpay.com/v1/payments/{payment_id}', auth=(key_id, key_secret), timeout=(3, 8))
        response.raise_for_status()
        entity = response.json()
        if entity.get('id') != payment_id:
            raise ValueError()
        return entity
    except (requests.RequestException, ValueError, KeyError, TypeError):
        raise ValueError("Payment confirmation is pending. Check status before paying again.") from None


def _verify(key, body, signature):
    if not key or not isinstance(signature, str) or not re.fullmatch(r'[a-fA-F0-9]{64}', signature):
        return False
    expected = hmac.new(key.encode(), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature.lower())


def verify_payment_signature(order_id, payment_id, signature):
    _, secret, _ = get_razorpay_keys()
    return bool(order_id and payment_id and _verify(secret, f'{order_id}|{payment_id}'.encode(), signature))


def verify_webhook_signature(payload_bytes, signature_header):
    _, _, secret = get_razorpay_keys()
    return _verify(secret, payload_bytes, signature_header)
