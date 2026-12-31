"""Synthetic payment, quote and ledger regression tests. No provider calls."""
from decimal import Decimal
from datetime import timedelta
from unittest.mock import patch, Mock
import hashlib
import hmac
import json
import uuid

from django.test import TestCase, TransactionTestCase, override_settings
from django.utils import timezone
from django.db import connection, transaction, DatabaseError, close_old_connections, connections
from rest_framework.test import APIClient
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from accounts.models import User, UserProfile
from drivers.models import DriverProfile
from rides.models import Ride, RideSettlement, FareConfig, RideStatus
from vehicles.models import VehicleCategory
from payments.models import (
    PaymentIntent, PaymentStatus, PaymentMethod, Payment, MoneyPosting,
    FareQuote, CustomerWallet, CustomerWalletTransaction, PaymentRefund, PaymentWebhookEvent,
)
from payments.services.fare_service import coordinates, issue_quotes, consume_quote
from payments.services.earnings_service import period_totals

PROVIDER_SECRET='synthetic-provider-secret-123'
HOOK_SECRET='synthetic-hook-secret-123'
COORDS={'pickup_lat':10.054,'pickup_lng':76.618,'dest_lat':10.073,'dest_lng':76.635}


def make_user(role='USER'):
    u=User.objects.create_user(f'+91{uuid.uuid4().int%10**10:010}', role=role, email=f'{uuid.uuid4().hex}@example.test')
    UserProfile.objects.create(user=u)
    return u


def make_category():
    cat=VehicleCategory.objects.create(code='AUTO',name='Auto',service_type='AUTO')
    FareConfig.objects.create(category=cat,base_fare=Decimal('200.00'),per_km_rate=0,per_minute_rate=0,
        minimum_fare=Decimal('200.00'),cancellation_fee=0,platform_commission_percent=15,
        effective_from=timezone.now()-timedelta(days=1))
    return cat


def completed_ride(customer, driver, cat, method=PaymentMethod.CASH):
    _,_, quotes=issue_quotes(customer,coordinates(*COORDS.values()),cat.code)
    q=quotes[0][1]
    ride=Ride.objects.create(customer=customer,driver=driver,vehicle_category=cat,
        status=RideStatus.COMPLETED,estimated_fare=q.gross_fare,final_fare=q.gross_fare,completed_at=timezone.now(),
        estimated_distance_km=q.distance_km,estimated_duration_minutes=q.duration_minutes)
    consume_quote(q,ride)
    RideSettlement.objects.create(ride=ride,gross_fare=q.gross_fare,platform_commission=q.platform_commission,driver_net_earnings=q.driver_net)
    Payment.objects.create(ride=ride,amount=q.gross_fare,payment_method=method)
    return ride


def client_for(user):
    client=APIClient()
    client.force_authenticate(user=user)
    return client


def captured(order_id, payment_id, paise):
    return dict(id=payment_id, order_id=order_id, amount=paise, currency='INR', status='captured', captured=True)


def signature(order_id, payment_id):
    return hmac.new(PROVIDER_SECRET.encode(), f'{order_id}|{payment_id}'.encode(),hashlib.sha256).hexdigest()


def webhook(client, entity, event_id, event_type='payment.captured', secret=HOOK_SECRET):
    key='refund' if event_type=='refund.processed' else 'payment'
    raw=json.dumps({'event':event_type,'payload':{key:{'entity':entity}}}).encode()
    sig=hmac.new(secret.encode(),raw,hashlib.sha256).hexdigest()
    return client.post('/api/payments/webhook/', raw,content_type='application/json',
        HTTP_X_RAZORPAY_SIGNATURE=sig,HTTP_X_RAZORPAY_EVENT_ID=event_id)


def provider_order(amount, receipt_id, *args, **kwargs):
    return {'orderId':'order_'+receipt_id.replace('-','')}


@override_settings(TAZKI_ALLOW_ESTIMATED_ROUTES=True,TAZKI_ROUTES_API_KEY='',TAZKI_ONLINE_PAYMENTS_ENABLED=True,
                   TAZKI_WALLET_ENABLED=True,TAZKI_TEST_PAYMENTS_ENABLED=True,RAZORPAY_KEY_ID='rzp_test_synthetic',RAZORPAY_KEY_SECRET=PROVIDER_SECRET,
                   RAZORPAY_WEBHOOK_SECRET=HOOK_SECRET)
class PaymentSecurityTests(TestCase):
    def setUp(self):
        self.customer=make_user()
        self.other=make_user()
        self.driver=make_user('DRIVER')
        self.profile=DriverProfile.objects.create(user=self.driver,license_number='SYNTHETIC-LICENSE')
        self.cat=make_category()
        self.c=client_for(self.customer)
        self.d=client_for(self.driver)
        self.o=client_for(self.other)

    def order(self, **payload):
        with patch('payments.services.settlement_service.create_payment_order',side_effect=provider_order):
            return self.c.post('/api/payments/create-order/',payload,format='json')

    def wallet_order(self, amount=50, key='wallet:test:123'):
        res=self.order(amount=amount,purpose='WALLET_TOPUP',idempotency_key=key)
        self.assertEqual(res.status_code,201,res.data)
        return PaymentIntent.objects.get(provider_order_id=res.data['orderId'])

    def ride_order(self, ride):
        res=self.order(amount=1,purpose='RIDE_PAYMENT',ride_id=str(ride.id),idempotency_key=f'ride:{ride.id}')
        self.assertEqual(res.status_code,201,res.data)
        self.assertEqual(res.data['amount'],20000)
        return PaymentIntent.objects.get(provider_order_id=res.data['orderId'])

    def verify(self, intent, entity, client=None, **overrides):
        data=dict(razorpay_order_id=intent.provider_order_id,razorpay_payment_id=entity['id'],
                  razorpay_signature=signature(intent.provider_order_id,entity['id']),
                  purpose=intent.purpose,amount=float(Decimal(intent.amount_paise)/100),ride_id=str(intent.ride_id) if intent.ride_id else None)
        data.update(overrides)
        with patch('payments.services.razorpay_service.requests.get') as request:
            request.return_value=Mock(json=lambda:entity)
            return (client or self.c).post('/api/payments/verify/',data,format='json')

    @patch('api.views.push_telemetry_event')
    @patch('api.views.notify_user')
    def test_booking_ignores_fare_distance_and_quote_owner_route_binding(self,*_):
        r=self.c.post('/api/rides/estimate-fare/',{**COORDS,'category':'auto'},format='json')
        self.assertEqual(r.status_code,200,r.data)
        q=r.data['estimates'][0]
        self.assertEqual(q['estimatedFare'],200.0)
        payload={'category':'AUTO','pickup':{'lat':COORDS['pickup_lat'],'lng':COORDS['pickup_lng']},
                 'destination':{'lat':COORDS['dest_lat'],'lng':COORDS['dest_lng']},'quoteId':q['quoteId'],
                 'fare':1,'distanceKm':0,'durationMins':0}
        self.assertEqual(self.o.post('/api/rides/request/',payload,format='json').status_code,400)
        invalid={**payload,'destination':{'lat':10.4,'lng':76.4}}
        self.assertEqual(self.c.post('/api/rides/request/',invalid,format='json').status_code,400)
        valid=self.c.post('/api/rides/request/',payload,format='json')
        self.assertEqual(valid.status_code,201,valid.data)
        ride=Ride.objects.get(pk=valid.data['dbId'])
        self.assertEqual(ride.estimated_fare,Decimal(200))
        self.assertGreater(ride.estimated_distance_km,0)
        self.assertEqual(ride.fare_breakdown.gross_fare,Decimal(200))
        self.assertEqual(self.c.post('/api/rides/request/',payload,format='json').status_code,400)

    def test_expired_quote_and_unavailable_category(self):
        r=self.c.post('/api/rides/estimate-fare/',{**COORDS,'category':'unknown'},format='json')
        self.assertEqual(r.status_code,400)
        _,_, qlist=issue_quotes(self.customer,coordinates(*COORDS.values()),'auto')
        q=qlist[0][1]
        FareQuote.objects.filter(pk=q.pk).update(expires_at=timezone.now()-timedelta(seconds=1))
        r=self.c.post('/api/rides/request/',{'category':'AUTO','pickup':{'lat':COORDS['pickup_lat'],'lng':COORDS['pickup_lng']},
          'destination':{'lat':COORDS['dest_lat'],'lng':COORDS['dest_lng']},'quoteId':str(q.id)},format='json')
        self.assertEqual(r.status_code,400)

    def test_wallet_requires_intent_and_signed_captured_payment_replay(self):
        self.assertEqual(self.c.post('/api/customer/wallet/topup/',{'amount':9999},format='json').status_code,410)
        self.assertFalse(CustomerWalletTransaction.objects.exists())
        i=self.wallet_order()
        again=self.wallet_order()
        self.assertEqual(i.id,again.id)
        entity=captured(i.provider_order_id,'pay_valid1',5000)
        self.assertEqual(self.verify(i,entity,client=self.o).status_code,404)
        self.assertEqual(self.verify(i,entity,amount=50000).status_code,409)
        self.assertEqual(self.verify(i,entity,purpose='RIDE_PAYMENT').status_code,409)
        self.assertEqual(self.verify(i,{**entity,'currency':'USD'}).status_code,409)
        self.assertEqual(self.verify(i,{**entity,'amount':6000}).status_code,409)
        self.assertEqual(self.verify(i,{**entity,'status':'authorized','captured':False}).status_code,409)
        self.assertEqual(self.verify(i,entity,razorpay_signature='sandbox_signature').status_code,403)
        self.assertEqual(webhook(APIClient(),entity,'evt_invalid',secret='bad').status_code,403)
        self.assertEqual(webhook(APIClient(),{**entity,'order_id':'order_unknown'},'evt_unknown').status_code,404)
        self.assertEqual(self.verify(i,entity).status_code,200)
        self.assertEqual(webhook(APIClient(),entity,'evt_valid').status_code,200)
        self.assertEqual(webhook(APIClient(),entity,'evt_valid').status_code,200)
        self.assertEqual(self.verify(i,entity).status_code,200)
        self.assertEqual(CustomerWallet.objects.get(user=self.customer).balance,Decimal(50))
        self.assertFalse(CustomerWallet.objects.filter(user=self.other).exists())
        self.assertEqual(MoneyPosting.objects.filter(owner=self.customer).count(),1)
        self.assertEqual(CustomerWalletTransaction.objects.count(),1)
        self.assertEqual(PaymentWebhookEvent.objects.count(),1)

    def test_cod_never_creates_withdrawable_credit_and_digital_offsets_debt(self):
        ride=completed_ride(self.customer,self.driver,self.cat)
        select=self.c.post(f'/api/rides/{ride.id}/pay-cash/',{},format='json')
        self.assertEqual(select.status_code,200)
        self.assertEqual(select.data['paymentStatus'],'PENDING')
        self.assertFalse(MoneyPosting.objects.exists())
        self.assertEqual(self.order(purpose='RIDE_PAYMENT',ride_id=str(ride.id),idempotency_key=f'ride:{ride.id}').status_code,409)
        self.assertEqual(self.o.post(f'/api/rides/{ride.id}/confirm-cash/',{},format='json').status_code,404)
        for _ in range(2):
            r=self.d.post(f'/api/rides/{ride.id}/confirm-cash/',{},format='json')
            self.assertEqual(r.status_code,200,r.data)
        post=MoneyPosting.objects.get(ride=ride)
        self.assertEqual(post.driver_available_delta,0)
        self.assertEqual(post.driver_debt_delta,30)
        self.assertEqual(post.cash_held_delta,200)
        next_ride=completed_ride(self.customer,self.driver,self.cat,PaymentMethod.UPI)
        i=self.ride_order(next_ride)
        self.assertEqual(self.d.post(f'/api/rides/{next_ride.id}/confirm-cash/',{},format='json').status_code,409)
        self.assertEqual(self.c.post(f'/api/rides/{next_ride.id}/pay-cash/',{},format='json').status_code,409)
        entity=captured(i.provider_order_id,'pay_digital',20000)
        self.assertEqual(webhook(APIClient(),entity,'evt_digital').status_code,200)
        self.assertEqual(self.verify(i,entity).status_code,200)
        m=period_totals(self.driver)
        self.assertEqual(m['today'],340)
        self.assertEqual(m['available'],140)
        self.assertEqual(m['debt'],0)
        self.assertEqual(m['cash'],200)
        self.assertEqual(MoneyPosting.objects.count(),2)
        self.assertFalse(CustomerWalletTransaction.objects.exists())

    def test_refund_reverses_once_and_preserves_capture_record(self):
        i=self.wallet_order()
        entity=captured(i.provider_order_id,'pay_wallet2',5000)
        self.assertEqual(webhook(APIClient(),entity,'evt_cap').status_code,200)
        refund=dict(id='rfnd_part_1',payment_id='pay_wallet2',amount=2000,status='processed')
        for event in ('evt_ref1','evt_ref1','evt_ref2'):
            self.assertEqual(webhook(APIClient(),refund,event,'refund.processed').status_code,200)
        self.assertEqual(CustomerWallet.objects.get(user=self.customer).balance,30)
        self.assertEqual(PaymentRefund.objects.count(),1)
        self.assertEqual(MoneyPosting.objects.count(),2)
        self.assertEqual(webhook(APIClient(),{**refund,'id':'rfnd_too_much','amount':4000},'evt_over','refund.processed').status_code,409)
        self.assertEqual(webhook(APIClient(),{**refund,'id':'rfnd_final','amount':3000},'evt_fin','refund.processed').status_code,200)
        i.refresh_from_db()
        self.assertEqual(i.status,'REFUNDED')
        self.assertEqual(CustomerWallet.objects.get(user=self.customer).balance,0)
        self.assertEqual(MoneyPosting.objects.count(),3)

    def test_money_posting_invariant_rejects_unbalanced_ledger(self):
        with self.assertRaises(DatabaseError), transaction.atomic():
            MoneyPosting.objects.create(owner=self.driver,source_key='invalid-gross',kind='CASH',gross_delta=200)
        with self.assertRaises(DatabaseError), transaction.atomic():
            MoneyPosting.objects.create(owner=self.driver,source_key='invalid-credit',kind='CASH',
                gross_delta=200,net_earned_delta=170,platform_fee_delta=30,driver_available_delta=170,cash_held_delta=200)

    def test_gateway_timeout_no_duplicate_order_and_features_default_off(self):
        with override_settings(TAZKI_ONLINE_PAYMENTS_ENABLED=False):
            self.assertEqual(self.order(purpose='WALLET_TOPUP',amount=50,idempotency_key='wallet:disabled').status_code,503)
        with override_settings(TAZKI_WALLET_ENABLED=False):
            self.assertEqual(self.order(purpose='WALLET_TOPUP',amount=50,idempotency_key='wallet:disabled').status_code,503)
        with patch('payments.services.settlement_service.create_payment_order',side_effect=ValueError('Unknown outcome')) as p:
            for expected in (502,409):
                self.assertEqual(self.c.post('/api/payments/create-order/',{'purpose':'WALLET_TOPUP','amount':50,'idempotency_key':'wallet:timeout'},format='json').status_code,expected)
            self.assertEqual(p.call_count,1)
        self.assertEqual(PaymentIntent.objects.get().status,'CREATING')
        self.assertEqual(self.order(purpose='WALLET_TOPUP',amount=51,idempotency_key='wallet:newkey').status_code,409)

    def test_real_provider_order_receipt_is_checked(self):
        with patch('payments.services.razorpay_service.requests.post') as provider:
            provider.return_value = Mock(json=lambda:{'id':'order_checked','amount':5000,'currency':'INR','receipt':'wrong-receipt'})
            r=self.c.post('/api/payments/create-order/',{'purpose':'WALLET_TOPUP','amount':50,'idempotency_key':'wallet:receipt'},format='json')
            self.assertEqual(r.status_code,502)
        self.assertEqual(PaymentIntent.objects.get().status,'CREATING')

    def test_legacy_wallet_hold(self):
        CustomerWallet.objects.create(user=self.customer,balance=999,reconciliation_required=True)
        self.assertEqual(self.order(purpose='WALLET_TOPUP',amount=50,idempotency_key='wallet:legacy').status_code,409)

    def test_legacy_settlement_reporting_quarantines_without_deletion(self):
        legacy=Ride.objects.create(customer=self.customer,driver=self.driver,vehicle_category=self.cat,
            status=RideStatus.COMPLETED,estimated_fare=999,final_fare=999,completed_at=timezone.now())
        history=RideSettlement.objects.create(ride=legacy,gross_fare=999,platform_commission=199,driver_net_earnings=800)
        completed_ride(self.customer,self.driver,self.cat)
        metrics=period_totals(self.driver)
        self.assertEqual(metrics['today'],170)
        self.assertEqual(metrics['legacy_reported_net'],800)
        self.assertEqual(metrics['legacy_count'],1)
        self.assertEqual(metrics['available'],0)
        self.assertTrue(RideSettlement.objects.filter(pk=history.pk).exists())
        light=period_totals(self.driver,include_buckets=False)
        self.assertEqual(light['today'],170)
        self.assertEqual(light['legacy_count'],1)
        self.assertEqual(light['buckets'],{})

    def test_period_boundary_uses_ist_not_utc(self):
        from datetime import datetime, timezone as utc
        old=completed_ride(self.customer,self.driver,self.cat)
        recent=completed_ride(self.customer,self.driver,self.cat)
        Ride.objects.filter(pk=old.pk).update(completed_at=datetime(2026,12,31,18,20,tzinfo=utc.utc))
        Ride.objects.filter(pk=recent.pk).update(completed_at=datetime(2026,12,31,18,40,tzinfo=utc.utc))
        with patch('payments.services.earnings_service.timezone.now',return_value=datetime(2026,12,31,19,0,tzinfo=utc.utc)):
            metrics=period_totals(self.driver)
        self.assertEqual(metrics['today'],170)
        self.assertEqual(metrics['weekly'],340)
        self.assertEqual(metrics['monthly'],170)
        self.assertEqual(sum(bar['amount'] for bar in metrics['buckets']['daily']),170)

    def test_date_window_not_all_time_and_readonly_posting(self):
        old=completed_ride(self.customer,self.driver,self.cat)
        Ride.objects.filter(pk=old.pk).update(completed_at=timezone.now()-timedelta(days=12))
        recent=completed_ride(self.customer,self.driver,self.cat)
        self.d.post(f'/api/rides/{recent.id}/confirm-cash/',{},format='json')
        daily=period_totals(self.driver)
        self.assertEqual(daily['today'],170)
        self.assertEqual(daily['weekly'],170)
        self.assertEqual(daily['available'],0)
        post=MoneyPosting.objects.get()
        with self.assertRaises(ValueError):
            post.save()
        if connection.vendor=='postgresql':
            with self.assertRaises(DatabaseError),transaction.atomic():
                MoneyPosting.objects.filter(pk=post.pk).update(driver_available_delta=10000)


@override_settings(TAZKI_ALLOW_ESTIMATED_ROUTES=True,TAZKI_ROUTES_API_KEY='',TAZKI_ONLINE_PAYMENTS_ENABLED=True,
                   TAZKI_WALLET_ENABLED=True,TAZKI_TEST_PAYMENTS_ENABLED=True,RAZORPAY_KEY_ID='rzp_test_synthetic',RAZORPAY_KEY_SECRET=PROVIDER_SECRET,
                   RAZORPAY_WEBHOOK_SECRET=HOOK_SECRET)
class PaymentConcurrencyTests(TransactionTestCase):
    def test_callback_webhook_simultaneous_credit_once(self):
        if connection.vendor!='postgresql':
            self.skipTest('Requires real PostgreSQL row locking')
        from payments.services.settlement_service import capture_intent
        customer=make_user()
        customer_wallet=CustomerWallet.objects.create(user=customer)
        order=PaymentIntent.objects.create(owner=customer,purpose='WALLET_TOPUP',amount_paise=10000,
             idempotency_token='concurrent-001',provider_order_id='order_concurrent',status='PENDING')
        data=captured(order.provider_order_id,'pay_concurrent',10000)
        barrier=Barrier(2)
        def worker(as_hook):
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                capture_intent(order.id,data,*(['evt_concurrent','f'*64,'payment.captured'] if as_hook else []))
            finally:
                connections.close_all()
        with ThreadPoolExecutor(2) as pool:
            list(pool.map(worker,[True,False]))
        customer_wallet.refresh_from_db()
        self.assertEqual(customer_wallet.balance,100)
        self.assertEqual(MoneyPosting.objects.count(),1)
        self.assertEqual(CustomerWalletTransaction.objects.count(),1)


    def test_cash_vs_digital_order_concurrent_single_winner(self):
        if connection.vendor!='postgresql':
            self.skipTest('Requires real PostgreSQL row locking')
        from payments.services.settlement_service import reserve_order, confirm_driver_cash, PaymentError
        customer=make_user()
        driver=make_user('DRIVER')
        DriverProfile.objects.create(user=driver, license_number='SYNTHETIC-RACE-LICENSE')
        cat=make_category()
        ride=completed_ride(customer,driver,cat)
        barrier=Barrier(2)
        def worker(online):
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                if online:
                    reserve_order(customer,'RIDE_PAYMENT',ride,0,'race-order-001')
                else:
                    confirm_driver_cash(ride,driver)
                return 200
            except PaymentError as exc:
                return exc.status
            finally:
                connections.close_all()
        with patch('payments.services.settlement_service.create_payment_order',side_effect=provider_order):
            with ThreadPoolExecutor(2) as pool:
                statuses=list(pool.map(worker,[True,False]))
        self.assertEqual(sorted(statuses),[200,409])
        self.assertEqual(Payment.objects.filter(ride=ride,status='SUCCESS').count()+PaymentIntent.objects.filter(ride=ride).count(),1)
