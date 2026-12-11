# Handoff — 2026-12-11-enterprise-access-scopes

**Last updated:** 2026-12-11T16:45:21Z
**Branch:** feat/enterprise-access-scopes-impl (base feat/record-access-extension-seams, PR #12151)
**PR:** https://github.com/open-mercato/open-mercato/pull/12281
**Current phase/step:** Phase 6 Step 6.1
**Last commit:** fb0d81a28c — docs(runs): correct step 5.6 SHA in plan (code: 9a7fe9d6b6 test(access_scopes): integration tests for relationship rules and hierarchy)

## What just happened
- Phase 5 done (5.1–5.6 + 5.4-seam-adopt); #12151 follow-up seams merged (accessTerms, code, page title); checkpoint 4 green; integration 16/16.

## Next concrete action
- Dispatch Step 6.1 (record shares: entity, commands, API, share terms). 5.1 left a shares placeholder in the relationship OR-group.

## Blockers / open questions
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
