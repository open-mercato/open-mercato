# Handoff — 2026-12-11-enterprise-access-scopes

**Last updated:** 2026-12-13T13:06:30Z
**Branch:** feat/enterprise-access-scopes-impl (base `main`; #12151 merged)
**PR:** https://github.com/open-mercato/open-mercato/pull/12281
**Current phase/step:** complete — every Tasks row done
**Status:** complete; `origin/main` merged (step 9.1-main-merge), gate green, PR ready for human QA and review

## What just happened
- #12151 squash-merged into `main`; `origin/main` merged in with a merge commit (`1538b991cd`). All seven seam fixes are on `main`. Gate re-run green, including TC-ACCESS-SCOPES (35 passed, 1 gated skip).

## Next concrete action
- Human QA and review of #12281 (base `main`).

## Follow-ups (enterprise)
- Undo of an owner change does not restore removed shares; role deletion leaves role-grantee shares; cached child detail views not flushed on share change.
- One parent binding per entity; SSO prunes but does not write grants; denial audit event once firing points are defined.
- `getEffectiveFeatures` omits user-grant features; redactor masking depends on page composition; undo re-notifies.
- Readable-list modes scan all matching rows (batches of 500); pruner timing on remove/re-add of a role across saves.

## Follow-ups (OSS, outside this PR)
- Owner-policy relation lookups keep `omitAutomaticTenantOrgScope` and would 500 if ever governed.
- System-actor Visit writes still get the retryable 503 (no user for availability permission checks).
- TC-CRM-7700 DT-03/06 and TC-AUTH-8678 fail independent of access_scopes.

## Environment caveats
- Migrations generated, applied only in the ephemeral integration DB; never applied locally.

## Worktree
- Removed at run end (enterprise-access-scopes-impl and seams-defer); both branches pushed.
