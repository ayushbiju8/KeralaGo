from rest_framework.permissions import BasePermission


class IsCustomer(BasePermission):
    def has_permission(self, request, view):
        return bool(request.user.is_authenticated and request.user.is_customer)


class IsApprovedDriver(BasePermission):
    def has_permission(self, request, view):
        from drivers.services.compliance import driver_is_eligible
        user = request.user
        profile = getattr(user, 'driver_profile', None)
        return bool(user.is_authenticated and user.role == 'DRIVER' and profile
                    and driver_is_eligible(profile))


class IsStaffAdmin(BasePermission):
    def has_permission(self, request, view):
        return bool(request.user.is_authenticated and request.user.is_admin_user)


class IsRideParticipant(BasePermission):
    def has_object_permission(self, request, view, obj):
        return bool(request.user.is_authenticated
                    and request.user.pk in (obj.customer_id, obj.driver_id))
