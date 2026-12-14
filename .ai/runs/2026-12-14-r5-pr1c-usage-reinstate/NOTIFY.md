# Notify — 2026-12-14-r5-pr1c-usage-reinstate

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-14T15:25:00Z — run started
- Brief: step PR1c of the eComm Release 5 re-landing plan — reinstate reverted promotion and code usage when a cancelled order is revived; re-cancel and notify when a cap or budget refuses it.
- External skill URLs: none
- Decision: RL-16 (plan §7.3, 2026-12-14) applied — every 409 from the system re-cancel counts as "sales refuses" (notify "not cancelled", no rethrow); a notification that fails after a committed re-cancel is reported, not rethrown.
- Decision: label `priority-high` (RR5 window opened by PR1b #12387).

## 2026-12-14T16:35:00Z — decision: pre-check widened (D8)
- The real-Postgres case "a revert still running when the undo lands makes the reinstate wait" failed against the prompt's pre-check ("no reverted usage → return before the lock"): the in-flight revert has not committed `reverted_at`, so the revival returned early and the usage stayed reverted on a live order.
- Fix (in Step 3.1, with the proof that exposed it): the pre-check returns only when the order has no `PromotionUsage`/`CodeUsage` row at all; orders without promotions still skip the lock. SPEC-055's sentence is amended with a dated line in Step 4.1.

## 2026-12-14T15:42:04Z — checkpoint 1
- Steps 1.1–3.1 (48c5a88a83..9522738d1c) verified: promotions typecheck + 527 unit tests, 25 real-Postgres tests, compat/registry/i18n checks green. UI checks skipped (no UI touched).
