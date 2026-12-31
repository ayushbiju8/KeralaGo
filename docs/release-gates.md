# Tazki release verification and staging handoff

This document governs **source verification**, not approval to operate a ride-hailing service. No CI workflow deploys, invokes a provider's test/live account, requests a real driver's location, or sends an actual emergency alert. The branch may be reviewed while it is incomplete. Do not merge a failing gate or treat a merge as a public release.

## Reproducible local verification

Use Node **24.24.0**, CPython **3.12.16**, and PostgreSQL **17.12**; exact Python dependency constraints are `backend/constraints-ci.txt`, Node is locked by each `package-lock.json`. Use a clean checkout with no `backend/.env` or `telemetry-engine/.env`, and a **new disposable test-only** database. For Docker-capable local development only (no production volumes):

```sh
# A unique throwaway local container. Synthetic password is intentional and public.
docker run --rm -d --name tazki-ci-db \
  -p 127.0.0.1:55432:5432 \
  -e POSTGRES_DB=tazki_ci -e POSTGRES_USER=tazki_ci \
  -e POSTGRES_PASSWORD=ci-password-not-a-secret postgres:17.12
# Wait until it returns success before starting verification:
docker exec tazki-ci-db pg_isready -U tazki_ci -d tazki_ci
```

```sh
cd backend
python -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt -c constraints-ci.txt
python -m pip check
export DJANGO_SETTINGS_MODULE=config.ci_settings
export TAZKI_CI_PG_PORT=55432
python manage.py check
python manage.py makemigrations --check --dry-run
python manage.py migrate --noinput
python manage.py test --noinput -v 2
# Django creates and removes its own test_tazki_ci database. No SQLite fallback.
cd ../telemetry-engine
npm ci --ignore-scripts --no-audit
node --require ./tests/ciNoExternalNetwork.cjs --test tests/*.test.js
cd ../app
npm ci --ignore-scripts --no-audit
npx --no-install tsc --noEmit
npx --no-install expo lint
npx --no-install eslint . --max-warnings=0
npm test
npx --yes expo-doctor@1.21.9
CI=1 EXPO_NO_TELEMETRY=1 EXPO_PUBLIC_API_URL=http://127.0.0.1:8000/api \
  EXPO_PUBLIC_TELEMETRY_URL=http://127.0.0.1:5001 \
  npx --no-install expo export --platform android --output-dir dist/ci-android --clear
```

Stop the disposable database when done (`docker stop tazki-ci-db`). Never point these commands at staging/production. The Python CI settings ignore inherited production DB URLs and blank known provider credentials; Django test runner and Node preload block ordinary non-loopback connections. These guards complement, not replace, an OS-level egress policy. Provider/network integration tests must mock the external call or use a loopback fixture.

The GitHub workflow runs full PostgreSQL tests including concurrent requests and refuses automatic SQLite substitution. It checks schema drift and migrations, Expo lint (zero-warning gate), doctor, TypeScript, Android JavaScript export, mocked frontend **service-contract** tests and dependency advisories. A JS bundle is not an Android APK, a service test is not an actual phone UI interaction, and an advisory scan is not a full security audit. An unreachable registry/Expo doctor is a blocked check, not a pass. Dependency audits use pinned Python application constraints and npm locked production packages and may report newly discovered advisories; review and resolve findings before release. Require passing GitHub checks and independent owner review via appropriate repository branch protection before merging; this file alone does not set remote branch rules.

## Preflight before any branch push, merge or deployment

1. Owner checks actual Render dashboard **linked branch, Auto-Deploy, Blueprint auto-sync, existing deploy hooks, environment and database** for each service. Disable automatic deployment for the development/review branch; do not rely on the proposed YAML to change current service behavior. Do not enable previews, create paid resources, trigger a hook or sync the Blueprint without approval. `render.yaml` sets auto deploy off and removes migrations from the build command, but does not prove the live settings currently match.
2. Confirm secrets are provided through each environment's secret store and were properly rotated where necessary. Never place real credentials in Git (including app bundle/env variables). Review exact allowed origins, hosts, OAuth audiences, monitoring endpoints and platform API-key restrictions. Public Google Maps client keys and OAuth client IDs are identifiers intended for the configured app; restrict them by bundle/signature/API, with separate test and live values.
3. Create a separate staging service pair, DB, and approved dispatch worker only after authorization. Never reuse live `DATABASE_URL`, signing keys, OTP sender, payment/webhook secrets, KYC credentials, media encryption key, or telemetry shared secret. Use fake data and test merchant credentials only with explicit authorization. Verify backups before any schema migration; rehearse restore to a new DB; compare counts and key invariants before promotion. Don't run `migrate` in source CI against a non-disposable database.
4. Configure exact service endpoints from the approved staging environment, not example hostnames. Set identical randomly generated `TELEMETRY_INTERNAL_SECRET` for both Django and Node for that environment; `TELEMETRY_ENGINE_URL` points from Django to the approved Node service, `DJANGO_API_URL` from Node to the approved Django `/api` endpoint. Configure `ALLOWED_ORIGIN`, Django `CORS_ALLOWED_ORIGINS`, `ALLOWED_HOSTS`, `SECRET_KEY`, and explicit approved `DISPATCH_SERVICE_BOUNDS`. Keep production secrets out of pipeline variables and work logs. Use TLS and restrict internal access at the network level as well as application auth.
5. Start the dispatch worker only in the authorized environment from the same tested version and database as Django: `python manage.py run_dispatch_worker`. Configure supervisor/restart and health/lag monitoring. Worker is deliberately not provisioned by the reviewed Blueprint. If the worker is absent or unhealthy, booking must not be presented as reliably dispatching. Confirm queue recovery after worker restart in staging.
6. Keep `TAZKI_TEST_PAYMENTS_ENABLED`, `TAZKI_ONLINE_PAYMENTS_ENABLED`, `TAZKI_LIVE_PAYMENTS_ENABLED`, `TAZKI_WALLET_ENABLED`, and `TAZKI_ALLOW_ESTIMATED_ROUTES` off until business and provider approvals and reconciliation evidence. `TAZKI_ROUTES_API_KEY` is a restricted server-side route credential; the client cannot authorize prices. KYC defaults `KYC_PROVIDER=DISABLED`, `KYC_MANUAL_REVIEW_ENABLED=False`; approve the provider/manual evidence policy before enabling. A synthetic sandbox is not real KYC. The independently managed `KYC_MEDIA_ENCRYPTION_KEY` must be securely backed up and rotated only under a data migration/recovery plan. Do not unconditionally enable actual funds, identity or emergency flows to make a test pass.

## Staging migration & rollback (owner-approved execution only)

- Pin exact tested commit, app build and service versions. Take encrypted backup with approved retention, verify restore to fresh staging DB. Record migrations and expected constraints (`showmigrations`, migration plan, selected test data counts) and check schema upgrade from a copy of an appropriate **redacted/synthetic** previous schema. Confirm no destructive migration requires special approval. Prefer expanding schema, deploying compatible readers/writers, performing bounded backfill, validating invariants, and only later retiring old fields.
- On an approved staging release: run migration separately after backup and compatibility review, start backend and telemetry, confirm readiness, then start dispatch worker. Run full device matrix with synthetic accounts and approved fake provider paths. Stop for any security/privacy/money/assignment defect or unbounded provider retries. Record build IDs and redacted run results.
- Rollback requires evaluating DB schema compatibility with old code, not simply reverting source. Disable new feature flags, drain worker/traffic safely, preserve financial audit records and reconcile processed test events. Restore backups only after assessing subsequent transactions and obtaining explicit authority; restoring old data can lose later records and must never be done automatically. Do not remove ledger/payment history to clear errors.

## Acceptance matrix (all required before public launch)

| Gate | Evidence | Stop if |
|---|---|---|
| Identity/privacy | Authentication, claim/audience/OTP expiry, role and ownership negative tests, private media, tracking-share expiry/revoke, logout/token revoke; no unauthorized data | Wrong role or user access, unverified sign-in, private location/document exposure |
| Accounting | Synthetic signed callbacks/webhooks, exact order/owner/purpose/currency/paise/captured state, replay/race/refund ledger and COD obligation checks, independent reconciliation | Client price accepted, fake/double credit, unmatched transaction, invalid withdrawal |
| Dispatch | Fake-clock 2–5 km rounds and 30 s no-driver, actual PostgreSQL concurrent acceptance, category and freshness, targeted offer, cancel/rematch and restart recovery | Phantom offers, stale or unrelated driver, two winners, invalid rematch/access |
| KYC/SOS | Verified document evidence, private upload ownership/expiry, pending vs approved isolation, test operator simulated SOS, privacy review | Unverified applicant on duty, raw ID disclosure, false rescue promise |
| Build | CI full PostgreSQL, Node, TypeScript, strict Expo lint, doctor, dependency audit, JS bundle; reproducible signed **internal Android build** | Failed, skipped or unverifiable required check; mismatched client/server contract |
| Physical devices | Two Android phones (customer/driver), offline/poor network, reconnect, request+accept+PIN+GPS+chat+cancel/reassign+complete, simulated COD/UPI and receipt, logout/delete; separate iOS build/test | Wrong identity/money/location, navigation crash, stale session, missing opt-in |
| Operations | Least-privileged operator access, backups and tested restore, incident/safety owner, provider/legal/company approvals, privacy/Data safety review, alerts and reconciliation | No operator/recovery plan, unapproved merchant/KYC/transport operation, critical alert |

For the controlled staff-only test, run 10–20 repeat synthetic scenarios with a customer phone and driver phone, including a no-driver deadline, a restart, a refused offer, network loss during pickup, pre-pickup reassign, and payment verification pending. Log app version, scenario ID, backend/worker version, actual result and redacted evidence. The repeat count is a test plan, not evidence of real-world statistical reliability. Actual provider, background GPS/notifications, Android Play review, iOS, legal approvals and emergency operations remain independently gated; no public paid rides as part of source verification.

Monitor aggregate request/error latency, dispatch lag and offer expiry, stale GPS/session counts, pending reconciliation and balance inconsistency, KYC rejection trends and worker health. Add alerts for defined thresholds and assign a human responder before pilot. Never log raw OTPs, JWTs, secrets, addresses, bank/PAN/Aadhaar details, payment credentials, or precise user locations. A provider or network outage must degrade explicitly, not fake approval or confirmed payments.

## Baseline verification record (31 Dec 2026)

The unmodified feature tree `40b6590f019b48d4557f37376bcb848408c401f8` plus new test harness passed four existing PostgreSQL concurrency tests on 17.12 in an isolated cluster, a previously unverified gate. Five mocked frontend service/map tests passed against baseline code. Enabling SDK 57's actual ESLint configuration revealed **110 errors and 162 warnings** in the baseline; lint failed and was not suppressed. This historical count must not be represented as the final branch's count. The baseline production-like Django deployment check also reported four security warnings (HSTS, SSL redirect, secure session/CSRF cookies); re-evaluate the integrated configuration with actual TLS/proxy assumptions. Remaining errors need incremental fixes and new integration evidence. Native Android/iOS device testing, provider accounts, deployment state, legal clearance and live service readiness were not exercised. The integrated branch must be tested again and report actual results.

References: [Render Blueprint configuration](https://render.com/docs/blueprint-spec), [Render deploys](https://render.com/docs/deploys), [Expo SDK 57](https://docs.expo.dev/versions/v57.0.0/), [Expo ESLint guide](https://docs.expo.dev/guides/using-eslint/).

### HTTPS and deployment check
The generic synthetic `check --deploy` configuration checks redirect, secure cookies, and HSTS. It is not an assertion that these are enabled on a live service. [Render terminates TLS and redirects HTTP at its edge](https://render.com/docs/web-services); verify the actual domain/proxy/health-check behavior before rollout. Only enable `TRUST_HTTPS_PROXY` after confirming trusted header sanitation, and set HSTS duration, subdomains and preload deliberately for the configured domain. Do not enable preload for an unreviewed domain.

### Mobile environment isolation
Set preview API/telemetry HTTPS URLs in the EAS preview environment, different from the previous production hostnames. The preview build refuses missing or known production URLs. Release clients reject plaintext URL configuration and never silently fall back to the production deployment or hard-coded developer LAN. Production EAS configuration is intentionally separate; do not build/release it while launch gates remain.
