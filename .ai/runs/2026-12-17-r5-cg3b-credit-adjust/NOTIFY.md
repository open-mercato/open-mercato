# Notify — 2026-12-17-r5-cg3b-credit-adjust

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T09:47:06Z — run started
- Brief: Release 5 re-landing step CG3b — undoable `customer_groups.credit.adjust` command and `POST …/credit-accounts/:id/adjust` route with a signed MoneyInput amount; ledger entry and audit log commit together; undo appends the inverse entry. Fixes #8820. Part of #12949.
- External skill URLs: none
- No open owner decisions. CG7 runs in parallel in the same module (validators, locales, spec changelog); CG3b merges first and keeps TC-CGRP-033.

## 2026-12-17T11:10:00Z — checkpoint 1
- Steps 1.1–2.2 done; targeted validation green (checkpoint-1-checks.md), including the real-Postgres suite (58 tests) and the core guards (498 tests).
- Decision: the command maps service errors (§9.2) by shape and the route reuses the same mapper as its defensive branch (creditAdjustServiceErrorToHttp).
- Decision: TC-CGRP-033 also covers redo and the undo of the redo through the generic audit-log routes, then posts −50 from exposure 0, so the card's negative-exposure assertion is unchanged.
- Exec note: unit-test type errors (branded Currency in a fixture) found by a scoped tsc over the test files were fixed in the Step 2.1 commit; the package typecheck excludes __tests__.

## 2026-12-17T12:40:06Z — final gate
- validation.commands with --force: all pass except yarn test, whose failures are outside customer_groups and pre-existing (Polish locale, P95 timing, module-facts CPU cap, create-mercato-app harness sandbox).
- Playwright TC-CGRP-033/035/036 pass (ephemeral, 13.1 min).

## 2026-12-17T12:40:56Z — run end
- om-auto-review-pr: nits only (three Low findings), posted as a comment review (self-approval blocked). Labels: review, feature, needs-qa, priority-medium, risk-high. PR marked ready: https://github.com/open-mercato/open-mercato/pull/12952
