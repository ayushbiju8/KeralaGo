from django.contrib import admin
from django.conf import settings
from django.urls import path, include

urlpatterns = [
    path('api/', include('api.urls')),
]


# The ordinary Django password-only admin bypasses the API's two-factor staff
# sign-in. Keep that development console off public production routers.
if settings.DEBUG:
    urlpatterns.insert(0, path('admin/', admin.site.urls))
