# Handoff — 2026-12-11-enterprise-access-scopes

**Last updated:** 2026-12-12T04:21:31Z
**Branch:** feat/enterprise-access-scopes-impl (base feat/record-access-extension-seams, PR #12151)
**PR:** https://github.com/open-mercato/open-mercato/pull/12281
**Current phase/step:** complete — every Tasks row done
**Status:** complete; PR ready for review, merge blocked on #12151

## What just happened
- Final gate green; OSS seam gaps found by the integration run fixed in #12151 and merged; review approved after 8.3 and 8.4 fixes.

## Next concrete action
- After #12151 merges: retarget #12281 to `main`, merge main in, rerun `TC-ACCESS-SCOPES`, then lift `blocked`.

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
