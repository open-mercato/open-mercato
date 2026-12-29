---
kind: compatibility-record
---

## Workflow example event IDs (2026-12-11)

PR #11237 moves the nine shipped demo event IDs into the workflows namespace. Versions 0.10.0 and 0.10.1 shipped the old IDs in example definitions. At the time of review, the old catalog declarations existed only on unreleased branches. Sales takes ownership of its three approval event declarations and preserves their IDs.

The data migration updates matching Sales Pipeline v1 seed activities. Operators must update affected saved copies and subscriptions. See the [event mapping and migration steps](../unreleased/2026-12-11-workflow-example-event-ids.md) and the [workflow event emission spec](../../.ai/specs/2026-11-20-workflow-event-emission-scope.md).
