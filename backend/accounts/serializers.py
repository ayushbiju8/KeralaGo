import uuid
from rest_framework import serializers
from .models import User, UserProfile, OTPChallenge, UserRole, OTPPurpose


class UserSerializer(serializers.ModelSerializer):
    profile_photo = serializers.SerializerMethodField()
    default_payment_method = serializers.SerializerMethodField()
    gender = serializers.SerializerMethodField()

    class Meta:
        model = User
        fields = [
            'id',
            'mobile_number',
            'email',
            'full_name',
            'role',
            'is_active',
            'is_staff',
            'profile_photo',
            'default_payment_method',
            'gender',
            'created_at',
        ]

    def get_profile_photo(self, obj):
        if hasattr(obj, 'profile') and obj.profile.profile_photo:
            return obj.profile.profile_photo
        return "https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=150&q=80"

    def get_default_payment_method(self, obj):
        if hasattr(obj, 'profile') and obj.profile.default_payment_method:
            return obj.profile.default_payment_method
        return "UPI"

    def get_gender(self, obj):
        if hasattr(obj, 'profile') and obj.profile.gender:
            return obj.profile.gender
        return None


class SendOTPSerializer(serializers.Serializer):
    mode = serializers.ChoiceField(choices=['LOGIN', 'REGISTER'], default='LOGIN')
    email = serializers.EmailField(required=True)
    role = serializers.ChoiceField(choices=UserRole.choices, default=UserRole.USER)
    full_name = serializers.CharField(max_length=150, required=False, allow_blank=True)


class VerifyOTPSerializer(serializers.Serializer):
    mode = serializers.ChoiceField(choices=['LOGIN', 'REGISTER'], default='LOGIN')
    email = serializers.EmailField(required=True)
    challenge_id = serializers.UUIDField()
    otp = serializers.RegexField(r'^[0-9]{6}$', max_length=6)
    password = serializers.CharField(required=False, allow_blank=True, trim_whitespace=False, max_length=256)
    role = serializers.ChoiceField(choices=UserRole.choices, required=False)
    full_name = serializers.CharField(max_length=150, required=False, allow_blank=True)


class GoogleAuthSerializer(serializers.Serializer):
    id_token = serializers.CharField(required=True, allow_blank=False, max_length=8192)
    nonce = serializers.RegexField(r'^[A-Za-z0-9_-]{43}$', max_length=43)
    role = serializers.ChoiceField(choices=UserRole.choices, default=UserRole.USER)

    def validate(self, attrs):
        id_tok = (attrs.get('id_token') or '').strip()
        if not id_tok:
            raise serializers.ValidationError("A Google ID token is required.")
        return attrs


class UpdateProfileSerializer(serializers.Serializer):
    mobile_number = serializers.CharField(max_length=20, required=False, allow_blank=True)
    email = serializers.EmailField(required=False, allow_blank=True)
    full_name = serializers.CharField(max_length=150, required=False, allow_blank=True)
    default_payment_method = serializers.CharField(max_length=30, required=False, allow_blank=True)
    gender = serializers.CharField(max_length=10, required=False, allow_blank=True)

