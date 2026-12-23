# Notify — 2026-12-22-r5-ch2b-delivery-selection

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-22T14:57:00Z — run started
- Brief: Step CH2b of the eComm Release 5 re-landing plan — delivery selection with server-priced quoted totals and delivery promotions, gateway payment methods and POST /payment, §5.2 invalidation.
- External skill URLs: none
- Owner decisions applied: D-CH2b-1 = A (RL-69), D-CH2b-2 = A (RL-70).
- Prerequisites verified on origin/main cd20585870.

## 2026-12-22T15:10:24Z — checkpoint 1
- Steps 1.1–1.5 done; checkout + cart jest and typecheck green (checkpoint-1-checks.md).
- Decision: `costGross` is derived by `sales` even without the cart pricing input (part said `costGross = cost`); logged in PLAN.md.

## 2026-12-22T16:57:39Z — final gate + review
- Final gate: pass, except pre-existing locale/CPU-cap test failures (final-gate-checks.md). build:app needed OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384.
- om-auto-review-pr: APPROVED as a comment, 3 nits, 0 autofix iterations.

## 2026-12-22T16:57:39Z — run end
- PR #14020 marked ready: https://github.com/open-mercato/open-mercato/pull/14020
