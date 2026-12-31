import secrets
from django.contrib.auth.hashers import make_password
from django.db import migrations


def replace_legacy_pins(apps,schema_editor):
    Ride=apps.get_model('rides','Ride')
    for ride in Ride.objects.filter(status__in=['ACCEPTED','DRIVER_ARRIVED'],start_pin='').iterator():
        pin=f'{secrets.randbelow(10000):04d}'
        ride.start_pin=pin
        ride.trip_pin_hash=make_password(pin)
        ride.save(update_fields=['start_pin','trip_pin_hash'])


class Migration(migrations.Migration):
    dependencies=[('rides','0005_driver_gps_clock')]
    operations=[migrations.RunPython(replace_legacy_pins,migrations.RunPython.noop)]
