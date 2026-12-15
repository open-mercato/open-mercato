# Checkpoint 1 — Steps 1.1–2.2

**Timestamp:** 2026-12-07T13:49:12Z
**Steps:** 1.1–2.2 (e06fd7bb79..e4c10af5fc)
**Runner:** local mode (no compose `app` container running)
**Touched areas:** six new packages (cart, promotions, ecommerce, customer-groups, availability, assisted-selling), core package exports and compat shims, CLI resolver and OpenAPI generator.

| Check | Result | Notes |
|---|---|---|
| `turbo run typecheck` (core, cli, six packages) | pass | 8/8 |
| `turbo run test` — cart | pass | 519 passed, 19 skipped |
| `turbo run test` — promotions | pass | 386 passed, 4 skipped |
| `turbo run test` — ecommerce | pass | 968 passed, 7 skipped |
| `turbo run test` — customer-groups | pass | 362 passed, 9 skipped |
| `turbo run test` — availability | pass | 127 passed, 7 skipped |
| `turbo run test` — assisted-selling | pass | 76 passed |
| `turbo run test` — cli | pass | 3290 passed (incl. new redirect + doctor cases) |
| `turbo run test` — core | fail (expected) | 9 suites fail; see below |
| `yarn generate` with legacy `from: '@open-mercato/core'` | pass | redirect prints one deprecation warning per moved id (executor 2.2) |
| `turbo build --dry` cycle check | pass | optional core peers are not graph edges (executor 2.1) |
| UI verification | skipped | no UI change in this window (move-only); browser QA runs at the final gate |

Core failures:
- Owned by Step 3.3 (tests that cross the core ↔ cluster boundary or carry core path tables): `money-numeric-widening-migrations.integration`, `optimistic-lock-command-coverage`, `optimistic-lock-editable-entities`, `process-registrar-callers`.
- Unrelated to the move (environment, same failures without these changes per executor 2.1): `configs/restore-instance-defaults` and two `integrations/imap-credential-destinations` suites (jest cannot resolve `@open-mercato/search` / `@open-mercato/channel-imap` sources), `staff/TimeEntryDialog` and `warranty_claims/quantity` (locale number formatting).
