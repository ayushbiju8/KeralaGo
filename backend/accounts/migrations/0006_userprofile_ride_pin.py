import random
from django.db import migrations, models


def populate_existing_ride_pins(apps, schema_editor):
    UserProfile = apps.get_model('accounts', 'UserProfile')
    for profile in UserProfile.objects.filter(ride_pin=''):
        profile.ride_pin = f"{random.randint(1000, 9999)}"
        profile.save(update_fields=['ride_pin'])


class Migration(migrations.Migration):

    dependencies = [
        ('accounts', '0005_userprofile_push_token'),
    ]

    operations = [
        migrations.AddField(
            model_name='userprofile',
            name='ride_pin',
            field=models.CharField(
                blank=True,
                default='',
                help_text='Permanent unique 4-digit ride start OTP/PIN for this customer',
                max_length=4,
            ),
        ),
        migrations.RunPython(populate_existing_ride_pins, migrations.RunPython.noop),
    ]
