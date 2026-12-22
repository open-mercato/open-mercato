# Notify — 2026-12-22-r5-as2b-thread-actions

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-22T10:55:00Z — run started
- Brief: Step AS2b of the eComm Release 5 re-landing plan — staff thread detail, join, leave, assign and messages (wave 8, tracker #13851).
- External skill URLs: none
- Owner decisions: RL-66 = B (Team member label), RL-67 = B (staff open assigns the opener).

## 2026-12-22T10:55:00Z — decision
- RL-67: `openThreadCommand` never returns an existing thread on main (409 thread_already_open), so only the create path sets the assignee. Logged as difference 17 in PLAN.md.

## 2026-12-22T11:45:00Z — checkpoint 1
- Steps 1.1–2.6 verified: assisted-selling tests 395/395, package typecheck, core guard suites 520/520, `yarn generate` without drift. UI pass skipped (API-only).

## 2026-12-22T11:45:00Z — decision
- TC-ASSIST-002's private fixtures moved to `__integration__/helpers.ts` so TC-ASSIST-006/007 reuse them; `deleteConversationRows` now also deletes proposal rows.
- The list route's customer-name lookup moved to `lib/staffRoute.ts` so the detail route reuses it.
