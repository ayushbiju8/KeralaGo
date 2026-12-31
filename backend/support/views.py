"""Explicit in-app incident recording and authorized operator queue; no emergency dispatch."""
from datetime import timedelta
from decimal import Decimal, InvalidOperation
from django.conf import settings
from django.db import transaction
from django.utils import timezone
from rest_framework.decorators import api_view, permission_classes
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from accounts.models import User, UserRole
from rides.models import Ride, RideStatus
from .models import SOSAlert, SOSStatus, SOSIncidentEvent
from django.db.models import Q


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@transaction.atomic
def submit_sos(request):
    user = request.user
    if user.role not in (UserRole.USER, UserRole.DRIVER) or user.is_staff:
        return Response({"error": "Customer or driver account required."}, status=403)
    simulation = request.data.get("simulation", False)
    if not isinstance(simulation, bool) or (simulation and not settings.DEBUG):
        return Response({"error": "Simulation is only permitted in test mode."}, status=400)
    try:
        lat, lng = (Decimal(str(request.data.get(key))) for key in ("latitude", "longitude"))
        if not lat.is_finite() or not lng.is_finite() or not (-90 <= lat <= 90 and -180 <= lng <= 180):
            raise ValueError
        accuracy = request.data.get("accuracyMeters")
        if accuracy is not None:
            accuracy = Decimal(str(accuracy))
            if not accuracy.is_finite() or not 0 <= accuracy <= 10000:
                raise ValueError
            accuracy = accuracy.quantize(Decimal(".01"))
    except (InvalidOperation, TypeError, ValueError):
        return Response({"error": "Valid current coordinates required."}, status=400)
    message = request.data.get("message", "Emergency SOS")
    if not isinstance(message, str) or len(message) > 500:
        return Response({"error": "Alert message must be at most 500 characters."}, status=400)
    ride = None
    ride_id = request.data.get("rideId")
    if ride_id:
        # Full UUID or existing participant short display code, never another user's trip.
        from uuid import UUID
        # A passenger may require help while matching, before a driver has been assigned.
        qs = Ride.objects.filter(
            (Q(customer=user, status=RideStatus.REQUESTED) | Q(customer=user, status__in=(
                RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS)) |
             Q(driver=user, status__in=(RideStatus.ACCEPTED, RideStatus.DRIVER_ARRIVED, RideStatus.IN_PROGRESS)))
        )
        try:
            ride = qs.filter(pk=UUID(str(ride_id))).first()
        except (TypeError, ValueError):
            prefix = str(ride_id).removeprefix("KL-TRIP-").lower()
            if len(prefix) >= 6:
                matches = [r for r in qs if str(r.pk).replace("-", "").startswith(prefix)]
                ride = matches[0] if len(matches) == 1 else None
        if not ride:
            return Response({"error": "Active trip not found."}, status=404)
    # Serialize submissions per account; retries in the same 60-second window return the same reference.
    User.objects.select_for_update().get(pk=user.pk)
    now = timezone.now()
    recent = SOSAlert.objects.filter(user=user, simulation=simulation, ride=ride,
                                      created_at__gt=now - timedelta(seconds=60), status=SOSStatus.TRIGGERED).first()
    if recent:
        return Response(_receipt(recent), status=200, headers={"Cache-Control": "no-store"})
    if SOSAlert.objects.filter(user=user, created_at__gt=now - timedelta(minutes=5)).count() >= 5:
        return Response({"error": "Too many alert records. For immediate assistance call 112."}, status=429)
    alert = SOSAlert.objects.create(
        user=user, ride=ride, simulation=simulation, latitude=lat.quantize(Decimal(".000001")),
        longitude=lng.quantize(Decimal(".000001")), location_accuracy_m=accuracy, message=message,
    )
    SOSIncidentEvent.objects.create(alert=alert, actor=user, action="RECORDED")
    return Response(_receipt(alert), status=201, headers={"Cache-Control": "no-store"})


def _receipt(alert):
    return {"success": True, "alertId": str(alert.pk), "status": alert.status,
            "simulation": alert.simulation, "emergencyContactsNotified": 0, "dispatchConfirmed": False,
            "message": "Simulation recorded; no help requested." if alert.simulation else
            "Alert recorded, not dispatched. Call 112 for emergency assistance."}


def _operator(request, permission):
    u = request.user
    return u.is_active and u.is_staff and u.role == UserRole.ADMIN and u.has_perm("support." + permission)


@api_view(["GET"])
@permission_classes([IsAuthenticated])
def admin_sos_queue(request):
    if not _operator(request, "view_sosalert"):
        return Response({"error": "Safety operator access required."}, status=403)
    simulation = request.query_params.get("simulation", "false") == "true"
    alerts = list(SOSAlert.objects.filter(simulation=simulation).exclude(status=SOSStatus.RESOLVED)[:100])
    SOSIncidentEvent.objects.bulk_create([SOSIncidentEvent(alert=a, actor=request.user, action="VIEWED") for a in alerts])
    return Response({"alerts": [{"id": str(a.pk), "rideId": str(a.ride_id) if a.ride_id else None,
                                 "status": a.status, "latitude": str(a.latitude), "longitude": str(a.longitude),
                                 "accuracyMeters": a.location_accuracy_m, "message": a.message,
                                 "createdAt": a.created_at.isoformat(), "simulation": a.simulation} for a in alerts]},
                    headers={"Cache-Control": "no-store"})


@api_view(["POST"])
@permission_classes([IsAuthenticated])
@transaction.atomic
def admin_sos_transition(request, alert_id):
    if not _operator(request, "change_sosalert"):
        return Response({"error": "Safety operator access required."}, status=403)
    a = SOSAlert.objects.select_for_update().filter(pk=alert_id).first()
    if not a:
        return Response({"error": "Alert not found."}, status=404)
    target = request.data.get("status")
    reason = request.data.get("reason")
    if (a.status, target) not in ((SOSStatus.TRIGGERED, SOSStatus.ACKNOWLEDGED),
                                  (SOSStatus.ACKNOWLEDGED, SOSStatus.RESOLVED)):
        return Response({"error": "Invalid alert transition."}, status=409)
    if not isinstance(reason, str) or not 5 <= len(reason.strip()) <= 500:
        return Response({"error": "Record the operator's action and reason."}, status=400)
    a.status = target
    if target == SOSStatus.ACKNOWLEDGED:
        a.acknowledged_at = timezone.now()
    else:
        a.resolved_at = timezone.now()
    a.save()
    SOSIncidentEvent.objects.create(alert=a, actor=request.user, action=target, reason=reason.strip())
    return Response(_receipt(a), headers={"Cache-Control": "no-store"})
