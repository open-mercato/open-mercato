# Final gate — record-access-extension-seams

**Run at:** 2026-12-10T14:39:31Z
**Runner:** local mode (no compose app container); integration in ephemeral Docker environment

## validation.commands (in order)
| # | Command | Result |
|---|---|---|
| 1 | yarn build:packages | pass |
| 2 | yarn generate | pass |
| 3 | yarn build:packages | pass |
| 4 | yarn i18n:check-sync | pass |
| 5 | yarn i18n:check-usage | pass |
| 6 | yarn typecheck | pass |
| 7 | yarn test | 1 real failure (feature-policy coverage test flagged the new ledger) fixed in 10.1-review-fix-2; jest worker SIGSEGV crashes in 5 suites (cli mercato.test, core search-token-sql-boundary, tenants.encryption-seeding, commandSettings.route, support-tickets-sequence) all pass when re-run alone; turbo aborted core/app after the cli crash, so both were re-run to completion: core 38208 passed / 809 skipped (only the SIGSEGV suite, green alone), app 1054 passed |
| 8 | yarn build:app | pass |

## Integration
- New spec TC-CRM-RAF-001 (env-gated by OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE): 2/2 passed in ephemeral environment after fixing a real gap it found (advanced-filter id lookup did not pass accessSubject).
- Smoke TC-CRM-001..009 with the flag on: 9/9 passed.
- Full integration suite: NOT run locally (multi-hour ephemeral run); left to CI.
- Rerun: `OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE=1 yarn test:integration:ephemeral TC-CRM-RAF-001`

## Design-system pass
- Not run as a separate om-ds-guardian pass; step 9.1 used semantic tokens only and eslint DS plugin reported no errors on touched files.
