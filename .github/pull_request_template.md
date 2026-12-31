## Scope and evidence
- Work package(s), user-visible changes, contract/version changes:
- Test evidence (commands, counts, environment, failures, skips):
- Regression and negative-test cases:

## Database / operations
- Migrations, compatibility with both old and new versions, backfill:
- Backup and rollback instructions; non-reversible data/provider effects:
- Configuration/feature flags (names only, **never values or credentials**):

## Review checklist
- [ ] No production deployment, live provider calls, real payments, or real identity data during CI.
- [ ] Authorization, object ownership, redacted logs, and security implications independently reviewed.
- [ ] Django PostgreSQL suite (including concurrency), migrations, telemetry, TypeScript, Expo lint/doctor, bundle and dependency audit pass.
- [ ] Actual device and staging evidence attached separately where needed; no skipped gate claimed as passed.
- [ ] `work.md`, architecture/API/component docs updated as applicable.
- [ ] Owner has reviewed operational/provider/legal readiness separately before any production promotion.

Do not include sensitive vulnerability reproductions, user data, or secrets in a public PR.
