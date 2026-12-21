---
pr: 12951
spec: .ai/specs/SPEC-055-2026-02-23-promotions-module.md
---

## Promotions: index on `promotion_usages (order_id)` (#12951)

- **Database migration.** `promotion_usages_order_idx` on `promotion_usages (order_id)`. The order lifecycle subscribers read the usage ledger by order on every `sales.order.confirmed`, `sales.order.revived` and `sales.order.cancelled`; without the index each read scans the whole table.
- The migration is a plain `CREATE INDEX`, which blocks writes to `promotion_usages` while it builds. The table is small for most installations; no action is needed.
