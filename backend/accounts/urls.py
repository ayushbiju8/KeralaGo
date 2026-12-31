from django.urls import path
from .views import send_otp, verify_otp, google_auth, user_profile, register_user, login_user, delete_account, refresh_session, logout_session, google_challenge

urlpatterns = [
    path('register/', register_user, name='register'),
    path('login/', login_user, name='login'),
    path('send-otp/', send_otp, name='send_otp'),
    path('verify-otp/', verify_otp, name='verify_otp'),
    path('google/challenge/', google_challenge, name='google_challenge'),
    path('google/', google_auth, name='google_auth'),
    path('profile/', user_profile, name='user_profile'),
    path('refresh/', refresh_session, name='refresh_session'),
    path('logout/', logout_session, name='logout_session'),
    path('account/', delete_account, name='delete_account'),
]

