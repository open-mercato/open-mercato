# Final gate — step 9

**Run at:** 2026-12-12 · **Head at start:** 0d56503422 · **Gate fix:** 262c346777
**Runner:** local (no compose `app` container for this worktree); integration in the ephemeral environment
**Env:** OM_ENABLE_ENTERPRISE_MODULES=true, OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true, OM_ENABLE_ENTERPRISE_MODULES_SSO=true, OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1

## Validation commands (`.ai/agentic.config.json`)

| Command | Runner | Result | Summary |
|---|---|---|---|
| yarn build:packages | local | ✅ | 97/97 tasks (turbo cache, input-keyed) |
| yarn generate | local | ✅ | exit 0 |
| yarn build:packages | local | ✅ | 97/97 tasks |
| yarn i18n:check-sync | local | ✅ | 94 modules, all translation files in sync |
| yarn i18n:check-values --baseline | local | ✅ | baseline matches |
| yarn i18n:check-usage | local | ✅ | exit 0; 9236 unused keys (advisory) |
| yarn typecheck | local | ✅ | 97/97; rerun after the fix with `--force` and enterprise/core/shared `*.tsbuildinfo` cleared (1m22s) |
| yarn test | local | ✅ after fix | First run: `@open-mercato/shared` failed the #2932 `$ilike` guard (`escapeLikePattern.test.ts`) on the access-scopes dimension values route → fixed in 262c346777. Rerun with `--continue` so every workspace runs: 95/96 tasks, 87 jest summaries, 6447 suites / 73566 tests passed, 1643 skipped, 0 failed tests. The only failed suite was a jest worker SIGSEGV (`core` `sales/data/__tests__/encryption.test.ts`; earlier `ui` `useMessageComposeOperations.test.tsx`), each passing alone (8/8, 4/4) — flaky worker crash, unrelated |
| yarn build:app | local | ✅ | 1/1, rerun after the fix |

## Integration (ephemeral)

| Run | Result |
|---|---|
| `TC-ACCESS-SCOPES` (`--force-rebuild --no-reuse-env`) | ✅ 34 passed, 1 skipped (rate-limit case gated on OM_TEST_RATE_LIMIT_MODE=enabled), 0 failed |
| Seam modules `modules/(auth\|customers\|sales\|catalog\|audit_logs)/__integration__/` | ❌ 1721 tests: 1644 passed, 25 failed, 2 flaky, 44 skipped, 6 did not run (52.4m) |

Failures were rerun in isolation with access_scopes **on** (17 failed) and **off** (`OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=false`, fresh env: 4 failed) over the same 75 tests.

| Group | Tests | access_scopes off | Classification |
|---|---|---|---|
| A — interaction/todo writes answer 503 `visit_availability_unavailable` | 21: TC-CAL-013 ×2, TC-CRM-028, TC-CRM-090 ×3, TC-CRM-6068 ×2, TC-CRM-7531 ×2, TC-CRM-7853 ×2, TC-CRM-8469, TC-CRM-8500, TC-CRM-EMAIL-VISIBILITY-005, TC-CRM-WRITE-GUARD-001 ×6 | pass | **Resolved (step 8.2-seam-fix).** Fixed in #12151 by `30f0efb5f9` (`fix(example): read visit availability with a system access subject`), merged here in `f647a719f8`. Original diagnosis: `apps/mercato/src/modules/example/lib/visitAvailabilityGuard.ts` preflights `queryEngine.query('customers:customer_interaction', …)` without `accessSubject`. access_scopes row-governs that entity (deal child in `data/access-scopes.ts`), so the #12151 query seam throws `AccessSubjectRequiredError`. The guard's `catch` turns it into a 503. The example module was not adopted to the #12151 subject contract (core customers callers were) |
| B — TC-CRM-7700 deal-type cache parity (DT-03, DT-06) | 2 | fail | Independent of access_scopes |
| C — TC-AUTH-8678 OSS profile form email step-up (UI timeout) | 2 | fail | Independent of access_scopes (SSO overlay still enabled in both runs) |
| Flaky — TC-CAT-OMNI-002, TC-CRM-8603 | 2 | — | Passed on retry |

`.ai/qa/email-capture.jsonl` changes discarded.

## Design system

DS pass done in 1faac213ec (step 8.1-ds-fix): 2 violations fixed, the rest of the access-scopes UI clean.

## Skipped

- None of the gate commands were skipped. Groups B and C were not bisected against `main` (outside this branch's module; access_scopes-off reproduction is the evidence).
