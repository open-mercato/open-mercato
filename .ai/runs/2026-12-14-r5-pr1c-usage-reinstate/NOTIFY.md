# Notify — 2026-12-14-r5-pr1c-usage-reinstate

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-14T15:25:00Z — run started
- Brief: step PR1c of the eComm Release 5 re-landing plan — reinstate reverted promotion and code usage when a cancelled order is revived; re-cancel and notify when a cap or budget refuses it.
- External skill URLs: none
- Decision: RL-16 (plan §7.3, 2026-12-14) applied — every 409 from the system re-cancel counts as "sales refuses" (notify "not cancelled", no rethrow); a notification that fails after a committed re-cancel is reported, not rethrown.
- Decision: label `priority-high` (RR5 window opened by PR1b #12387).
