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

## 2026-12-14T16:55:00Z — subagent delegation: independent review
- One read-only general-purpose subagent reviewed the diff at fd5a59cd55 against om-code-review and the review checklist, without the main session's conclusions. Result: 1 major, 5 minor, 6 nits. Posted as the `om-auto-review-pr` review comment on #12564.

## 2026-12-14T17:25:00Z — review fixes and decisions
- Fixed in 5.1-review-fix (ee17ce4499): batched ordered row locks; `generated_code_claimed` only for a voucher another live use holds; code cache repaired on redelivery.
- Fixed in 5.2-review-fix (7ae8a87b61): a 404 from the re-cancel is acknowledged; revival docblock narrowed; nits.
- Not changed, spec-mandated, needs an owner decision: the fence supersedes a refusal on any status change, including live→live (SPEC-055 "Fence", Must keep 9b4fbf6aa8, RC6), leaving the order live without a notification; a transient non-409 error notifies "not cancelled" before a retry may succeed (spec: notify then rethrow).
- Sales gap for the coordinator: the undo of a delete re-emits `sales.order.confirmed` only for a restored `confirmed` order; a restored order in another live status keeps its usage reverted.
- Gate run 1 (fd5a59cd55): all commands green except `yarn test` — `@open-mercato/cli` module-facts BC guard CPU budget (113.9 s vs 90 s at load average ~12); turbo stopped after it. Gate run 2 on 7ae8a87b61 with `--continue`.

## 2026-12-14T17:12:45Z — final gate
- Gate run 2 on 7ae8a87b61: all `validation.commands` pass except four environment-only `yarn test` tasks (see final-gate-checks.md); promotions Playwright 49/49 on a fresh ephemeral env; real-Postgres 25/25.
