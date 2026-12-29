# Notify — 2026-12-19-r5-ca8-cart-proposal-authoring

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-19T15:20:55Z — run started
- Brief: CA8 of the eComm Release 5 re-landing — cart.proposal.create/.reject, proposal sweep branches, purge FK fix, expire worker independence, real-PG suites (wave-7 part CA8.md).
- External skill URLs: none
- Owner answers: D-CA8-1…4 = A (plan §7.3 RL-57…RL-60).

## 2026-12-19T15:33:40Z — checkpoint 1
- Steps 1.1, 2.1, 2.2, 2.3, 3.1, 3.2 done (042fe50e17 … 0ddfaa60ed). Cart unit suites + cart typecheck pass. UI pass skipped: no UI in this card.
- Decision: author-side reject without a principal is allowed only from a systemActor context of the proposal tenant; resolveProposalAuthor reads live customer-origin lines ordered by lineNumber.

## 2026-12-19T17:17:13Z — final gate
- Full validation.commands gate run with --force: green except pre-existing @open-mercato/cli failures (Polish-locale mercato.test.ts ×2, module-facts.bc-guard CPU cap). build:app needed the 16 GB heap retry.
- Cart real-PG suites 124/124, Playwright TC-CART-SWEEP/ADM/7709 6/6 in an ephemeral env. DS pass skipped: no UI.

## 2026-12-19T17:30:57Z — review and run end
- om-auto-review-pr autofix: 1 major + 6 minors fixed in b3d8ea4aec. Declined: buyer binding inside the command (it belongs to the CA9b route), folding promotion warnings into warnings, the invariant comment. Re-validated: cart jest, typecheck, PostgreSQL suites 21/21.
- PR #13312 https://github.com/open-mercato/open-mercato/pull/13312 marked ready; in-progress lock released.
