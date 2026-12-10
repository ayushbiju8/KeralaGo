from django.db import migrations, models


def sync_existing_driver_only_accounts(apps, schema_editor):
    UserProfile = apps.get_model('accounts', 'UserProfile')
    Ride = apps.get_model('rides', 'Ride')
    for profile in UserProfile.objects.select_related('user').filter(user__role='DRIVER'):
        has_customer_rides = Ride.objects.filter(customer=profile.user).exists()
        if not has_customer_rides:
            profile.is_customer_enabled = False
            profile.save(update_fields=['is_customer_enabled'])


class Migration(migrations.Migration):

    dependencies = [
        ('accounts', '0006_userprofile_ride_pin'),
        ('rides', '0001_initial'),
    ]

    operations = [
        migrations.AddField(
            model_name='userprofile',
            name='is_customer_enabled',
            field=models.BooleanField(
                default=True,
                help_text='Whether this account has customer/passenger mode enabled',
            ),
        ),
        migrations.RunPython(sync_existing_driver_only_accounts, migrations.RunPython.noop),
    ]
