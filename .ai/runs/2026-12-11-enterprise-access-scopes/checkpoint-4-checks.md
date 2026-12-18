# Checkpoint 4 — Phase 5 (Steps 5.1–5.6 + 5.4-seam-adopt)

**Run at:** 2026-12-11T16:45:21Z · **Head:** fb0d81a28c · **Runner:** local (no compose app container); integration in the ephemeral environment
**Env:** OM_ENABLE_ENTERPRISE_MODULES=true, OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true, OM_ENABLE_ENTERPRISE_MODULES_SSO=true, OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1

| Check | Result |
|---|---|
| yarn generate / build:packages | ✅ (97/97, at 5.5 head; 5.6 is tests-only) |
| packages/enterprise tsc | ✅ 0 errors |
| packages/enterprise jest (full) | ✅ 7308 passed, 184 skipped |
| packages/core src/__tests__ | ✅ 828 passed, 7 skipped |
| eslint changed files, i18n sync/values, template sync | ✅ |
| Integration TC-ACCESS-SCOPES-001..011 (ephemeral, --force-rebuild --no-reuse-env) | ✅ 16/16, 0 flaky |

Rerun: `OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true OM_ENABLE_ENTERPRISE_MODULES_SSO=true OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1 yarn test:integration:ephemeral --force-rebuild --no-reuse-env TC-ACCESS-SCOPES`

## Found and fixed during the phase
- 5.1: stage-only deal update skipped the pipeline restriction (from 4.5) — derived value now checked.
- 5.2: closure table composite key broke `yarn initialize` (OSS reindexer selects `id`) — surrogate `id` key.
- 5.3: quick-filter widget pulled server-only code into the browser bundle — constants split out.
- 5.4: Limit scope widgets never rendered on the real user/role forms since 3.3 (spot `crud-form:auth:user` vs published `crud-form:auth.user`) — fixed; 011 now covers it in the browser.
- #12151 follow-ups added and adopted: interceptor `code`, contributed `accessTerms` (quick filters no longer capped at 200 ids), page title in the page access context, EUDR route subject.
- 5.5: no code change — the three child search types were already governed by OSS #10256; spec corrected.

## UI
- Screenshots in `checkpoint-4-artifacts/`: visibility policies, hierarchy caps, user reporting line, checker relationship layer. Browser coverage in TC-ACCESS-SCOPES-005 and 011.
