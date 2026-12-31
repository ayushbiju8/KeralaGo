# Fare and payment contract

This branch implements up-front pricing, verified payment binding and append-only settlement accounting. No production money integrations should be enabled by this change.

## Configuration and gates

- `TAZKI_ROUTES_API_KEY`: restricted server-only Google Routes key. The API returns a route distance and duration; the server applies the active configured fare rates and coupon. There is no client-price or hardcoded tariff fallback. Missing key/configuration fails closed. `TAZKI_ALLOW_ESTIMATED_ROUTES=true` only in DEBUG enables a clearly labelled local geodesic estimate for development; never enable it in production.
- `TAZKI_ONLINE_PAYMENTS_ENABLED`: false by default. `TAZKI_TEST_PAYMENTS_ENABLED` and `TAZKI_LIVE_PAYMENTS_ENABLED` are independent false-by-default gates for the respective merchant key prefixes. Use test keys only in isolated staging with synthetic accounts; configure Razorpay automatic capture and `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and a distinct `RAZORPAY_WEBHOOK_SECRET`. No fallback, simulation or DEBUG signature bypass.
- `TAZKI_WALLET_ENABLED`: false by default; requires separate legal/provider/operational approval and verified legacy balance reconciliation. Wallet spend/transfers and bank payouts remain intentionally unavailable. A payout is not represented as submitted.

## Client lifecycle

1. Authenticated `POST /api/rides/estimate-fare/` with pickup/destination lat/lng, optional category and couponCode returns a five-minute, one-use quote for each eligible configured category.
2. Show the exact amount, then explicitly confirm with `POST /api/rides/request/` containing the quoteId, same category, coordinates, couponCode and chosen method. Client fare, distance and duration are not authoritative.
3. At completion snapshot the exact quote and split. Actual duration is based on server timestamps. Actual route distance stays unknown until independently verified. Legacy unquoted rides can finish their lifecycle but cannot initiate a new money settlement automatically.
4. For digital collection submit purpose RIDE_PAYMENT + complete ride UUID and a stable idempotency_key. The ride's settled quote fixes the amount. No order before completion or after cash selection. For wallet top-ups use WALLET_TOPUP, no ride, exact amount INR and idempotency key. Before provider order creation, an intent reservation is committed. Provider receipt is the local intent UUID; mismatched or uncertain receipt leaves reservation unresolved instead of creating another order.
5. Checkout callback must include valid order/payment HMAC and a server fetch must show captured status, exact amount, INR, same order and provider payment ID. Subscriber webhooks verify the raw request body HMAC and provider event ID; signed payment.captured/order.paid can settle independently, idempotently. Unknown/conflicting or out-of-order events do not credit; status can be reconciled/retried. Failed attempt events never prove the order cannot subsequently capture.
6. Cash selection by passenger is pending, not a receipt. Only assigned driver confirms receipt; this and online order reservation use the same ride lock. Once a gateway order exists cash confirmation is blocked, and once cash selection is recorded online order creation is blocked.

## Accounting

Existing Payment rows are attempt/collection history; PaymentIntent uniquely binds digital order/payment to an owner, purpose, currency and ride. MoneyPosting is the new append-only source for verified balances: unique source key, signed available/debt deltas, gross/net/cash/fee values. PostgreSQL blocks update/delete on new postings, refunds and recorded webhook events; normal ORM instances/admin are append-only/read-only as well.

A ₹200 ride with approved ₹30 fee produces ₹170 earned. COD receipts add ₹200 cash held by driver; they deduct ₹30 from verified available digital funds or create commission debt, never add ₹170 to withdrawable balance. Verified UPI settlement creates ₹170 net less prior debt offset. Earned trip value and actual receipts are separate. Partial/full processed refund webhooks append reversals proportional to the original split; cumulative rounding avoids fractional paise. If a refund exceeds digital funds a reconciliation debt remains rather than silently losing the reversal.

Legacy wallet balances with prior credits are marked for reconciliation and not shown as spendable. Legacy driver ledger/settlement history is retained, separately reported as recorded historical earnings requiring reconciliation, and never counted as verified current earnings or withdrawal funds. No automatic financial history deletion.

## Operational verification before launch

Run migrations and `python manage.py audit_finance` in authorized staging. Review outstanding provider receipt UUIDs, compare exact provider orders, captured payments, refunds and settlements to internal amounts/reference IDs; reconcile all ambiguous historical balances. Do not invent opening credits or manually mutate immutable history. The local reporting command emits counts only; matching provider statements and any required compensating entries remain supervised operational work. Business approval of tariff versions, coupon funding, rounding, fee/refund policy and payouts is mandatory before real rides/money. Test merchant capture/signature/refunds, native checkout and reconciliation are not substitutes for a lawful payout setup. Do not use real money in CI.

Official provider integration references:
- https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps
- https://razorpay.com/docs/webhooks
- https://razorpay.com/docs/webhooks/orders
- https://razorpay.com/docs/api/payments
