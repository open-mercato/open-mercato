# Handoff — 2026-12-14-r5-ca2-cart-identity-binding

**Last updated:** 2026-12-15T08:24:04Z
**Branch:** fix/r5-ca2-cart-identity-binding
**PR:** https://github.com/open-mercato/open-mercato/pull/12567 (ready for review, `Status: complete`)
**Current phase/step:** complete. Every Tasks row is done.
**Last commit:** 8cd093dda5 — docs(cart): name the core-team waiver signer for the identified-cart exception (plus this handoff)

## What just happened
- RL-17 closed: core-team member `adeptofvoltron` granted the Emergency Security Exception and acknowledged it on the PR ([comment](https://github.com/open-mercato/open-mercato/pull/12567#issuecomment-7728440962)). Step 3.1 records the signer in `upgrade-notes/security-exceptions/2026-12-14-cart-identified-basket-session.md` and the spec rev 10.11 changelog.
- Docs-only gate for the delta passed (`final-gate-checks.md`, section "Resume 2026-12-15"). The code gate on `cc1713f6b8` stands: Playwright 19/19, cart unit and real-PG suites, core, typecheck.
- The PR left draft, so GitHub CI runs the full suite for the first time.

## Next concrete action
- Human code review, then manual QA (`needs-qa`; QA steps are in the PR body). Required CI still gates the merge.
- If CI goes red on code, resume with `om-auto-continue-pr-loop 12567` or `om-auto-fix-pr 12567`.

## Blockers / open questions
- None for this PR.
- Follow-up (not blocking): trigger 2 fires only on a buyer-digest change, so a buyer with no group, price kind or overlay of their own does not identify a guest cart via `GET /current` (pre-existing; spec rev 10.11).
- `PATCH /current` (spec §10, BIND-01) exists neither on main nor in the reference; no card owns it (plan §7.6).

## Environment caveats
- Dev runtime runnable: yes, via `yarn mercato test:integration` (managed ephemeral). Loading the Playwright config takes ~10 min on the shared machine, and `npx playwright` hangs here (use `yarn playwright`).
- The local core suite has 3 locale-dependent failures under `pl_PL` (staff, warranty_claims) that pass with `LANG=en_US.UTF-8`.
- The branch is 62 commits behind `origin/main` and merges cleanly; it was not merged in.

## Worktree
- Path: /home/bernard/workspace/OpenMercatoTest/.ai/tmp/om-auto-continue-pr-loop/pr-12567-20261215-092114
- Created this run: yes (removed at run end; the branch holds everything)
