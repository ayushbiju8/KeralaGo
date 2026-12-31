"""Prevent real provider traffic from escaping automated Django tests."""
from ipaddress import ip_address
import socket
from unittest.mock import patch

from django.test.runner import DiscoverRunner


def _loopback(host):
    # DNS names other than localhost must not resolve or connect in tests.
    if host == 'localhost':
        return True
    try:
        return ip_address(host).is_loopback
    except (TypeError, ValueError):
        return False


class LoopbackOnlyTestRunner(DiscoverRunner):
    """Block standard Python TCP/DNS access outside loopback during CI.

    libpq uses native sockets; the database endpoint is separately fixed in
    ci_settings. This guard is defense in depth, not an OS network sandbox.
    A caught exception still fails the test run, so silent fallback can't
    conceal accidental outbound provider access.
    """
    def run_tests(self, test_labels, **kwargs):
        violations = []
        original_connect = socket.socket.connect
        original_connect_ex = socket.socket.connect_ex
        original_getaddrinfo = socket.getaddrinfo

        def assert_endpoint(host):
            if not _loopback(host):
                violations.append(None)  # Don't log real provider URLs/credentials.
                raise AssertionError('CI blocked a non-loopback network attempt; mock the provider.')

        def guarded_connect(sock, address):
            if sock.family in (socket.AF_INET, socket.AF_INET6):
                assert_endpoint(address[0])
            return original_connect(sock, address)

        def guarded_connect_ex(sock, address):
            if sock.family in (socket.AF_INET, socket.AF_INET6):
                assert_endpoint(address[0])
            return original_connect_ex(sock, address)

        def guarded_getaddrinfo(host, *args, **kw):
            if host is not None:
                assert_endpoint(host)
            return original_getaddrinfo(host, *args, **kw)

        with patch.object(socket.socket, 'connect', guarded_connect), \
                patch.object(socket.socket, 'connect_ex', guarded_connect_ex), \
                patch.object(socket, 'getaddrinfo', guarded_getaddrinfo):
            result = super().run_tests(test_labels, **kwargs)
        if violations:
            self.log('FAIL: CI blocked non-loopback traffic; provide synthetic mocks.')
            return result + 1
        return result
