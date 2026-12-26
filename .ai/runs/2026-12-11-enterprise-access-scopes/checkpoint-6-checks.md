# Checkpoint 6 — Phase 7 (Steps 7.1–7.4, seam adoptions and fixes)

**Run at:** 2026-12-11T22:37:31Z · **Head:** 770f74e101 · **Runner:** local (no compose app container); integration in the ephemeral environment
**Env:** OM_ENABLE_ENTERPRISE_MODULES=true, OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true, OM_ENABLE_ENTERPRISE_MODULES_SSO=true, OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1

| Check | Result |
|---|---|
| yarn generate / build:packages / enterprise tsc / eslint | ✅ |
| packages/enterprise jest (full) | ✅ 7573 passed, 184 skipped |
| packages/core src/__tests__ | ✅ 834 passed, 7 skipped |
| Integration TC-ACCESS-SCOPES-001..017 (ephemeral, --force-rebuild --no-reuse-env) | ✅ 34 passed, 1 skipped (rate-limit case runs only with OM_TEST_RATE_LIMIT_MODE=enabled; unit-tested) |

## Found and fixed during the phase
- OSS #12151 batches 3–5 added and adopted: field-hook `governs` skip, provider error codes, ACL feature catalog providers, `removeInputKeys`, async `stripUnchangedFields`, action-log redactors, replaceable masked-value/field-lock renderers.
- Masked numeric field posted back as its mask got a zod 400 — fixed via `stripUnchangedFields`.
- Audit CSV export was refused while fields were unreadable — now masked by an action-log redactor (fail closed).
- 7.4-fix: derived fields reported as editable; `_access.fields` only snake_case (masked list cells never rendered masked); reveal answered 403 instead of 404 outside the caller's read companies.

## UI
- Screenshots in `checkpoint-6-artifacts/`: field policies page, policy dialog with mask preview, deal reveal dialog, checker field layer. Browser coverage in TC-ACCESS-SCOPES-017 (reveal on a masked list value, policy dialog).
