---
kind: upgrade-note
---

## Workflows bulk retry skips PAUSED runs without an attention marker (#9749)

No database migration.

- `POST /api/workflows/instances/bulk-replay` with `action: "retry"` now skips `PAUSED` workflow instances that do not carry an engine `metadata.attention.reason` marker (such as runs waiting on a signal, timer, user task, agent proposal, or sub-workflow) and counts them in `skippedCount` instead of forcing them to `RUNNING`.
- Downstream callers invoking `canApplyBulkReplay('retry', status, outcome, metadata)` directly must pass `metadata` (with `attention`) for a parked `PAUSED` instance to remain retryable.
- Runs already left `RUNNING` at a wait step from prior releases are not automatically repaired; cancel and restart them.

## Business rules PUT rejects one-sided effective-window inversions (#10409)

No database migration.

- `PUT /api/business_rules/rules` now returns `400` (`Validation failed: effectiveTo: …`) when a partial update setting only `effectiveFrom` or only `effectiveTo` would leave the merged effective window with `effectiveTo <= effectiveFrom`.
- API clients sending a single effective date should keep the merged window ordered, clear the opposing bound with `null`, or send both `effectiveFrom` and `effectiveTo` together.
- Rules already stored with an inverted window are not modified and remain editable when neither effective date is included in the payload.
