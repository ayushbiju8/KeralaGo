"""Atomic payment binding and ledger posting, never credit from client input."""
from decimal import Decimal
import re
from django.conf import settings
from django.db import transaction, IntegrityError, models
from django.utils import timezone

from accounts.models import User
from drivers.models import DriverProfile
from rides.models import Ride, RideStatus, RideSettlement
from payments.models import (
    CustomerWallet, CustomerWalletTransaction, WalletTransactionType, Payment, PaymentMethod, PaymentStatus,
    PaymentIntent, PaymentPurpose, IntentStatus, MoneyPosting, PaymentRefund, PaymentWebhookEvent,
)
from .fare_service import money
from .razorpay_service import create_payment_order, get_razorpay_keys, is_razorpay_configured


ZERO = Decimal('0.00')


class PaymentError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def amount_from_paise(value):
    return Decimal(value) / 100


def _ride_settlement(ride):
    # Legacy estimates may be client-controlled. New collection requires reviewed quote and settlement.
    quote = getattr(ride, 'fare_quote', None)
    sett = getattr(ride, 'settlement', None)
    if (ride.status != RideStatus.COMPLETED or not ride.driver_id or not quote or not sett
            or ride.final_fare != quote.gross_fare or sett.gross_fare != quote.gross_fare
            or sett.platform_commission != quote.platform_commission or sett.driver_net_earnings != quote.driver_net):
        raise PaymentError("Completed ride payment is not yet reconciled.", 409)
    return sett


def _pending_intent(ride):
    return PaymentIntent.objects.filter(ride=ride).exists()


def _capture_amount(value):
    if type(value) is not int or value <= 0:
        raise PaymentError("Invalid provider payment amount.")
    return value


def _provider_payment_id(value):
    if not isinstance(value, str) or not re.fullmatch(r'pay_[A-Za-z0-9_]{1,140}', value):
        raise PaymentError("Invalid provider payment reference.")
    return value


def intent_payload(intent):
    key_id, _, _ = get_razorpay_keys()
    return {'orderId': intent.provider_order_id, 'amount': intent.amount_paise,
        'amountInr': float(amount_from_paise(intent.amount_paise)), 'currency': intent.currency,
        'receipt': str(intent.id), 'keyId': key_id, 'isSandbox': False,
        'name': 'Tazki', 'description': 'Tazki ride fare' if intent.ride_id else 'Tazki Wallet top-up',
        'purpose': intent.purpose, 'rideId': str(intent.ride_id) if intent.ride_id else None,
        'prefill': {'name': intent.owner.full_name or 'Customer', 'contact': intent.owner.mobile_number or '',
                    'email': intent.owner.email or ''}, 'theme': {'color': '#10B981'}}


def reserve_order(owner, purpose, ride, amount_paise, token):
    if not getattr(settings, 'TAZKI_ONLINE_PAYMENTS_ENABLED', False) or not is_razorpay_configured():
        raise PaymentError("Online payments are currently unavailable.", 503)
    if purpose == PaymentPurpose.WALLET_TOPUP and not getattr(settings, 'TAZKI_WALLET_ENABLED', False):
        raise PaymentError("Wallet top-ups are not enabled.", 503)
    with transaction.atomic():
        # Consistent lock ordering: ride, then owner. For wallet there is no ride lock.
        if ride:
            ride = Ride.objects.select_for_update().get(pk=ride.pk)
            if ride.customer_id != owner.id:
                raise PaymentError("Only the ride passenger can pay this fare.", 403)
            sett = _ride_settlement(ride)
            amount_paise = int(sett.gross_fare*100)
            if Payment.objects.filter(ride=ride, status=PaymentStatus.SUCCESS).exists():
                raise PaymentError("Ride already paid.", 409)
            if Payment.objects.filter(ride=ride, payment_method=PaymentMethod.CASH,
                    cash_selected_at__isnull=False).exists():
                raise PaymentError("Cash payment selected; wait for the driver to confirm receipt.", 409)
        owner = User.objects.select_for_update().get(pk=owner.pk)
        if purpose == PaymentPurpose.WALLET_TOPUP:
            wallet, _ = CustomerWallet.objects.get_or_create(user=owner)
            if wallet.reconciliation_required:
                raise PaymentError("Wallet balance requires reconciliation.", 409)
        intent = PaymentIntent.objects.filter(owner=owner, idempotency_token=token).first()
        if intent and (intent.purpose != purpose or intent.ride_id != (ride.id if ride else None)
                or intent.amount_paise != amount_paise):
            raise PaymentError("Idempotency key is already bound to different payment details.", 409)
        if not intent and ride:
            intent = PaymentIntent.objects.filter(ride=ride).first()
        if not intent and not ride:
            pending = PaymentIntent.objects.filter(owner=owner, purpose=purpose,
                status__in=[IntentStatus.CREATING, IntentStatus.PENDING]).first()
            if pending and pending.amount_paise != amount_paise:
                raise PaymentError("Resolve the pending wallet order before creating a new one.", 409)
            intent = pending
        if intent:
            if intent.status != IntentStatus.PENDING:
                raise PaymentError("Payment order already captured or awaiting reconciliation.", 409)
            return intent
        intent = PaymentIntent.objects.create(owner=owner, purpose=purpose, ride=ride,
            amount_paise=amount_paise, idempotency_token=token)
    # Persist reservation BEFORE provider call. On timeout, do not issue a second order.
    try:
        data = create_payment_order(amount_from_paise(intent.amount_paise), str(intent.id),
            notes={'intentId': str(intent.id), 'purpose': intent.purpose})
    except ValueError as exc:
        raise PaymentError(str(exc), 502) from None
    try:
        with transaction.atomic():
            if ride:
                Ride.objects.select_for_update().get(pk=ride.pk)
            intent = PaymentIntent.objects.select_for_update().get(pk=intent.pk)
            if intent.status != IntentStatus.CREATING:
                raise PaymentError("Order requires reconciliation.", 409)
            intent.provider_order_id = data['orderId']
            intent.status = IntentStatus.PENDING
            intent.save(update_fields=['provider_order_id', 'status'])
            if ride:
                # Exact mirror; not an arbitrary recent Payment attempt.
                Payment.objects.create(ride=ride, amount=amount_from_paise(intent.amount_paise),
                    payment_method=PaymentMethod.UPI, status=PaymentStatus.PENDING,
                    gateway_order_id=intent.provider_order_id)
    except IntegrityError:
        raise PaymentError("Order reference conflict; reconciliation required.", 409) from None
    return intent


def _driver_balances(user):
    sums = MoneyPosting.objects.filter(owner=user).aggregate(
        available=models.Sum('driver_available_delta'), debt=models.Sum('driver_debt_delta'))
    return sums['available'] or ZERO, sums['debt'] or ZERO


def _post_driver(ride, payment, intent=None):
    sett = _ride_settlement(ride)
    # Serialize all postings for driver; never mix historical unverified ledger with withdrawable funds.
    driver = DriverProfile.objects.select_for_update().get(user_id=ride.driver_id)
    available, debt = _driver_balances(driver.user)
    if payment.payment_method == PaymentMethod.CASH:
        debit = min(max(ZERO, available), sett.platform_commission)
        available_delta = -debit
        debt_delta = sett.platform_commission - debit
        cash = sett.gross_fare
    else:
        offset = min(max(ZERO, debt), sett.driver_net_earnings)
        available_delta = sett.driver_net_earnings - offset
        debt_delta = -offset
        cash = ZERO
    MoneyPosting.objects.create(source_key=f'ride-settled:{ride.pk}', owner=driver.user, ride=ride,
        intent=intent, kind=payment.payment_method, driver_available_delta=available_delta,
        driver_debt_delta=debt_delta, gross_delta=sett.gross_fare,
        net_earned_delta=sett.driver_net_earnings, cash_held_delta=cash,
        platform_fee_delta=sett.platform_commission)


def capture_intent(intent_id, entity, event_id=None, body_digest=None, event_type=None):
    payment_id = _provider_payment_id(entity.get('id'))
    if entity.get('status') != 'captured' or entity.get('captured') is not True:
        raise PaymentError("Payment is not captured; please check status.", 409)
    amount = _capture_amount(entity.get('amount'))
    initial = PaymentIntent.objects.filter(pk=intent_id).first()
    if not initial:
        raise PaymentError("Payment order not found.", 404)
    # Ride lock before intent, same as order creation and cash confirmation.
    try:
        with transaction.atomic():
            if initial.ride_id:
                ride = Ride.objects.select_for_update().get(pk=initial.ride_id)
            else:
                ride = None
            intent = PaymentIntent.objects.select_for_update().get(pk=intent_id)
            if (entity.get('order_id') != intent.provider_order_id or entity.get('currency') != intent.currency
                    or amount != intent.amount_paise or not intent.provider_order_id):
                raise PaymentError("Payment does not match its original order binding.", 409)
            if event_id:
                existing = PaymentWebhookEvent.objects.filter(pk=event_id).first()
                if existing and (existing.body_digest != body_digest or existing.intent_id != intent.id):
                    raise PaymentError("Webhook event identity conflict.", 409)
            if intent.status in (IntentStatus.CAPTURED, IntentStatus.REFUNDED):
                if intent.provider_payment_id != payment_id:
                    raise PaymentError("Different payment reference for captured order.", 409)
            else:
                if intent.status != IntentStatus.PENDING:
                    raise PaymentError("Order not yet reconciled.", 409)
                if PaymentIntent.objects.filter(provider_payment_id=payment_id).exclude(pk=intent.pk).exists():
                    raise PaymentError("Payment reference already bound.", 409)
                value = amount_from_paise(amount)
                if ride:
                    sett = _ride_settlement(ride)
                    if sett.gross_fare != value or ride.customer_id != intent.owner_id:
                        raise PaymentError("Ride payment binding conflict.", 409)
                    if Payment.objects.filter(ride=ride, status=PaymentStatus.SUCCESS).exists():
                        raise PaymentError("Ride payment already settled by another method.", 409)
                    payment = Payment.objects.select_for_update().get(ride=ride,
                        gateway_order_id=intent.provider_order_id, status=PaymentStatus.PENDING)
                    if payment.amount != value:
                        raise PaymentError("Conflicting ride payment amount.", 409)
                    payment.gateway_reference = payment_id
                    payment.status = PaymentStatus.SUCCESS
                    payment.paid_at = timezone.now()
                    payment.save(update_fields=['gateway_reference', 'status', 'paid_at', 'updated_at'])
                    _post_driver(ride, payment, intent)
                else:
                    User.objects.select_for_update().get(pk=intent.owner_id)
                    wallet = CustomerWallet.objects.select_for_update().get(user_id=intent.owner_id)
                    # An intent already charged must be auditable even if new top-ups are now disabled.
                    wallet.balance += value
                    wallet.save(update_fields=['balance', 'updated_at'])
                    MoneyPosting.objects.create(source_key=f'captured:{intent.pk}', owner=intent.owner,
                        intent=intent, kind='WALLET_TOPUP', wallet_delta=value)
                    CustomerWalletTransaction.objects.create(wallet=wallet, amount=value, is_credit=True,
                        transaction_type=WalletTransactionType.TOP_UP, title='Verified wallet top-up',
                        gateway_reference=payment_id)
                intent.provider_payment_id = payment_id
                intent.captured_at = timezone.now()
                intent.status = IntentStatus.CAPTURED
                intent.save(update_fields=['provider_payment_id', 'captured_at', 'status'])
            if event_id and not PaymentWebhookEvent.objects.filter(pk=event_id).exists():
                PaymentWebhookEvent.objects.create(event_id=event_id, body_digest=body_digest,
                    event_type=event_type, intent=intent)
            return intent
    except (IntegrityError, Payment.DoesNotExist, CustomerWallet.DoesNotExist, DriverProfile.DoesNotExist):
        raise PaymentError("Payment records require reconciliation.", 409) from None


def customer_select_cash(ride, owner):
    with transaction.atomic():
        ride = Ride.objects.select_for_update().get(pk=ride.pk)
        if ride.customer_id != owner.id:
            raise PaymentError("Only the ride passenger can choose cash.", 403)
        sett = _ride_settlement(ride)
        existing = Payment.objects.filter(ride=ride, status=PaymentStatus.SUCCESS).first()
        if existing:
            if existing.payment_method != PaymentMethod.CASH:
                raise PaymentError("Ride has already been paid online.", 409)
            return existing
        if _pending_intent(ride):
            raise PaymentError("Online order exists. Check payment status before paying cash.", 409)
        payment = Payment.objects.filter(ride=ride, status=PaymentStatus.PENDING, gateway_order_id='').first()
        if not payment:
            payment = Payment.objects.create(ride=ride, amount=sett.gross_fare, payment_method=PaymentMethod.CASH)
        if not payment.cash_selected_at:
            payment.payment_method = PaymentMethod.CASH
            payment.cash_selected_at = timezone.now()
            payment.save(update_fields=['payment_method', 'cash_selected_at', 'updated_at'])
        return payment


def confirm_driver_cash(ride, driver_user):
    with transaction.atomic():
        ride = Ride.objects.select_for_update().get(pk=ride.pk)
        if ride.driver_id != driver_user.id:
            raise PaymentError("Only the assigned driver can confirm cash received.", 403)
        sett = _ride_settlement(ride)
        payment = Payment.objects.filter(ride=ride, status=PaymentStatus.SUCCESS).first()
        if payment:
            return payment
        if _pending_intent(ride):
            raise PaymentError("Online order exists. Reconcile online payment before confirming cash.", 409)
        payment = Payment.objects.filter(ride=ride, payment_method=PaymentMethod.CASH,
            status=PaymentStatus.PENDING, gateway_order_id='').first()
        if not payment or payment.amount != sett.gross_fare:
            raise PaymentError("Passenger has not selected cash for this ride.", 409)
        payment.status = PaymentStatus.SUCCESS
        payment.paid_at = timezone.now()
        payment.gateway_reference = f'CASH_{ride.id}'
        payment.save(update_fields=['status', 'paid_at', 'gateway_reference', 'updated_at'])
        _post_driver(ride, payment)
        return payment


def refund_intent(entity, event_id, body_digest, event_type):
    payment_id = _provider_payment_id(entity.get('payment_id'))
    refund_id = entity.get('id')
    if not isinstance(refund_id, str) or not re.fullmatch(r'rfnd_[A-Za-z0-9_]{1,140}', refund_id):
        raise PaymentError("Invalid refund reference.")
    if entity.get('status') != 'processed':
        raise PaymentError("Refund not processed.", 409)
    amount = _capture_amount(entity.get('amount'))
    initial = PaymentIntent.objects.filter(provider_payment_id=payment_id).first()
    if not initial:
        raise PaymentError("Original payment not found.", 404)
    with transaction.atomic():
        ride = Ride.objects.select_for_update().get(pk=initial.ride_id) if initial.ride_id else None
        intent = PaymentIntent.objects.select_for_update().get(pk=initial.pk)
        existing_event = PaymentWebhookEvent.objects.filter(pk=event_id).first()
        if existing_event and (existing_event.body_digest != body_digest or existing_event.intent_id != intent.id):
            raise PaymentError("Webhook event identity conflict.", 409)
        existing = PaymentRefund.objects.filter(pk=refund_id).first()
        if existing:
            if existing.intent_id != intent.pk or existing.amount_paise != amount:
                raise PaymentError("Refund reference conflict.", 409)
        else:
            previous = intent.refunds.aggregate(total=models.Sum('amount_paise'))['total'] or 0
            if previous+amount > intent.amount_paise or intent.status not in (IntentStatus.CAPTURED, IntentStatus.REFUNDED):
                raise PaymentError("Refund exceeds captured amount.", 409)
            refund = amount_from_paise(amount)
            if ride:
                sett = _ride_settlement(ride)
                # Cumulative rounding prevents fractional-paise drift across partial refunds.
                net = money(sett.driver_net_earnings * Decimal(previous+amount)/intent.amount_paise) - money(sett.driver_net_earnings * Decimal(previous)/intent.amount_paise)
                driver = DriverProfile.objects.select_for_update().get(user_id=ride.driver_id)
                avail, _ = _driver_balances(driver.user)
                debit = min(max(ZERO, avail), net)
                MoneyPosting.objects.create(source_key=f'refund:{refund_id}', owner=driver.user, ride=ride,
                    intent=intent, kind='REFUND', driver_available_delta=-debit, driver_debt_delta=net-debit,
                    gross_delta=-refund, net_earned_delta=-net, platform_fee_delta=-(refund-net))
            else:
                User.objects.select_for_update().get(pk=intent.owner_id)
                wallet = CustomerWallet.objects.select_for_update().get(user_id=intent.owner_id)
                # Stored-value spend is disabled. Flag any unexpected shortfall for reconciliation.
                wallet.balance -= refund
                if wallet.balance < 0:
                    wallet.balance = ZERO
                    wallet.reconciliation_required = True
                wallet.save(update_fields=['balance','reconciliation_required','updated_at'])
                MoneyPosting.objects.create(source_key=f'refund:{refund_id}', owner=intent.owner,
                    intent=intent, kind='REFUND', wallet_delta=-refund)
                CustomerWalletTransaction.objects.create(wallet=wallet, amount=refund, is_credit=False,
                    transaction_type=WalletTransactionType.REFUND, title='Verified wallet refund', gateway_reference=refund_id)
            PaymentRefund.objects.create(provider_refund_id=refund_id, intent=intent, amount_paise=amount)
            if previous+amount == intent.amount_paise:
                intent.status = IntentStatus.REFUNDED
                intent.save(update_fields=['status'])
        if not existing_event:
            PaymentWebhookEvent.objects.create(event_id=event_id, body_digest=body_digest,
                event_type=event_type, intent=intent)
    return intent


def verified_response(intent):
    value = amount_from_paise(intent.amount_paise)
    data = {'success': True, 'status': 'paid' if intent.ride_id else 'credited',
        'paymentStatus': PaymentStatus.SUCCESS, 'paymentMethod': PaymentMethod.UPI,
        'gatewayReference': intent.provider_payment_id, 'amount': float(value)}
    if not intent.ride_id:
        wallet = CustomerWallet.objects.get(user=intent.owner)
        data['balance'] = 0.0 if wallet.reconciliation_required else float(wallet.balance)
        data['reconciliationRequired'] = wallet.reconciliation_required
    if intent.status == IntentStatus.REFUNDED:
        data.update(success=False, status='refunded')
    return data
