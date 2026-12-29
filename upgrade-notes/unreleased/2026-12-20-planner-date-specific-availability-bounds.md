---
pr: 13240
spec: .ai/specs/2026-11-10-planner-availability-window-validation.md
---

## Planner date-specific availability batch bounds (#13240)

`POST /api/planner/availability-date-specific` and the `planner.availability.date-specific.replace` command now enforce input and fan-out caps:

- At most **366** entries in `dates` (`PLANNER_DATE_SPECIFIC_MAX_DATES`).
- At most **24** entries in `windows` per day (`PLANNER_DATE_SPECIFIC_MAX_WINDOWS`), enforced at schema validation for both availability and unavailability requests.
- At most **1,500** generated rules per replacement (`PLANNER_DATE_SPECIFIC_MAX_RULES`), allowing up to a full leap year with four windows per day (`366 × 4 = 1,464`) in a single request.

Requests exceeding any limit now return HTTP `400` with the translated `planner.availability.errors.dateSpecificReplacementLimit` message before protected-date lookups, snapshot reads, or database writes. URLs, HTTP methods, and response envelopes are unchanged.

**Clients.** Split larger date-specific availability replacements into smaller date batches (at most 366 dates, 24 windows per day, and 1,500 generated rules per request), keeping all windows for a given date in the same batch. Previously logged oversized replacements will also fail on redo; existing saved rules remain readable and undoable.

**Operators.** Review access logs for new `400` responses on `POST /api/planner/availability-date-specific` after upgrading and update any affected integrations. No database migration or configuration change is required.

Deprecation steps 1–3 were waived by `@kmrosiek` on 2026-12-21 under the Emergency Security Exception. See the [security exception record](../security-exceptions/2026-12-20-planner-date-specific-availability-bounds.md) and [compatibility rationale](../../.ai/specs/2026-11-10-planner-availability-window-validation.md#migration--backward-compatibility).
