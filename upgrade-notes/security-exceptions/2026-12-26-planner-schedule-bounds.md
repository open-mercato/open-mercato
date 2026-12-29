---
surface: "Planner rule and weekly write schemas (§1) and planner availability routes (§7)"
classification: STABLE
pr: 14413
spec: .ai/specs/2026-11-10-planner-availability-window-validation.md
---

## Planner schedule size limits (2026-12-26)

The weekly replacement command creates one database row per window in a single transaction. Combining adjacent hours cannot bound a schedule of disjoint windows. Taking multiple batches in that transaction still leaves the total number of rows and emitted events unbounded. Sending the batches as separate replacements loses all but the last batch.

On reads, Planner parses the recurrence text, indexes the exclusions and looks back by the duration to find overlapping starts. Limiting only the returned windows would leave the work for excluded starts uncapped. Existing rows also reach this path without passing through the write schemas. The same protections therefore apply to stored rules. The [upgrade note](../unreleased/2026-12-26-planner-schedule-bounds.md) describes how clients and operators can migrate schedules.

The requested exception covers a maximum of 168 windows per weekly replacement, 512 characters per recurrence rule, 366 days per occurrence, 1,000 exclusions per rule and 5,000 candidate starts per rule expansion. The expansion limit counts candidates before applying exclusions.

Named core-team approval of the exception is pending.
