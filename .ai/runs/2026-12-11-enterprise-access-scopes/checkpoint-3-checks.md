# Checkpoint 3 — Phase 4 (Steps 4.1–4.6)

**Run at:** 2026-12-11T13:14:08Z · **Head:** 1445adde32 · **Runner:** local (no compose app container); integration in the ephemeral environment
**Env:** OM_ENABLE_ENTERPRISE_MODULES=true, OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true, OM_ENABLE_ENTERPRISE_MODULES_SSO=true, OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1

| Check | Result |
|---|---|
| yarn generate / build:packages | ✅ (97/97) |
| packages/enterprise tsc | ✅ 0 errors |
| packages/enterprise jest (full) | ✅ 7139 passed, 184 skipped |
| packages/core src/__tests__ | ✅ 828 passed, 7 skipped |
| eslint changed files, i18n sync, template sync | ✅ |
| Integration TC-ACCESS-SCOPES-001..007 (ephemeral, --force-rebuild) | ✅ 7/7 |

Rerun: `OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1 yarn test:integration:ephemeral --force-rebuild TC-ACCESS-SCOPES` (run `yarn generate` with the same flags first; keep `--force-rebuild`, the runner reuses stale builds inside its cache window).

## Found and fixed during the phase
- 4.5: a parent rule hid children that have no parent; the runtime metadata check rejected relation key columns and invalidated the whole registry; scoped users without an organization cookie got 400 on writes. All fixed with regression tests.
- Merge `6cd05e2112` brought #12151 seam additions and main; the feature-policy matcher allowlist moved to a capped format, ceiling raised 15 → 17 for the two pure access_scopes resolution files.
- 4.6-seam-adopt: adopted the `not` term, `InterceptorContext.requireFeatures`, `matches`, the layout-mounted `PageAccessProvider` and `GeneratorPlugin.validate`; removed the server page-organization route.

## UI
- Browser coverage from TC-ACCESS-SCOPES-005 (switcher dialog, now on the layout provider). Screenshots deferred to the final gate UI pass.
