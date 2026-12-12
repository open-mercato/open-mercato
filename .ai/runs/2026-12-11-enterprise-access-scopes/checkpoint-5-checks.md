# Checkpoint 5 — Phase 6 (Steps 6.1, 6.2, 6.2-fix, 6.3, 6.3-fix)

**Run at:** 2026-12-11T18:52:44Z · **Head:** f51c11c029 · **Runner:** local (no compose app container); integration in the ephemeral environment
**Env:** OM_ENABLE_ENTERPRISE_MODULES=true, OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true, OM_ENABLE_ENTERPRISE_MODULES_SSO=true, OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1

| Check | Result |
|---|---|
| yarn generate / build:packages / enterprise tsc / eslint | ✅ |
| packages/enterprise jest (full) | ✅ 7372 passed, 184 skipped |
| packages/core src/__tests__ | ✅ 828 passed, 7 skipped |
| i18n sync/values, template sync | ✅ |
| Integration TC-ACCESS-SCOPES-001..014 (ephemeral, --force-rebuild --no-reuse-env) | ✅ 25/25 |

## Found and fixed during the phase
- 6.2-fix: default `employee` sharers could not list grantees (picker used auth/staff list APIs) — module-owned grantee search returning only id/label/description, tenant- and reach-scoped.
- 6.3-fix: a share or assignment change did not flush CRUD list caches of parent-bound children (deal notes stayed hidden until TTL) — descendants now invalidated.

## UI
- Screenshots in `checkpoint-5-artifacts/`: share dialog with current shares, checker shares layer. Browser coverage in TC-ACCESS-SCOPES-014 (dialog as a sharer without auth/staff list features).
