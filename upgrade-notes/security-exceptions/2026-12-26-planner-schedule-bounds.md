---
surface: "Planner rule and weekly write schemas (§1) and planner availability routes (§7)"
classification: STABLE
pr: 14413
spec: .ai/specs/2026-11-10-planner-availability-window-validation.md
---

## Planner schedule size limits (2026-12-26)

Keeping an unbounded weekly replacement or recurrence input available through a compatibility bridge would still permit unbounded database work and recurrence expansion. The new limits apply at input validation and when expanding persisted rules. The [upgrade note](../unreleased/2026-12-26-planner-schedule-bounds.md) describes how clients can consolidate schedules and how operators should review stored rules.

The requested exception covers a maximum of 168 windows per weekly replacement, 512 characters per recurrence rule, 366 days per occurrence, 1,000 exclusions per rule and 5,000 candidate starts per rule expansion. The expansion limit counts candidates before applying exclusions.

Named core-team approval of the exception is pending.
