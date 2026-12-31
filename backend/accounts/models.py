import uuid
from django.db import models
from django.contrib.auth.models import AbstractBaseUser, PermissionsMixin, BaseUserManager
from django.contrib.auth.hashers import make_password, check_password
from django.utils import timezone


class UserRole(models.TextChoices):
    USER = "USER", "User"
    DRIVER = "DRIVER", "Driver"
    ADMIN = "ADMIN", "Admin"


class CustomUserManager(BaseUserManager):
    """
    Manager for custom User model with mobile_number as unique identifier.
    """

    def create_user(self, mobile_number, password=None, **extra_fields):
        if not mobile_number:
            raise ValueError("The mobile number must be provided.")
        extra_fields.setdefault("role", UserRole.USER)
        extra_fields.setdefault("is_active", True)
        user = self.model(mobile_number=mobile_number.strip(), **extra_fields)
        if password:
            user.set_password(password)
        else:
            user.set_unusable_password()
        user.save(using=self._db)
        return user

    def create_superuser(self, mobile_number, password=None, **extra_fields):
        extra_fields.setdefault("role", UserRole.ADMIN)
        extra_fields.setdefault("is_staff", True)
        extra_fields.setdefault("is_superuser", True)
        extra_fields.setdefault("is_active", True)

        if extra_fields.get("is_staff") is not True:
            raise ValueError("Superuser must have is_staff=True.")
        if extra_fields.get("is_superuser") is not True:
            raise ValueError("Superuser must have is_superuser=True.")

        return self.create_user(mobile_number, password, **extra_fields)


class User(AbstractBaseUser, PermissionsMixin):
    """
    Core User entity for KeralaGO taxi booking platform.
    Mobile number + OTP based authentication.
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    mobile_number = models.CharField(
        max_length=20,
        unique=True,
        null=True,
        blank=True,
        db_index=True,
        help_text="Primary phone number (E.164 or national format) used for OTP login"
    )
    full_name = models.CharField(
        max_length=150,
        blank=True,
        default=""
    )
    email = models.EmailField(
        blank=True,
        null=True,
        unique=True,
        db_index=True,
        help_text="Primary user email address for email-based authentication"
    )
    google_subject = models.CharField(max_length=255, null=True, blank=True, unique=True)
    role = models.CharField(
        max_length=10,
        choices=UserRole.choices,
        default=UserRole.USER,
        db_index=True,
        help_text="Role in platform: USER (Customer), DRIVER, or ADMIN"
    )
    is_active = models.BooleanField(
        default=True,
        help_text="Designates whether this user account is active."
    )
    is_staff = models.BooleanField(
        default=False,
        help_text="Designates whether this user can log into the Django admin site."
    )
    created_at = models.DateTimeField(
        auto_now_add=True,
        db_index=True
    )
    updated_at = models.DateTimeField(
        auto_now=True
    )

    objects = CustomUserManager()

    USERNAME_FIELD = "mobile_number"
    REQUIRED_FIELDS = []

    class Meta:
        db_table = "accounts_user"
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["role"], name="accounts_user_role_idx"),
            models.Index(fields=["created_at"], name="accounts_user_created_idx"),
        ]

    def __str__(self):
        return f"{self.mobile_number} ({self.get_role_display()})"

    def save(self, *args, **kwargs):
        # Suspension/staff revocation must invalidate session families even
        # if an administrator later restores the account.
        prior = None
        update_fields = kwargs.get('update_fields')
        if not self._state.adding and (update_fields is None or {'is_active', 'is_staff'} & set(update_fields)):
            prior = type(self).objects.filter(pk=self.pk).values('is_active', 'is_staff').first()
        super().save(*args, **kwargs)
        if prior and ((prior['is_active'] and not self.is_active) or (prior['is_staff'] and not self.is_staff)):
            AuthSession.objects.filter(user=self, revoked_at__isnull=True).update(revoked_at=timezone.now())

    @property
    def is_driver(self):
        return self.role != UserRole.ADMIN and (self.role == UserRole.DRIVER or hasattr(self, 'driver_profile'))

    @property
    def is_customer(self):
        return self.role != UserRole.ADMIN and (self.role == UserRole.USER or (
            hasattr(self, 'profile') and bool(self.profile.is_customer_enabled)
        ))

    @property
    def is_admin_user(self):
        return self.is_active and self.role == UserRole.ADMIN and self.is_staff


class OTPPurpose(models.TextChoices):
    LOGIN = "LOGIN", "Login"
    REGISTRATION = "REGISTRATION", "Registration"
    PHONE_CHANGE = "PHONE_CHANGE", "Phone Change"


class OTPChallenge(models.Model):
    """
    OTP Challenge record for mobile authentication.
    Plaintext OTP is never stored; hashed using Django password hashers.
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    mobile_number = models.CharField(
        max_length=20,
        blank=True,
        default="",
        db_index=True
    )
    email = models.EmailField(
        blank=True,
        null=True,
        db_index=True,
        help_text="Email address for email-based OTP challenges"
    )
    request_id = models.CharField(
        max_length=128,
        blank=True,
        default="",
        db_index=True,
        help_text="MSG91 Widget reqId or gateway request identifier"
    )
    purpose = models.CharField(
        max_length=20,
        choices=OTPPurpose.choices,
        default=OTPPurpose.LOGIN
    )
    requested_role = models.CharField(max_length=10, choices=UserRole.choices, default=UserRole.USER)
    requested_name = models.CharField(max_length=150, blank=True)
    code_hash = models.CharField(
        max_length=255,
        blank=True,
        default="",
        help_text="Hashed OTP code"
    )
    expires_at = models.DateTimeField()
    consumed_at = models.DateTimeField(
        null=True,
        blank=True,
        help_text="Timestamp when OTP was successfully consumed"
    )
    attempt_count = models.PositiveSmallIntegerField(
        default=0
    )
    max_attempts = models.PositiveSmallIntegerField(
        default=3
    )
    created_at = models.DateTimeField(
        auto_now_add=True
    )
    updated_at = models.DateTimeField(
        auto_now=True
    )

    class Meta:
        db_table = "accounts_otp_challenge"
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["mobile_number", "purpose"], name="otp_mobile_purpose_idx"),
            models.Index(fields=["expires_at"], name="otp_expires_idx"),
        ]

    def __str__(self):
        return f"OTP({self.mobile_number}, {self.purpose}, consumed={bool(self.consumed_at)})"

    def set_code(self, raw_code: str):
        self.code_hash = make_password(str(raw_code).strip())

    def verify_code(self, raw_code: str) -> bool:
        if self.consumed_at is not None:
            return False
        if timezone.now() > self.expires_at:
            return False
        if self.attempt_count >= self.max_attempts:
            return False

        self.attempt_count += 1
        is_valid = check_password(str(raw_code).strip(), self.code_hash)
        if is_valid:
            self.consumed_at = timezone.now()
        self.save(update_fields=["attempt_count", "consumed_at", "updated_at"])
        return is_valid


class Gender(models.TextChoices):
    MALE = "MALE", "Male"
    FEMALE = "FEMALE", "Female"
    OTHER = "OTHER", "Other"


class UserProfile(models.Model):
    """
    Passenger/User specific metadata profile.
    Separated from the core auth User model.
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    user = models.OneToOneField(
        User,
        on_delete=models.CASCADE,
        related_name="profile"
    )
    profile_photo = models.URLField(
        max_length=500,
        blank=True,
        null=True
    )
    gender = models.CharField(
        max_length=10,
        choices=Gender.choices,
        blank=True,
        null=True,
        help_text="User gender. Mandatory for Pink Cab women-only verification."
    )
    default_payment_method = models.CharField(
        max_length=20,
        blank=True,
        null=True
    )
    quiet_ride = models.BooleanField(
        default=False,
        help_text="Preference for silent/quiet trip"
    )
    ac_preferred = models.BooleanField(
        default=True,
        help_text="Preference for air conditioned ride"
    )
    cashless_only = models.BooleanField(
        default=False,
        help_text="Preference for online/cashless payment only"
    )
    green_km = models.DecimalField(
        max_digits=8,
        decimal_places=2,
        default=0.00,
        help_text="Green eco-miles logged on electric/low-emission rides"
    )
    push_token = models.CharField(
        max_length=255,
        blank=True,
        null=True,
        help_text="Expo or FCM push notification token for device background alerts"
    )
    ride_pin = models.CharField(
        max_length=4,
        blank=True,
        default="",
        help_text="Permanent unique 4-digit ride start OTP/PIN for this customer"
    )
    is_customer_enabled = models.BooleanField(
        default=True,
        help_text="Whether this account has customer/passenger mode enabled"
    )
    created_at = models.DateTimeField(
        auto_now_add=True
    )
    updated_at = models.DateTimeField(
        auto_now=True
    )

    class Meta:
        db_table = "accounts_user_profile"

    def ensure_ride_pin(self) -> str:
        """Return existing 4-digit ride PIN or generate and persist one."""
        if self.ride_pin and len(self.ride_pin) == 4 and self.ride_pin.isdigit():
            return self.ride_pin
        import random
        self.ride_pin = f"{random.randint(1000, 9999)}"
        self.save(update_fields=["ride_pin", "updated_at"])
        return self.ride_pin

    def save(self, *args, **kwargs):
        if not self.ride_pin or len(self.ride_pin) != 4 or not self.ride_pin.isdigit():
            import random
            self.ride_pin = f"{random.randint(1000, 9999)}"
        super().save(*args, **kwargs)

    def __str__(self):
        return f"Profile for {self.user.mobile_number}"


class UserSavedLocation(models.Model):
    """
    Passenger saved addresses and frequent destinations (e.g., Home, Work, Campus).
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    user = models.ForeignKey(
        User,
        on_delete=models.CASCADE,
        related_name="saved_locations"
    )
    label = models.CharField(
        max_length=50,
        help_text="Category label: Home, Work, Campus, Other"
    )
    title = models.CharField(
        max_length=150,
        help_text="Short name: e.g. Jawahar Nagar, Kadavanthra"
    )
    address = models.CharField(
        max_length=500,
        help_text="Full address or landmark details"
    )
    latitude = models.DecimalField(
        max_digits=9,
        decimal_places=6,
        null=True,
        blank=True
    )
    longitude = models.DecimalField(
        max_digits=9,
        decimal_places=6,
        null=True,
        blank=True
    )
    icon_name = models.CharField(
        max_length=50,
        default="bookmark-outline"
    )
    created_at = models.DateTimeField(
        auto_now_add=True
    )
    updated_at = models.DateTimeField(
        auto_now=True
    )

    class Meta:
        db_table = "accounts_user_saved_location"
        ordering = ["-created_at"]

    def __str__(self):
        return f"{self.label}: {self.title} ({self.user.mobile_number})"


class EmergencyContact(models.Model):
    """
    Emergency contact for passenger safety.
    """
    id = models.UUIDField(
        primary_key=True,
        default=uuid.uuid4,
        editable=False
    )
    user = models.ForeignKey(
        User,
        on_delete=models.CASCADE,
        related_name="emergency_contacts"
    )
    name = models.CharField(
        max_length=150
    )
    mobile_number = models.CharField(
        max_length=15
    )
    relationship = models.CharField(
        max_length=50,
        blank=True,
        default=""
    )
    is_primary = models.BooleanField(
        default=False
    )
    created_at = models.DateTimeField(
        auto_now_add=True
    )
    updated_at = models.DateTimeField(
        auto_now=True
    )

    class Meta:
        db_table = "accounts_emergency_contact"
        ordering = ["-is_primary", "-created_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["user"],
                condition=models.Q(is_primary=True),
                name="unique_primary_emergency_contact_per_user"
            )
        ]

    def __str__(self):
        return f"{self.name} ({self.mobile_number}) - User {self.user.mobile_number}"


class AuthSession(models.Model):
    """Server-side credential family; refresh secrets are never stored raw."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey(User, on_delete=models.CASCADE, related_name='auth_sessions')
    role = models.CharField(max_length=10, choices=UserRole.choices)
    refresh_hash = models.CharField(max_length=64)
    previous_refresh_hash = models.CharField(max_length=64, blank=True, default='')
    version = models.PositiveIntegerField(default=1)
    expires_at = models.DateTimeField(db_index=True)
    revoked_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)


class AuthThrottleBucket(models.Model):
    """Serializable DB-backed fixed-window request counters, keyed by digest."""
    key = models.CharField(max_length=64, primary_key=True)
    window_started_at = models.DateTimeField()
    count = models.PositiveIntegerField(default=0)


class RideShareGrant(models.Model):
    """Revocable, hashed capability tied to a specific active assignment."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    ride = models.ForeignKey('rides.Ride', on_delete=models.CASCADE, related_name='share_grants')
    passenger = models.ForeignKey(User, on_delete=models.CASCADE, related_name='ride_share_grants')
    driver = models.ForeignKey(User, on_delete=models.CASCADE, related_name='+')
    accepted_at = models.DateTimeField()
    token_hash = models.CharField(max_length=64, unique=True)
    expires_at = models.DateTimeField(db_index=True)
    revoked_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)


class GoogleLoginChallenge(models.Model):
    """One-time OAuth nonce; only its digest is stored."""
    nonce_hash = models.CharField(max_length=64, primary_key=True)
    expires_at = models.DateTimeField(db_index=True)
    consumed_at = models.DateTimeField(null=True, blank=True)
