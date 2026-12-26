# Checkpoint 2 — Phase 3 (Steps 3.1–3.5)

**Run at:** 2026-12-11T11:00:59Z · **Head:** 86297eeec9 · **Runner:** local (no compose app container); integration in the ephemeral environment
**Env:** OM_ENABLE_ENTERPRISE_MODULES=true, OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true, OM_ENABLE_ENTERPRISE_MODULES_SSO=true

| Check | Result |
|---|---|
| yarn generate / build:packages / typecheck | ✅ (82 tasks each) |
| packages/enterprise jest | ✅ 6962 passed, 184 skipped |
| packages/core src/__tests__ + auth | ✅ 1806 passed |
| i18n:check-sync | ✅ |
| eslint access_scopes + sso | ✅ 0 errors (4 pre-existing warnings in sso) |
| Integration TC-ACCESS-SCOPES-001..005 (ephemeral) | ✅ 5/5 |

Rerun: `OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true yarn test:integration:ephemeral TC-ACCESS-SCOPES`

## Found and fixed during the phase
- 3.1-review-fix: lint error from 2.2.
- In 3.5, two real bugs: the build-time extension extractor could not read a computed component handle, so `build:packages` failed with the module enabled; and the switcher sent a stale effective-organization header after in-app navigation, so the wrong company's data loaded. Both have regression tests.

## UI
- Browser coverage comes from TC-ACCESS-SCOPES-005 (the switcher dialog appears once per adjusted page). Screenshots of the Limit scope widgets and the checker page are deferred to the final gate's UI pass, because every scenario that needs a fixture is already exercised by Playwright.
