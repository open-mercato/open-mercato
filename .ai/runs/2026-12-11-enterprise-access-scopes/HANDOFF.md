# Handoff — 2026-12-11-enterprise-access-scopes

**Last updated:** 2026-12-11T13:14:08Z
**Branch:** feat/enterprise-access-scopes-impl (base feat/record-access-extension-seams, PR #12151)
**PR:** https://github.com/open-mercato/open-mercato/pull/12281
**Current phase/step:** Phase 5 Step 5.1
**Last commit:** 1445adde32 — refactor(access_scopes): adopt record-access seam additions and drop workarounds

## What just happened
- Phase 4 done (4.1–4.5 + 4.6-seam-adopt); #12151 merged in (`6cd05e2112`); checkpoint 3 green; integration 7/7.

## Next concrete action
- Dispatch Step 5.1 (relationship bindings, visibility policies, relationship terms).

## Blockers / open questions
- #12151 optional: `PageAccessContextValue` carries no page title, so the switcher dialog says "In this area" instead of the area name.
- #12151 follow-up: `GET /api/eudr/product-mappings/suggestions` reads products without an access subject (exempted with reason).
- Enterprise: a stage-only deal update derives `pipeline_id` and skips the restriction check (deal can move to an out-of-scope pipeline) — fix in Phase 5 write rules.
- CLI (OSS): ephemeral integration build cache keys omit module flags.
- Phase 7 field projection hangs its `after` on `createDeclaredRouteMatcher`.
- Review notes: role grants with null orgs not reach-checked; hand-filtered RLS inventory lines; `access_scope_grants` exempt in privacy.ts; SSO prune invalidates cache before commit; `via` value writes and undo not intercepted.

## Environment caveats
- Dev runtime: not started; integration uses the ephemeral env
- Database/migration state: migrations generated, never applied locally

## Worktree
- Path: .ai/tmp/om-auto-create-pr-loop/enterprise-access-scopes-impl
- Created this run: yes (plus .ai/tmp/om-auto-create-pr-loop/seams-defer for #12151 fixes)
