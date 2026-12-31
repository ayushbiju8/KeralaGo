"""Retire unsupported legacy activation; maintain existing document versions and decisions."""
from django.db import migrations


def quarantine(apps, schema_editor):
    Profile = apps.get_model("drivers", "DriverProfile")
    Document = apps.get_model("drivers", "DriverDocument")
    Vehicle = apps.get_model("vehicles", "Vehicle")
    Profile.objects.filter(approval_status="APPROVED").update(
        approval_status="PENDING", needs_manual_review=True,
        review_flag_reason="Legacy approval requires issuer re-verification.",
        is_online=False, online_since=None, scheduled_approval_at=None,
    )
    Profile.objects.update(is_aadhaar_verified=False, is_dl_verified=False, is_online=False, online_since=None)
    Document.objects.filter(is_current=True).exclude(verification_provider="ISSUER_MANUAL_V1").update(is_current=False)
    Vehicle.objects.update(is_rc_verified=False)


class Migration(migrations.Migration):
    dependencies = [
        ("drivers", "0004_drivercomplianceevent_driverdocumentevidence_and_more"),
        ("vehicles", "0002_vehicle_fuel_type_vehicle_insurance_expiry_date_and_more"),
    ]
    operations = [migrations.RunPython(quarantine, migrations.RunPython.noop)]
