---
pr: 9602
---

## Preserve delivery during shipment cancellation (#9602)

No database migration or configuration changes are required.

- Webhook, tracking-refresh, and user-cancellation updates now decide and write under the same PostgreSQL row lock, so concurrent updates for one shipment cannot regress it.
- A user cancel (`POST /api/shipping-carriers/cancel`) rechecks the current status after the carrier call returns. If a delivery or another non-cancellable status committed meanwhile, cancellation returns the existing `422` refusal, preserves that status, and emits no cancelled event.
- The carrier call runs outside the transaction; an external cancellation already accepted by the carrier cannot be rolled back when a newer local status wins.
