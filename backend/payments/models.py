import uuid
from decimal import Decimal
from django.db import models
from django.conf import settings
from django.core.validators import MinValueValidator


class PaymentMethod(models.TextChoices):
    CASH = "CASH", "Cash"
    UPI = "UPI", "UPI"
    GATEWAY = "GATEWAY", "Online Gateway"


class PaymentStatus(models.TextChoices):
    PENDING = "PENDING", "Pending"
    SUCCESS = "SUCCESS", "Success"
    FAILED = "FAILED", "Failed"


class Payment(models.Model):
    """
    Payment attempt or transaction for a ride.
    Allows multiple payment attempts, but only exactly one SUCCESS per ride.
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    ride = models.ForeignKey(
        'rides.Ride',
        on_delete=models.PROTECT,
        related_name="payments"
    )
    amount = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        validators=[MinValueValidator(Decimal("0.00"))],
        help_text="Transaction amount in INR"
    )
    payment_method = models.CharField(
        max_length=20,
        choices=PaymentMethod.choices
    )
    status = models.CharField(
        max_length=20,
        choices=PaymentStatus.choices,
        default=PaymentStatus.PENDING,
        db_index=True
    )
    gateway_order_id = models.CharField(
        max_length=120,
        blank=True,
        default="",
        db_index=True,
        help_text="Razorpay Order ID (order_...)"
    )
    gateway_reference = models.CharField(
        max_length=150,
        null=True,
        blank=True,
        db_index=True,
        help_text="Reference ID from Razorpay / Stripe / Bank"
    )
    idempotency_key = models.UUIDField(
        unique=True,
        default=uuid.uuid4,
        help_text="Unique idempotency token to prevent double-charging"
    )
    cash_selected_at = models.DateTimeField(null=True, blank=True)
    paid_at = models.DateTimeField(
        null=True,
        blank=True
    )
    created_at = models.DateTimeField(
        auto_now_add=True
    )
    updated_at = models.DateTimeField(
        auto_now=True
    )

    class Meta:
        db_table = "payments_payment"
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["ride", "status"], name="payment_ride_status_idx"),
            models.Index(fields=["status", "created_at"], name="payment_status_created_idx"),
        ]
        constraints = [
            models.CheckConstraint(
                condition=models.Q(amount__gte=Decimal("0.00")),
                name="payment_amount_gte_zero"
            ),
            # Only ONE SUCCESSFUL payment may exist for a ride
            models.UniqueConstraint(
                fields=["ride"],
                condition=models.Q(status=PaymentStatus.SUCCESS),
                name="unique_successful_payment_per_ride"
            ),
        ]

    def __str__(self):
        return f"Payment {self.id} for Ride {self.ride_id}: ₹{self.amount} ({self.status})"


class LedgerEntryType(models.TextChoices):
    RIDE_EARNING = "RIDE_EARNING", "Ride Earning"
    COMMISSION = "COMMISSION", "Platform Commission"
    ADJUSTMENT = "ADJUSTMENT", "Adjustment"
    PAYOUT = "PAYOUT", "Payout"


class PayoutStatus(models.TextChoices):
    PENDING = "PENDING", "Pending"
    PROCESSING = "PROCESSING", "Processing"
    SUCCESS = "SUCCESS", "Success"
    FAILED = "FAILED", "Failed"


class Payout(models.Model):
    """
    Bank transfer or withdrawal payout record to a driver.
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    driver = models.ForeignKey(
        'drivers.DriverProfile',
        on_delete=models.PROTECT,
        related_name="payouts"
    )
    amount = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        validators=[MinValueValidator(Decimal("0.01"))],
        help_text="Disbursement amount in INR"
    )
    status = models.CharField(
        max_length=20,
        choices=PayoutStatus.choices,
        default=PayoutStatus.PENDING,
        db_index=True
    )
    gateway_reference = models.CharField(
        max_length=150,
        blank=True,
        null=True,
        help_text="Bank payout transaction / UTR reference"
    )
    processed_at = models.DateTimeField(
        null=True,
        blank=True
    )
    created_at = models.DateTimeField(
        auto_now_add=True
    )
    updated_at = models.DateTimeField(
        auto_now=True
    )

    class Meta:
        db_table = "payments_payout"
        ordering = ["-created_at"]
        constraints = [
            models.CheckConstraint(
                condition=models.Q(amount__gt=Decimal("0.00")),
                name="payout_amount_positive"
            ),
        ]

    def __str__(self):
        return f"Payout {self.id} to Driver {self.driver.license_number}: ₹{self.amount} ({self.status})"


class DriverLedgerEntry(models.Model):
    """
    Auditable financial double-entry ledger for driver balance tracking.
    Never update or delete existing entries; append-only audit trail.
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    driver = models.ForeignKey(
        'drivers.DriverProfile',
        on_delete=models.PROTECT,
        related_name="ledger_entries"
    )
    ride = models.ForeignKey(
        'rides.Ride',
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="ledger_entries"
    )
    payout = models.ForeignKey(
        Payout,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="ledger_entries"
    )
    entry_type = models.CharField(
        max_length=30,
        choices=LedgerEntryType.choices
    )
    amount = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        validators=[MinValueValidator(Decimal("0.01"))],
        help_text="Positive amount for this entry"
    )
    description = models.CharField(
        max_length=255
    )
    created_at = models.DateTimeField(
        auto_now_add=True
    )
    updated_at = models.DateTimeField(
        auto_now=True
    )

    class Meta:
        db_table = "payments_driver_ledger"
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["driver", "entry_type"], name="ledger_driver_type_idx"),
            models.Index(fields=["driver", "created_at"], name="ledger_driver_created_idx"),
        ]
        constraints = [
            models.CheckConstraint(
                condition=models.Q(amount__gt=Decimal("0.00")),
                name="ledger_amount_positive"
            ),
        ]

    def __str__(self):
        return f"LedgerEntry({self.driver.license_number}, {self.entry_type}): ₹{self.amount}"


class CustomerWallet(models.Model):
    """
    Passenger digital balance wallet and cashback tracker.
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="wallet"
    )
    balance = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        default=Decimal("0.00"),
        validators=[MinValueValidator(Decimal("0.00"))],
        help_text="Available wallet balance in INR"
    )
    reconciliation_required = models.BooleanField(default=False, help_text="Legacy or disputed balance is held pending reconciliation")
    cashback_earned = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        default=Decimal("0.00"),
        validators=[MinValueValidator(Decimal("0.00"))],
        help_text="Total cumulative cashback reward earned"
    )
    created_at = models.DateTimeField(
        auto_now_add=True
    )
    updated_at = models.DateTimeField(
        auto_now=True
    )

    class Meta:
        db_table = "payments_customer_wallet"

    def __str__(self):
        return f"Wallet({self.user.mobile_number}): ₹{self.balance}"


class WalletTransactionType(models.TextChoices):
    TOP_UP = "TOP_UP", "Wallet Top-up"
    RIDE_PAYMENT = "RIDE_PAYMENT", "Ride Payment"
    CASHBACK = "CASHBACK", "Cashback Reward"
    REFUND = "REFUND", "Refund"


class CustomerWalletTransaction(models.Model):
    """
    Immutable ledger of credits and debits to passenger wallet.
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    wallet = models.ForeignKey(
        CustomerWallet,
        on_delete=models.PROTECT,
        related_name="transactions"
    )
    amount = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        validators=[MinValueValidator(Decimal("0.01"))]
    )
    is_credit = models.BooleanField(
        default=True,
        help_text="True for credit (+), False for debit (-)"
    )
    transaction_type = models.CharField(
        max_length=30,
        choices=WalletTransactionType.choices
    )
    title = models.CharField(
        max_length=150,
        help_text="e.g. Ride Fare #KL-TRIP-901 or Top-up via GPay"
    )
    ride = models.ForeignKey(
        'rides.Ride',
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="wallet_transactions"
    )
    gateway_reference = models.CharField(
        max_length=150,
        blank=True,
        null=True
    )
    created_at = models.DateTimeField(
        auto_now_add=True
    )

    class Meta:
        db_table = "payments_wallet_transaction"
        ordering = ["-created_at"]

    def __str__(self):
        sign = "+" if self.is_credit else "-"
        return f"{self.title}: {sign}₹{self.amount} ({self.created_at.strftime('%d %b')})"


class SavedMethodType(models.TextChoices):
    UPI = "UPI", "UPI (Google Pay / PhonePe)"
    CARD = "CARD", "Credit / Debit Card"
    WALLET = "WALLET", "KeralaGO Wallet"
    CASH = "CASH", "Cash on Arrival"


class UserSavedPaymentMethod(models.Model):
    """
    Saved payment method profile (e.g. linked UPI ID, masked card token).
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="saved_payment_methods"
    )
    method_type = models.CharField(
        max_length=20,
        choices=SavedMethodType.choices
    )
    title = models.CharField(
        max_length=100,
        help_text="e.g. UPI (Google Pay / PhonePe), HDFC Platinum Debit Card"
    )
    subtitle = models.CharField(
        max_length=150,
        help_text="e.g. Linked ID: arun@okaxis or •••• 4821"
    )
    identifier = models.CharField(
        max_length=255,
        blank=True,
        default="",
        help_text="Masked card number or UPI handle or gateway token"
    )
    is_default = models.BooleanField(
        default=False
    )
    created_at = models.DateTimeField(
        auto_now_add=True
    )
    updated_at = models.DateTimeField(
        auto_now=True
    )

    class Meta:
        db_table = "payments_user_saved_method"
        ordering = ["-is_default", "-created_at"]

    def __str__(self):
        return f"{self.title} - {self.user.mobile_number}"


class FareQuote(models.Model):
    """A short-lived, one-time server-priced route; no client amount is authoritative."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    customer = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    category = models.ForeignKey('vehicles.VehicleCategory', on_delete=models.PROTECT)
    fare_config = models.ForeignKey('rides.FareConfig', on_delete=models.PROTECT)
    coupon = models.ForeignKey('rides.Coupon', on_delete=models.PROTECT, null=True, blank=True)
    ride = models.OneToOneField('rides.Ride', on_delete=models.PROTECT, null=True, blank=True, related_name='fare_quote')
    pickup_lat = models.DecimalField(max_digits=9, decimal_places=6)
    pickup_lng = models.DecimalField(max_digits=9, decimal_places=6)
    dest_lat = models.DecimalField(max_digits=9, decimal_places=6)
    dest_lng = models.DecimalField(max_digits=9, decimal_places=6)
    distance_km = models.DecimalField(max_digits=9, decimal_places=2)
    duration_minutes = models.PositiveIntegerField()
    route_source = models.CharField(max_length=30)
    base_fare = models.DecimalField(max_digits=12, decimal_places=2)
    distance_charge = models.DecimalField(max_digits=12, decimal_places=2)
    duration_charge = models.DecimalField(max_digits=12, decimal_places=2)
    discount = models.DecimalField(max_digits=12, decimal_places=2)
    gross_fare = models.DecimalField(max_digits=12, decimal_places=2)
    platform_commission = models.DecimalField(max_digits=12, decimal_places=2)
    driver_net = models.DecimalField(max_digits=12, decimal_places=2)
    pricing_version = models.CharField(max_length=40, default="upfront-v1")
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField(db_index=True)

    class Meta:
        db_table = 'payments_fare_quote'
        constraints = [
            models.CheckConstraint(condition=models.Q(gross_fare__gt=0, discount__gte=0,
                platform_commission__gte=0, driver_net__gte=0), name='fare_quote_nonnegative'),
            models.CheckConstraint(condition=models.Q(gross_fare=models.F('platform_commission')+models.F('driver_net')),
                name='fare_quote_split'),
        ]


class PaymentPurpose(models.TextChoices):
    RIDE = 'RIDE_PAYMENT', 'Ride payment'
    WALLET_TOPUP = 'WALLET_TOPUP', 'Wallet top-up'


class IntentStatus(models.TextChoices):
    CREATING = 'CREATING', 'Awaiting provider order'
    PENDING = 'PENDING', 'Awaiting capture'
    CAPTURED = 'CAPTURED', 'Captured'
    REFUNDED = 'REFUNDED', 'Fully refunded'


class PaymentIntent(models.Model):
    """Durable order identity. A provider payment must match every binding field."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    ride = models.ForeignKey('rides.Ride', on_delete=models.PROTECT, null=True, blank=True)
    purpose = models.CharField(max_length=20, choices=PaymentPurpose.choices)
    idempotency_token = models.CharField(max_length=100)
    amount_paise = models.PositiveBigIntegerField()
    currency = models.CharField(max_length=3, default='INR')
    provider_order_id = models.CharField(max_length=120, unique=True, null=True, blank=True)
    provider_payment_id = models.CharField(max_length=150, unique=True, null=True, blank=True)
    status = models.CharField(max_length=20, choices=IntentStatus.choices, default=IntentStatus.CREATING)
    created_at = models.DateTimeField(auto_now_add=True)
    captured_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = 'payments_intent'
        constraints = [
            models.UniqueConstraint(fields=['owner', 'idempotency_token'], name='intent_owner_idempotency'),
            models.UniqueConstraint(fields=['ride'], condition=models.Q(ride__isnull=False),
                name='intent_single_ride'),
            models.CheckConstraint(condition=models.Q(amount_paise__gt=0, currency='INR'), name='intent_valid_amount_currency'),
            models.CheckConstraint(condition=models.Q(purpose='RIDE_PAYMENT', ride__isnull=False)
                | models.Q(purpose='WALLET_TOPUP', ride__isnull=True), name='intent_purpose_ride_binding'),
        ]


class AppendOnlyModel(models.Model):
    """Financial history is posted, never edited via normal ORM instance operations."""
    class Meta:
        abstract = True

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValueError("Financial postings cannot be modified")
        return super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValueError("Financial postings cannot be removed")


class MoneyPosting(AppendOnlyModel):
    """Signed ledger deltas. Driver debt is positive when fees are owed."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    source_key = models.CharField(max_length=255, unique=True)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name='money_postings')
    ride = models.ForeignKey('rides.Ride', on_delete=models.PROTECT, null=True, blank=True)
    intent = models.ForeignKey(PaymentIntent, on_delete=models.PROTECT, null=True, blank=True)
    kind = models.CharField(max_length=24)
    wallet_delta = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    driver_available_delta = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    driver_debt_delta = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    gross_delta = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    net_earned_delta = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    cash_held_delta = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    platform_fee_delta = models.DecimalField(max_digits=12, decimal_places=2, default=0)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = 'payments_money_posting'
        indexes = [models.Index(fields=['owner', 'created_at'], name='money_posting_owner_date')]
        constraints = [
            models.CheckConstraint(condition=models.Q(gross_delta=models.F('net_earned_delta')+models.F('platform_fee_delta')),
                name='money_posting_gross_split'),
            models.CheckConstraint(condition=models.Q(net_earned_delta=models.F('driver_available_delta')-
                models.F('driver_debt_delta')+models.F('cash_held_delta')), name='money_posting_driver_split'),
        ]


class PaymentWebhookEvent(AppendOnlyModel):
    event_id = models.CharField(max_length=150, primary_key=True)
    body_digest = models.CharField(max_length=64)
    event_type = models.CharField(max_length=40)
    intent = models.ForeignKey(PaymentIntent, on_delete=models.PROTECT, null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = 'payments_webhook_event'


class PaymentRefund(AppendOnlyModel):
    provider_refund_id = models.CharField(max_length=150, primary_key=True)
    intent = models.ForeignKey(PaymentIntent, on_delete=models.PROTECT, related_name='refunds')
    amount_paise = models.PositiveBigIntegerField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = 'payments_refund'
        constraints = [models.CheckConstraint(condition=models.Q(amount_paise__gt=0), name='refund_positive')]
