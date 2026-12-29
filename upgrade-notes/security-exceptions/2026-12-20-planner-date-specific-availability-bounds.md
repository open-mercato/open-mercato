---
pr: 13240
surface: "POST /api/planner/availability-date-specific (STABLE §7) and plannerAvailabilityDateSpecificReplaceSchema (FROZEN §1)"
classification: STABLE
waiver_by: "@kmrosiek"
spec: .ai/specs/2026-11-10-planner-availability-window-validation.md
---

## Planner date-specific availability batch bounds (2026-12-20)

Accepting unbounded `dates[]` and `windows[]` arrays in `POST /api/planner/availability-date-specific` and `planner.availability.date-specific.replace` allows an authenticated caller with availability write access to expand `dates × windows` into tens of thousands of `PlannerAvailabilityRule` inserts inside a single database transaction (CWE-770, #13227). A deprecation bridge that keeps accepting unbounded inputs would leave this resource-exhaustion vector exploitable throughout the deprecation window.

The schema and command now reject requests exceeding 366 dates, 24 windows per day, or 1,500 generated rules with HTTP `400` (`planner.availability.errors.dateSpecificReplacementLimit`) before protected-date lookups, snapshot reads, or writes. Clients split larger replacements into smaller date batches while keeping all windows for a date together. Operators can monitor access logs for new `400` responses; no database or configuration migration is required.

Deprecation steps 1–3 were waived by `@kmrosiek` on 2026-12-21 under the Emergency Security Exception. See the [upgrade note](../unreleased/2026-12-20-planner-date-specific-availability-bounds.md) and [compatibility rationale](../../.ai/specs/2026-11-10-planner-availability-window-validation.md#migration--backward-compatibility).
