# Checkpoint 1 — Phase 2 (Steps 2.1–2.5)

**Run at:** 2026-12-11T09:48:56Z · **Head:** 67141cc1b4 · **Runner:** local (no compose app container)
**Env:** OM_ENABLE_ENTERPRISE_MODULES=true, OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true, OM_ENABLE_ENTERPRISE_MODULES_SSO=true

| Check | Result |
|---|---|
| yarn generate | ✅ |
| yarn build:packages | ✅ |
| yarn typecheck (82 tasks) | ✅ |
| packages/enterprise jest (all) | ✅ 6905 passed, 184 skipped |
| packages/core auth + directory jest | ✅ after 2.5-review-fix (ACL catalog i18n) |
| packages/core src/__tests__ (repo-wide coverage) | ✅ 427 passed after 2.5-review-fix (sort comparators, feature-policy allowlist for pure resolution files, privacy.ts) |
| packages/shared src/lib/access jest | ✅ 80 passed |
| i18n:check-sync / check-usage | ✅ / advisory only |

## Findings fixed during the checkpoint
- 2.4-seam-fix: #12151 `367fbc8859` lets `resolveEffectiveOrganization` return `null`; the override now defers for principals without grants (inert by data).
- 2.5-review-fix: cross-cutting coverage tests and the ACL feature catalog.

## UI / integration
- Skipped: Phase 2 touched no UI. Integration scenarios for Phase 2 ship in Step 3.5 together with the grants API they need for fixtures.
