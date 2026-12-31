"""Run separately from web workers; restart resumes durable dispatch/outbox state."""
import threading
import time
from django.core.management.base import BaseCommand
from django.db import close_old_connections, connections
from rides.services.dispatch import advance_due, expire_legacy_requests
from rides.services.outbox import deliver_due, prune_transport_events


class Command(BaseCommand):
    help = 'Resume dispatch attempts and deliver authenticated telemetry outbox events'

    def add_arguments(self, parser):
        parser.add_argument('--once', action='store_true')

    def handle(self, *args, **options):
        def advance():
            close_old_connections()
            advance_due()
            expire_legacy_requests()
        if options['once']:
            advance()
            deliver_due(limit=3)
            return
        stop = threading.Event()
        def relay():
            try:
                last_prune = 0.0
                while not stop.is_set():
                    close_old_connections()
                    deliver_due(limit=3)
                    if time.monotonic()-last_prune >= 60:
                        prune_transport_events()
                        last_prune = time.monotonic()
                    stop.wait(0.5)
            finally:
                connections.close_all()
        thread = threading.Thread(target=relay,name='telemetry-outbox',daemon=True)
        thread.start()
        try:
            while True:
                advance()
                if not thread.is_alive():
                    raise RuntimeError('Telemetry worker stopped unexpectedly')
                time.sleep(0.5)
        finally:
            stop.set()
            thread.join(timeout=10)
