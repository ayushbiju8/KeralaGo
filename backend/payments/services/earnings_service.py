"""Driver reports: earned, collected, digital balance and debt are distinct."""
from datetime import datetime, time, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

from django.db.models import Count, F, Sum
from django.utils import timezone

from payments.models import MoneyPosting, Payout, PayoutStatus
from rides.models import RideSettlement, RideStatus

ZERO = Decimal('0.00')
IST = ZoneInfo('Asia/Kolkata')


def bounds(now=None):
    local = (now or timezone.now()).astimezone(IST)
    start = datetime.combine(local.date(), time.min, tzinfo=IST)
    return start, start - timedelta(days=6), start.replace(day=1), start+timedelta(days=1)


def amount(queryset, field):
    return queryset.aggregate(total=Sum(field))['total'] or ZERO


def period_totals(driver_user, include_buckets=True):
    start, week, month, end = bounds()
    all_settlements = RideSettlement.objects.filter(ride__driver=driver_user, ride__status=RideStatus.COMPLETED)
    # Do not imply historically client-priced or mismatched amounts are verified earnings.
    # Keep all historical rows for reconciliation, report their recorded value separately.
    verified = all_settlements.filter(
        ride__fare_quote__isnull=False,
        gross_fare=F('ride__fare_quote__gross_fare'),
        platform_commission=F('ride__fare_quote__platform_commission'),
        driver_net_earnings=F('ride__fare_quote__driver_net'),
    )
    legacy = all_settlements.exclude(pk__in=verified.values('pk')).aggregate(
        count=Count('pk'), net=Sum('driver_net_earnings'))
    money = MoneyPosting.objects.filter(owner=driver_user)
    # At most the current reporting month or trailing week is materialized; avoid
    # one database query per chart bucket.
    earliest = min(week, month)
    if not include_buckets:
        earliest = start
    rows = list(verified.filter(ride__completed_at__gte=earliest, ride__completed_at__lt=end)
        .values_list('ride__completed_at','driver_net_earnings','gross_fare'))
    adjusted = list(money.filter(kind='REFUND',ride__isnull=False,created_at__gte=earliest,created_at__lt=end)
        .values_list('created_at','net_earned_delta','gross_delta'))

    def period(begin, finish=end):
        earned = [item for item in rows if begin <= item[0] < finish]
        changes = [item for item in adjusted if begin <= item[0] < finish]
        return (sum((item[1] for item in earned+changes), ZERO),
            len(earned), sum((item[2] for item in earned+changes), ZERO))

    today, today_trips, gross = period(start)
    weekly, weekly_trips, _ = period(week) if include_buckets else (ZERO,0,ZERO)
    monthly, monthly_trips, _ = period(month) if include_buckets else (ZERO,0,ZERO)
    cash = amount(money.filter(created_at__gte=start,created_at__lt=end),'cash_held_delta')
    balance = money.aggregate(available=Sum('driver_available_delta'),debt=Sum('driver_debt_delta'))
    profile=getattr(driver_user,'driver_profile',None)
    pending=amount(Payout.objects.filter(driver=profile,status__in=[PayoutStatus.PENDING,PayoutStatus.PROCESSING]),'amount') if profile else ZERO
    buckets={}
    if include_buckets:
        intervals={'daily':[(start+timedelta(hours=h),start+timedelta(hours=h+3),f'{h:02}:00') for h in range(0,24,3)],
                   'weekly':[(week+timedelta(days=d),week+timedelta(days=d+1),(week+timedelta(days=d)).strftime('%a')) for d in range(7)],
                   'monthly':[(month+timedelta(days=d),min(end,month+timedelta(days=d+7)),f'Wk {d//7+1}') for d in range(0,(end-month).days,7)]}
        buckets={key:[{'label':label,'amount':float(period(a,b)[0])} for a,b,label in ranges]
                 for key,ranges in intervals.items()}
    return dict(today=today,weekly=weekly,monthly=monthly,today_trips=today_trips,
                weekly_trips=weekly_trips,monthly_trips=monthly_trips,cash=cash,gross=gross,
                available=max(ZERO,balance['available'] or ZERO),debt=max(ZERO,balance['debt'] or ZERO),pending=pending,
                legacy_count=legacy['count'],legacy_reported_net=legacy['net'] or ZERO,buckets=buckets)


def posting_rows(driver_user):
    return [{'id':str(post.id), 'type':post.kind,
             'amount':float(post.driver_available_delta),
             'description': ('Cash collected; fee deducted or owed' if post.kind=='CASH' else
                             'Refund adjustment' if post.kind=='REFUND' else 'Verified digital settlement'),
             'date':post.created_at.astimezone(IST).strftime('%d %b, %I:%M %p'),
             'debtDelta':float(post.driver_debt_delta),
             'cashCollected':float(post.cash_held_delta)}
            for post in MoneyPosting.objects.filter(owner=driver_user, ride__isnull=False).order_by('-created_at')[:10]]
