# Notify — 2026-12-22-r5-as2b-thread-actions

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-22T10:55:00Z — run started
- Brief: Step AS2b of the eComm Release 5 re-landing plan — staff thread detail, join, leave, assign and messages (wave 8, tracker #13851).
- External skill URLs: none
- Owner decisions: RL-66 = B (Team member label), RL-67 = B (staff open assigns the opener).

## 2026-12-22T10:55:00Z — decision
- RL-67: `openThreadCommand` never returns an existing thread on main (409 thread_already_open), so only the create path sets the assignee. Logged as difference 17 in PLAN.md.
