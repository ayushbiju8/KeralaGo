import os
import random
import sys
from pathlib import Path
from unittest.mock import patch

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')


def main():
    import django
    django.setup()

    from rest_framework.test import APIClient
    from accounts.models import User, UserRole
    from accounts.authentication import generate_jwt_token
    from drivers.models import DriverProfile, ApprovalStatus

    customer_client = APIClient()
    driver_client = APIClient()

    print("--- Testing KeralaGO API Endpoints (Smoke Validation) ---")
    results = []

    customer_user = User.objects.filter(mobile_number='+919847012345').first()
    if not customer_user:
        customer_user = User.objects.create(
            mobile_number='+919847012345',
            full_name='Arun Kumar',
            email='arun.kerala@example.com',
            role=UserRole.USER,
            is_active=True,
        )
    elif not customer_user.email:
        customer_user.email = 'arun.kerala@example.com'
        customer_user.save(update_fields=['email'])

    driver_user = User.objects.filter(mobile_number='+919447198765').first()
    if not driver_user:
        driver_user = User.objects.create(
            mobile_number='+919447198765',
            full_name='Suresh Pillai',
            role=UserRole.DRIVER,
            is_active=True,
        )
    if not hasattr(driver_user, 'driver_profile'):
        DriverProfile.objects.get_or_create(
            user=driver_user,
            defaults={
                'license_number': 'KL-07-2020-001234',
                'approval_status': ApprovalStatus.APPROVED,
                'is_online': True,
            },
        )

    customer_token = generate_jwt_token(customer_user)
    driver_token = generate_jwt_token(driver_user)
    customer_client.credentials(HTTP_AUTHORIZATION=f'Bearer {customer_token}')
    driver_client.credentials(HTTP_AUTHORIZATION=f'Bearer {driver_token}')

    def test_endpoint(name, method, url, data=None, active_client=None):
        c = active_client or customer_client
        try:
            if method == 'GET':
                res = c.get(url)
            elif method == 'POST':
                res = c.post(url, data=data, format='json')
            elif method == 'PATCH':
                res = c.patch(url, data=data, format='json')
            elif method == 'DELETE':
                res = c.delete(url)
            else:
                raise ValueError(f"Unsupported method: {method}")

            status_code = res.status_code
            is_ok = 200 <= status_code < 300
            content = res.content.decode('utf-8')[:150]
            results.append({
                'name': name,
                'method': method,
                'url': url,
                'status': status_code,
                'working': is_ok,
                'content': content,
            })
            print(f"[{'PASS' if is_ok else 'FAIL'}] {method} {url} -> {status_code}")
            if not is_ok:
                print(f"   Response: {content}")
            return res
        except Exception as e:
            results.append({
                'name': name,
                'method': method,
                'url': url,
                'status': 'EXCEPTION',
                'working': False,
                'content': str(e),
            })
            print(f"[FAIL] {method} {url} -> EXCEPTION: {e}")
            return None

    # 1. Health check
    test_endpoint('Health Check', 'GET', '/api/health/')

    # 2. Direct Register Endpoint
    reg_mobile = f'+9199{random.randint(10000000, 99999999)}'
    test_endpoint('Direct Register', 'POST', '/api/auth/register/', {
        'full_name': 'Test New Rider',
        'mobile_number': reg_mobile,
        'role': 'USER',
    })

    # 3. Direct Login Endpoint
    test_endpoint('Direct Login', 'POST', '/api/auth/login/', {
        'mobile_number': '+919847012345',
        'role': 'USER',
    })

    # 4. Auth Send OTP & Verify OTP (Mock Mobile)
    test_endpoint('Send OTP - Login Mobile', 'POST', '/api/auth/send-otp/', {
        'mode': 'LOGIN',
        'mobile_number': '+919999999999',
        'role': 'USER',
    })
    test_endpoint('Verify OTP - Login Mobile', 'POST', '/api/auth/verify-otp/', {
        'mode': 'LOGIN',
        'mobile_number': '+919999999999',
        'otp': '9999',
        'role': 'USER',
    })

    # 5. Auth Send OTP (Email Login)
    with patch('accounts.views.send_email_otp', return_value={'success': True, 'message': 'Mocked SMTP'}):
        test_endpoint('Send OTP - Email Login', 'POST', '/api/auth/send-otp/', {
            'mode': 'LOGIN',
            'email': customer_user.email,
            'role': 'USER',
        })

    # 6. Auth Profile & Quick Login
    test_endpoint('Get User Profile', 'GET', '/api/auth/profile/')
    test_endpoint('Update Profile', 'PATCH', '/api/auth/profile/', {'full_name': 'Arun Kumar', 'default_payment_method': 'UPI'})
    test_endpoint('Quick Login', 'POST', '/api/auth/login/', {'phone': '9847012345', 'role': 'USER'})

    # 7. Customer Dashboard & Saved Locations
    test_endpoint('Customer Dashboard', 'GET', '/api/customer/dashboard/')
    test_endpoint('Customer Trips', 'GET', '/api/customer/trips/?status=all')
    test_endpoint('Update Customer Profile Suite', 'PATCH', '/api/customer/profile/update/', {'name': 'Arun Kumar', 'email': customer_user.email, 'quietRide': True})
    test_endpoint('Wallet Top-up', 'POST', '/api/customer/wallet/topup/', {'amount': 250})
    test_endpoint('List Saved Locations', 'GET', '/api/customer/locations/')
    test_endpoint('Create Saved Location', 'POST', '/api/customer/locations/', {
        'label': 'Gym',
        'title': 'Gold Gym Kothamangalam',
        'address': 'College Junction',
        'icon': 'fitness-outline',
        'latitude': 10.05,
        'longitude': 76.62,
    })

    # 8. Fare & Coupons
    test_endpoint('Estimate Fare', 'POST', '/api/rides/estimate-fare/', {'pickup_lat': 10.054, 'pickup_lng': 76.618, 'dest_lat': 10.027, 'dest_lng': 76.308})
    test_endpoint('List Coupons', 'GET', '/api/coupons/')
    test_endpoint('Apply Coupon', 'POST', '/api/rides/apply-coupon/', {'code': 'KERALAGO50', 'fare': 120})

    # 9. Request & Cancel a separate ride first
    cancel_req = test_endpoint('Request Ride (to Cancel)', 'POST', '/api/rides/request/', {
        'category': 'auto',
        'pickup': {'title': 'MACE Hostels', 'address': 'MACE, Kothamangalam', 'lat': 10.054, 'lng': 76.618},
        'destination': {'title': 'Lulu Mall', 'address': 'Lulu Mall, Edappally', 'lat': 10.027, 'lng': 76.308},
        'fare': 120,
    })
    cancel_ride_id = cancel_req.json().get('dbId') if cancel_req and cancel_req.status_code == 201 else 'latest'
    test_endpoint('Ride Detail', 'GET', f'/api/rides/{cancel_ride_id}/')
    test_endpoint('Cancel Ride', 'POST', f'/api/rides/{cancel_ride_id}/cancel/', {'reason': 'Changed plans', 'cancelled_by': 'USER'})

    # 10. Full Ride Lifecycle: Request -> Accept -> DRIVER_ARRIVED -> IN_PROGRESS (real otpPin) -> COMPLETED
    live_req = test_endpoint('Request Ride (Live Lifecycle)', 'POST', '/api/rides/request/', {
        'category': 'auto',
        'pickup': {'title': 'MACE Hostels', 'address': 'MACE, Kothamangalam', 'lat': 10.054, 'lng': 76.618},
        'destination': {'title': 'Lulu Mall', 'address': 'Lulu Mall, Edappally', 'lat': 10.027, 'lng': 76.308},
        'fare': 140,
    })
    live_data = live_req.json() if live_req and live_req.status_code == 201 else {}
    live_ride_id = live_data.get('dbId', 'latest')
    otp_pin = live_data.get('otpPin', '')

    test_endpoint('Driver Accept Ride', 'POST', f'/api/rides/{live_ride_id}/accept/', {}, active_client=driver_client)
    test_endpoint('Get Active Ride', 'GET', '/api/rides/active/')
    test_endpoint('Update Ride Status -> DRIVER_ARRIVED', 'POST', f'/api/rides/{live_ride_id}/update-status/', {'status': 'DRIVER_ARRIVED'}, active_client=driver_client)
    test_endpoint('Update Ride Status -> IN_PROGRESS', 'POST', f'/api/rides/{live_ride_id}/update-status/', {'status': 'IN_PROGRESS', 'pin': otp_pin}, active_client=driver_client)
    test_endpoint('Update Ride Status -> COMPLETED', 'POST', f'/api/rides/{live_ride_id}/update-status/', {'status': 'COMPLETED', 'distance_km': 6.8, 'duration_minutes': 20}, active_client=driver_client)

    # 11. Reviews, Support, Driver endpoints
    test_endpoint('Submit Review', 'POST', '/api/reviews/submit/', {'rating': 5, 'comment': 'Smooth ride and polite driver'})
    test_endpoint('Submit SOS', 'POST', '/api/support/sos/', {'latitude': 10.054, 'longitude': 76.618, 'message': 'Test SOS Alert'})
    test_endpoint('Submit Support Ticket', 'POST', '/api/support/ticket/', {'subject': 'AC Not Working', 'category': 'VEHICLE_CONDITION', 'description': 'The AC was broken'})

    test_endpoint('Driver Dashboard', 'GET', '/api/driver/dashboard/', active_client=driver_client)
    test_endpoint('Toggle Driver Duty', 'POST', '/api/driver/duty/toggle/', {}, active_client=driver_client)
    test_endpoint('Driver Trips History', 'GET', '/api/driver/trips/', active_client=driver_client)
    test_endpoint('Driver Earnings Analytics', 'GET', '/api/driver/earnings/', active_client=driver_client)
    test_endpoint('Driver Vehicle Details', 'GET', '/api/driver/vehicle/', active_client=driver_client)
    test_endpoint('Driver Location Update', 'POST', '/api/driver/location/update/', {'latitude': 10.0542, 'longitude': 76.6185, 'accuracy': 4.2}, active_client=driver_client)

    # 12. DB Dashboard (HTML)
    test_endpoint('DB Dashboard HTML', 'GET', '/db-dashboard/')

    print("\n--- Summary of tests ---")
    working_count = sum(1 for r in results if r['working'])
    broken_count = len(results) - working_count
    print(f"Total: {len(results)}, Working: {working_count}, Broken: {broken_count}")
    if broken_count > 0:
        sys.exit(1)


if __name__ == '__main__':
    main()
