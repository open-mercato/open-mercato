# Handoff — 2026-12-11-enterprise-access-scopes

**Last updated:** 2026-12-11T11:00:59Z
**Branch:** feat/enterprise-access-scopes-impl (base feat/record-access-extension-seams, PR #12151)
**PR:** https://github.com/open-mercato/open-mercato/pull/12281
**Current phase/step:** Phase 4 Step 4.1
**Last commit:** 86297eeec9 — test(access_scopes): integration tests for company scope and grants

## What just happened
- Phase 3 done (3.1–3.5 + 3.1-review-fix); checkpoint 2 green; integration 5/5.

## Next concrete action
- Dispatch Step 4.1 (dimensions, restriction and parent bindings, admin dimensions).

## Blockers / open questions
- #12151 follow-ups in NOTIFY.md: generator plugin validate hook; mid-pattern wildcard features (optional).
- #12151 follow-up: PageAccessProvider not mounted by the layout and page requireFeatures not on the client (switcher resolves server-side via route manifest).
- Review notes: role grants with null orgs are not reach-checked (inherit role orgs); scopeDraft feature matching routes via an allowlisted file; hand-filtered RLS inventory line (2.1); access_scope_grants exempt in privacy.ts (reviewer may want user-subject grants claimed); SSO prune invalidates cache before commit.

## Environment caveats
- Dev runtime runnable: not started yet
- Browser / UI checks: none needed in Phase 2
- Database/migration state: migrations generated, never applied locally

## Worktree
- Path: .ai/tmp/om-auto-create-pr-loop/enterprise-access-scopes-impl
- Created this run: yes (plus .ai/tmp/om-auto-create-pr-loop/seams-defer for #12151 fixes)
