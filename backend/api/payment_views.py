"""Authenticated payment endpoints; provider webhook independently authenticated by HMAC."""
import hashlib
import json
import re
import uuid
from decimal import Decimal, InvalidOperation

from django.db import IntegrityError
from rest_framework.decorators import api_view, permission_classes, authentication_classes
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response

from rides.models import Ride
from payments.models import PaymentIntent, PaymentPurpose, PaymentStatus
from payments.services.razorpay_service import fetch_payment, verify_payment_signature, verify_webhook_signature
from payments.services.settlement_service import (
    PaymentError, reserve_order, intent_payload, capture_intent, verified_response, customer_select_cash,
    confirm_driver_cash, refund_intent,
)


def _error(exc):
    return Response({'error': str(exc)}, status=exc.status)


def _request_ride(value):
    # Payment routes use full UUID only; display prefixes are not financial identifiers.
    try:
        ride_id = uuid.UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        raise PaymentError("A full ride reference is required.") from None
    return Ride.objects.filter(pk=ride_id).first()


def _customer(request):
    user = request.user
    if not user.is_authenticated:
        raise PaymentError("Authentication required.", 401)
    if not user.is_customer or user.is_staff or user.is_superuser or user.role == 'ADMIN':
        raise PaymentError("Customer account required.", 403)
    return user


def _payment_ride(request, raw_id, driver=False):
    ride = _request_ride(raw_id)
    if not ride or (ride.customer_id != request.user.id and ride.driver_id != request.user.id):
        raise PaymentError("Ride not found.", 404)
    if driver and ride.driver_id != request.user.id:
        raise PaymentError("Only the assigned driver may confirm receipt of cash.", 403)
    if not driver and ride.customer_id != request.user.id:
        raise PaymentError("Only the passenger may pay for this ride.", 403)
    return ride


def _paise(raw):
    try:
        value = Decimal(str(raw)) * 100
        if not value.is_finite() or value != value.to_integral_value() or not 100 <= value <= 10000000:
            raise ValueError()
        return int(value)
    except (ValueError, TypeError, InvalidOperation):
        raise PaymentError("Enter a valid wallet top-up amount from ₹1 to ₹100,000.") from None


@api_view(['POST'])
@permission_classes([IsAuthenticated])
def create_payment_order_view(request):
    try:
        if not isinstance(request.data, dict):
            raise PaymentError('Payment payload must be an object.')
        purpose = request.data.get('purpose')
        if purpose not in PaymentPurpose.values:
            raise PaymentError("Payment purpose is required.")
        raw_ride = request.data.get('ride_id') or request.data.get('rideId')
        if purpose == PaymentPurpose.RIDE and not raw_ride:
            raise PaymentError("Ride reference is required.")
        if purpose == PaymentPurpose.WALLET_TOPUP and raw_ride:
            raise PaymentError("Wallet top-up must not include a ride.")
        if raw_ride:
            ride = _payment_ride(request, raw_ride)
            customer = _customer(request)
            # Ride amount is derived from stored quote/settlement, never from caller.
            amount = 0
        else:
            ride = None
            customer = _customer(request)
            amount = _paise(request.data.get('amount'))
        token = request.data.get('idempotency_key') or request.headers.get('Idempotency-Key')
        if not isinstance(token, str) or not re.fullmatch(r'[A-Za-z0-9_:-]{8,100}', token):
            raise PaymentError("An idempotency key is required.")
        intent = reserve_order(customer, purpose, ride, amount, token)
        return Response(intent_payload(intent), status=201)
    except PaymentError as exc:
        return _error(exc)


@api_view(['POST'])
@permission_classes([IsAuthenticated])
def verify_payment_view(request):
    try:
        if not isinstance(request.data, dict):
            raise PaymentError('Payment payload must be an object.')
        order_id = request.data.get('razorpay_order_id') or request.data.get('orderId')
        payment_id = request.data.get('razorpay_payment_id') or request.data.get('paymentId')
        signature = request.data.get('razorpay_signature') or request.data.get('signature')
        if not all(isinstance(v, str) and v and len(v)<=150 for v in (order_id,payment_id,signature)):
            raise PaymentError("Payment order, payment reference and signature are required.")
        intent = PaymentIntent.objects.filter(provider_order_id=order_id).first()
        if not intent or intent.owner_id != request.user.id:
            raise PaymentError("Payment order not found.", 404)
        _customer(request)
        # Optional compatibility fields are not authoritative, but mismatches are rejected.
        if 'purpose' in request.data and request.data.get('purpose') != intent.purpose:
            raise PaymentError("Payment purpose does not match order.", 409)
        if 'ride_id' in request.data or 'rideId' in request.data:
            raw = request.data.get('ride_id') or request.data.get('rideId') or ''
            if raw != (str(intent.ride_id) if intent.ride_id else ''):
                raise PaymentError("Ride does not match payment order.", 409)
        if 'amount' in request.data and request.data.get('amount') is not None:
            try:
                value = Decimal(str(request.data['amount'])) * 100
                if not value.is_finite() or value != intent.amount_paise:
                    raise ValueError()
            except (TypeError, ValueError, InvalidOperation):
                raise PaymentError("Amount does not match payment order.", 409) from None
        if not verify_payment_signature(order_id, payment_id, signature):
            raise PaymentError("Invalid payment signature.", 403)
        try:
            entity = fetch_payment(payment_id)
        except ValueError as exc:
            raise PaymentError(str(exc), 503) from None
        return Response(verified_response(capture_intent(intent.id, entity)))
    except PaymentError as exc:
        return _error(exc)


def _cash_response(payment):
    paid = payment.status == PaymentStatus.SUCCESS
    return Response({'success': True, 'status': 'paid' if paid else 'awaiting_driver_confirmation',
        'paymentStatus': payment.status, 'paymentMethod': payment.payment_method,
        'gatewayReference': payment.gateway_reference, 'amount': float(payment.amount)})


@api_view(['POST'])
@permission_classes([IsAuthenticated])
def confirm_cash_payment_view(request, ride_id):
    try:
        ride = _payment_ride(request, ride_id, driver=True)
        return _cash_response(confirm_driver_cash(ride, request.user))
    except PaymentError as exc:
        return _error(exc)


@api_view(['POST'])
@permission_classes([IsAuthenticated])
def customer_pay_cash_view(request, ride_id):
    try:
        customer = _customer(request)
        ride = _payment_ride(request, ride_id)
        return _cash_response(customer_select_cash(ride, customer))
    except PaymentError as exc:
        return _error(exc)


@api_view(['POST'])
@authentication_classes([])
@permission_classes([AllowAny])
def payment_webhook_view(request):
    """Verified raw-body signature; no DEBUG bypass or contact-number account matching."""
    raw = request.body
    if len(raw) > 256 * 1024:
        return Response({'error': 'Webhook payload too large.'}, status=413)
    if not verify_webhook_signature(raw, request.headers.get('X-Razorpay-Signature', '')):
        return Response({'error': 'Invalid webhook signature.'}, status=403)
    try:
        event = json.loads(raw)
        if not isinstance(event, dict):
            raise ValueError()
        event_type = event.get('event')
        event_id = request.headers.get('X-Razorpay-Event-Id')
        if not isinstance(event_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,150}', event_id):
            raise ValueError()
        digest = hashlib.sha256(raw).hexdigest()
        # Only the provider-captured or processed/refunded state can post money.
        if event_type in ('payment.captured', 'order.paid'):
            entity = event['payload']['payment']['entity']
            if not isinstance(entity, dict):
                raise ValueError()
            intent = PaymentIntent.objects.filter(provider_order_id=entity.get('order_id')).first()
            if not intent:
                raise PaymentError("Payment order requires reconciliation.", 404)
            capture_intent(intent.id, entity, event_id, digest, event_type)
        elif event_type == 'refund.processed':
            entity = event['payload']['refund']['entity']
            if not isinstance(entity, dict):
                raise ValueError()
            refund_intent(entity, event_id, digest, event_type)
        else:
            # payment.failed is an attempt failure, never proof that a provider order cannot capture later.
            return Response({'status': 'ignored'})
        return Response({'status': 'processed'})
    except PaymentError as exc:
        return _error(exc)
    except IntegrityError:
        return Response({'error': 'Webhook identity conflict; reconciliation required.'}, status=409)
    except (ValueError, TypeError, KeyError):
        return Response({'error': 'Invalid webhook payload.'}, status=400)
