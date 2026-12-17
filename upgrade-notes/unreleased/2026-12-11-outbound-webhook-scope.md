---
pr: 9524
spec: .ai/specs/implemented/SPEC-057-2026-03-04-webhooks-module.md
---

## Outbound webhooks from custom or tenant-wide producers (#9524)

For a custom producer that needs to reach an organization’s webhook subscriptions, pass the tenant and organization from the record loaded by the server, or from the authorized operation, in the third argument to the event emitter. Keep the existing event ID and payload. For example, use `emitOrderEvent(id, payload, { tenantId: order.tenantId, organizationId: order.organizationId })` after the order write commits.

Operators should compare their active wildcard subscriptions with their custom event producers, verify delivery for the intended organization, and verify that another organization and tenant receive no delivery. The outbound dispatcher logs scoped payloads that arrive without a trusted tenant. Route any intentionally tenant-wide producer or producer with an unknown audience to the event owner before enabling fan-out. [Producer inventory and owner decisions](../../.ai/specs/implemented/SPEC-057-2026-03-04-webhooks-module.md#wildcard-producer-compatibility)

### Consumers of notifications.read

Before deploying, inventory each tenant’s active subscriptions matching `notifications.read`, including `notifications.*`, `*` and matching prefix patterns. Check with each endpoint owner whether they rely on single or bulk reads of notifications without an organization. Those reads previously reached matching subscriptions across the tenant. This version withholds them from outbound webhooks. A read with a persisted organization reaches only matching subscriptions in that organization, even when the recipient can access several organizations.

For clients showing the recipient’s current read state, switch to the recipient’s authenticated `GET /api/notifications?status=read` and reconcile by notification ID. This list cannot reconstruct every historical transition. Keep upgrades on hold for clients requiring an external event stream for organization-less reads until the Notifications owner confirms the audience and a maintainer accepts the migration plan. The [Notifications policy](../../.ai/specs/implemented/SPEC-003-2026-01-23-notifications-module.md#read-event-audience) gives personal reads no external webhook audience. Do not assign an arbitrary organization or replay these events tenant-wide.

### Queued events during upgrade

1. Stop the app and other producers. Keep the old-version events workers running until the `events` queue drains. Check `yarn mercato queue status events` for zero waiting and active jobs. For BullMQ, also confirm in the queue backend that no delayed retries remain.
2. Stop the drained workers, then deploy all app and worker processes on the new version together. Mixed-version workers are unsupported because older workers drop the scope marker. For rollback, repeat the same sequence, draining with the new workers before switching all processes back.

If an unmarked legacy job with only a tenant ID remains, the new worker withholds outbound webhook dispatch and logs a warning with the event ID and job ID. Other subscribers still receive the event with its original tenant. Use those IDs to reconcile withheld deliveries with the owning module and, if needed, have it re-emit the event with verified scope.
