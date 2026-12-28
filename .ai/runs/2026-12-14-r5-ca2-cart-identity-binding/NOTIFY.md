# Notify — 2026-12-14-r5-ca2-cart-identity-binding

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-14T15:24:16Z — run started
- Brief: step CA2 of the eComm Release 5 re-landing — an identified basket answers on every `/api/cart/current/*` route, and as the merge `sourceToken`, only to its own buyer's customer session (D-R5-21).
- External skill URLs: none
- Prerequisites verified on origin/main (`cdd9407c10`): `extendOnly` in commands/lock.ts and lib/sessionBinding.ts (CA1 #12389); `assertCartTokenHashUnchanged` in lib/token.ts and the in-lock `sourceToken` hash re-check in commands/merge.ts (CA0 #10008); `resolveCurrentCart`, `getCustomerAuthFromRequest`, `isModuleEnabled`/`hasEnabledModulesRegistry`.
- Open PRs overlapping textually, not taken over: #9582 (customerAuth.ts), #10806 (merge.ts), #12321 (cart locales and core copies).
- Decision: D-R5-21 is recorded as an Emergency Security Exception with `waiver_by: pending` (RL-17 still open). Step 3.1 (named signer) stays `todo`, so the PR stays a draft after the gate and review.
- Decision: branch prefix `fix/` (corrective security work, as CA0 and CA0b).

## 2026-12-14T15:39:26Z — checkpoint 1
- Steps 1.1–1.5 done (`9481cb0b30`..`8efe876ef4`); cart unit, typecheck, 8 real-PG suites, core compat + customer_accounts suites, module coupling and i18n checks pass.
- Decision: the session read lives in one helper (`lib/customerSession.ts`, module guard + dynamic import), so `currentCartRoute.ts` and `merge.ts` never reference customer_accounts.
- Decision: `cart.merge` resolves the requester's session once before the cart locks, unconditionally, so no session I/O runs under the locks.
- Decision: the optional real-PG case is added (the CA0b harness forces the race with `holdCartLock` in a few lines); it needed `import '../merge'` to register the command on the harness bus.
- Size: +105 code / +729 test lines.

## 2026-12-14T16:00:00Z — subagent delegation
- Independent read-only review (general-purpose subagent applying `om-code-review` + repo checklists) started over the working-tree diff while the ephemeral Playwright environment builds; the main session keeps the PR lock and applies any fixes.

## 2026-12-14T16:45:00Z — review findings and local Playwright run
- Independent review: 1 blocker (waiver pending, RL-17, owner action), 1 major declined (second session read is mandated by spec §8.4 and the brief), 1 minor fixed in 4.1-review-fix (identity re-checks on the cart.get yield path, merge target and undo survivor under the locks), 1 nit declined (next/server.js is on the card's Must keep list). Disposition table in PLAN.md.
- Managed ephemeral run (`yarn mercato test:integration`, filter BIND + STORE-01, R1-12, R13-01, ERR-01, CONC-01-05): every named regression suite passed; TC-CART-BIND-01 and 02 passed; BIND-03 failed because trigger 2 fires only on a buyer-digest change and a group-less buyer's digest equals an anonymous one (pre-existing; recorded in spec rev 10.11). The suite now uses a grouped buyer. BIND-05/06 did not run (serial mode after the failure).
- Environment: Playwright config loading takes ~10 min under the shared machine's load; the kept app stopped when the runner exited, so the fixed BIND spec is re-run in a fresh ephemeral run on the final head.

## 2026-12-14T17:29:16Z — final gate
- Head `cc1713f6b8`: Playwright 19/19 (TC-CART-BIND-01/02/03/05/06 plus STORE-01, R1-12, R13-01, ERR-01, CONC-01-05) on a fresh managed ephemeral app; cart unit 646, cart real-PG 8 suites / 41 tests, core 38,598 tests (3 `pl_PL`-locale failures in untouched staff/warranty_claims suites, which pass under `en_US`), root typecheck 114/114, module coupling, i18n, fragment check.
- Not run locally: whole-monorepo `yarn test` (shared machine; cart and core, the only packages with source changes, ran in full). CI skips most jobs on a draft.
- Review verdict posted as review 6335872740: changes requested only by the pending waiver.

## 2026-12-14T17:29:16Z — run end (blocked on owner decision)
- PR https://github.com/open-mercato/open-mercato/pull/12567 stays a draft with `Status: in-progress`: Step 3.1 waits for RL-17 (named core-team `waiver_by`). Labels: review, bug, security, needs-qa, priority-high, risk-high. Lock released after this commit; worktree removed. Resume with `om-auto-continue-pr-loop 12567`.

## 2026-12-15T08:20:57Z — om-auto-continue-pr-loop resume
- Resumed by: @adeptofvoltron (claim run `om-acprl-eb1c93a2-2f0c-4996-b728-53aad53284ae`, lock `refs/om-locks/pr-12567`)
- Resume point: 3.1 (source: HANDOFF.md and the Tasks table agree)
- PR head SHA: 244203b5b3

## 2026-12-15T08:24:04Z — decision: RL-17 closed
- The owner named the waiver signer: `adeptofvoltron` (core team). Their own acknowledgement is on the PR ([comment](https://github.com/open-mercato/open-mercato/pull/12567#issuecomment-7728440962)). No agent posted it.
- Step 3.1 landed in `8cd093dda5`: `waiver_by: adeptofvoltron` in the record, the acknowledgement link, and the spec changelog says granted.
- Decision: `origin/main` is not merged in. The skill does not require a current branch, GitHub reports `MERGEABLE`, and CI tests the merge ref.
- Docs-only gate: the upgrade-notes fragment check and `git diff --check` pass (`final-gate-checks.md`).

## 2026-12-15T08:24:04Z — run end (complete)
- Every Tasks row is done. The PR body says `Status: complete`, and the PR is flipped to ready-for-review, which starts the full CI for the first time.
- Labels: review, bug, security, needs-qa, priority-high, risk-high (partner-request left alone). PR https://github.com/open-mercato/open-mercato/pull/12567
