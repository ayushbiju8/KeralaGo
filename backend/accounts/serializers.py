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
    otp = serializers.CharField(max_length=10)
    role = serializers.ChoiceField(choices=UserRole.choices, required=False)
    full_name = serializers.CharField(max_length=150, required=False, allow_blank=True)


class GoogleAuthSerializer(serializers.Serializer):
    id_token = serializers.CharField(required=False, allow_blank=True)
    access_token = serializers.CharField(required=False, allow_blank=True)
    role = serializers.ChoiceField(choices=UserRole.choices, default=UserRole.USER)

    def validate(self, attrs):
        id_tok = (attrs.get('id_token') or '').strip()
        acc_tok = (attrs.get('access_token') or '').strip()
        if not id_tok and not acc_tok:
            raise serializers.ValidationError("Either 'id_token' or 'access_token' is required.")
        return attrs


class UpdateProfileSerializer(serializers.Serializer):
    mobile_number = serializers.CharField(max_length=20, required=False, allow_blank=True)
    email = serializers.EmailField(required=False, allow_blank=True)
    full_name = serializers.CharField(max_length=150, required=False, allow_blank=True)
    default_payment_method = serializers.CharField(max_length=30, required=False, allow_blank=True)
    gender = serializers.CharField(max_length=10, required=False, allow_blank=True)

