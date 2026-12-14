# Handoff — 2026-12-14-r5-ca2-cart-identity-binding

**Last updated:** 2026-12-14T17:29:16Z
**Branch:** fix/r5-ca2-cart-identity-binding
**PR:** https://github.com/open-mercato/open-mercato/pull/12567 (draft, `Status: in-progress`)
**Current phase/step:** Phase 3 Step 3.1 (owner action)
**Last commit:** cc1713f6b8 — fix(cart): re-check the cart owner on every row the read and merge commands see (plus the final-gate record)

## What just happened
- Every implementation Step and the review fix landed; the final gate passed (`final-gate-checks.md`), including TC-CART-BIND-01/02/03/05/06 and the five named cart Playwright suites, 19/19, on a managed ephemeral app built from `cc1713f6b8`.
- `om-auto-review-pr` pass: an independent `om-code-review` review, one minor fixed (4.1-review-fix), one major and one nit declined with reasons, and the waiver blocker left to the owner. The verdict is posted as review 6335872740.

## Next concrete action
- Step 3.1: once a core-team member (`.github/core-team.json`) acknowledges the Emergency Security Exception waiver on #12567, set `waiver_by: <login>` and link the comment in `upgrade-notes/security-exceptions/2026-12-14-cart-identified-basket-session.md`. Commit that as Step 3.1, set `Status: complete` in the PR body, flip the PR to ready, and let CI run (it skips most jobs on a draft). Resume with `om-auto-continue-pr-loop 12567`.

## Blockers / open questions
- RL-17: no named waiver signer yet. This is the only thing between the PR and ready-for-review.
- Follow-up (not blocking): trigger 2 fires only on a buyer-digest change, so a buyer with no group, price kind or overlay of their own does not identify a guest cart via `GET /current` (pre-existing; spec rev 10.11).
- `PATCH /current` (spec §10, BIND-01) exists neither on main nor in the reference; no card owns it (plan §7.6).

## Environment caveats
- Dev runtime runnable: yes, via `yarn mercato test:integration` (managed ephemeral). Loading the Playwright config takes ~10 min on this shared machine, and `npx playwright` hangs here (use `yarn playwright`).
- Browser / UI checks: no UI in this step.
- Database/migration state: no migration in this step.
- The local core suite has 3 locale-dependent failures under `pl_PL` (staff, warranty_claims) that pass with `LANG=en_US.UTF-8`.

## Worktree
- Path: /home/bernard/workspace/OpenMercatoTest/.ai/tmp/om-auto-create-pr-loop/r5-ca2-cart-identity-binding-20261214-161623
- Created this run: yes (removed at run end; the branch holds everything)
