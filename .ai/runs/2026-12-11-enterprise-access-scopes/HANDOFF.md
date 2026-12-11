# Handoff — 2026-12-11-enterprise-access-scopes

**Last updated:** 2026-12-11T22:37:31Z
**Branch:** feat/enterprise-access-scopes-impl (base feat/record-access-extension-seams, PR #12151)
**PR:** https://github.com/open-mercato/open-mercato/pull/12281
**Current phase/step:** Phase 8 Step 8.1
**Last commit:** 770f74e101 — docs(access_scopes): record step commit SHAs in the run plan

## What just happened
- Phase 7 done (7.1–7.4 plus seam adoptions and 7.4 fixes); checkpoint 6 green; integration 34 passed, 1 opt-in skip.

## Next concrete action
- Dispatch Step 8.1 (documentation), then the final gate.

## Blockers / open questions
- #12151 candidates: CRUD JSON export includes `_access` as a column; `createRecordReadGuard` does not apply company scope (custom routes must check).
- Enterprise: undo of an owner change through an entity command does not restore removed shares; role deletion leaves role-grantee shares; cached child detail views not flushed on share change.
- Enterprise: one parent binding per entity — multi-parent/polymorphic parents needed before binding sales documents (5.5).
- Enterprise: fixture product binding has no broad grant; widget group subtitles use English metadata `description` (may need OSS `descriptionKey`).
- Enterprise: create checked on owner columns only (team/subordinate terms on created rows not evaluated).
- CLI (OSS): ephemeral integration build cache keys omit module flags; OSS reindexer assumes `id` column.
- Phase 7 field projection hangs its `after` on `createDeclaredRouteMatcher`.
- Review notes: role grants with null orgs not reach-checked; hand-filtered RLS inventory lines; `access_scope_grants` exempt in privacy.ts; SSO prune invalidates cache before commit; `via` value writes and undo not intercepted; SCIM integration test activates SSO config via DB (live OIDC discovery unreachable).

## Environment caveats
- Dev runtime: not started; integration uses the ephemeral env
- Database/migration state: migrations generated, never applied locally

## Worktree
- Path: .ai/tmp/om-auto-create-pr-loop/enterprise-access-scopes-impl
- Created this run: yes (plus .ai/tmp/om-auto-create-pr-loop/seams-defer for #12151 fixes)
