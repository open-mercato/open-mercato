# Expose custom fields on shipment items and payment allocations

**Status:** implemented
**Issue:** #8068
**PR:** #10904

## Problem

`sales_shipment_item` and `sales_payment_allocation` are registered as custom entities in
`sales/ce.ts`, but the nested `items[]` schema on `shipmentCreateSchema` and the nested
`allocations[]` schema on `paymentCreateSchema` never accepted a `customFields` payload, and
`commands/shipments.ts` / `commands/payments.ts` never wrote, snapshotted, or restored child
custom field values — unlike order/quote lines, which already support this via
`replaceOrderLines`/`replaceQuoteLines`.

## Changes

- `data/validators.ts`: `customFields: z.record(z.string(), z.unknown()).optional()` is added to
  the shipment-item and payment-allocation nested object schemas (additive, optional field —
  existing payloads remain valid). Each child entry is also preprocessed through a local
  normalizer (`normalizeChildCustomFieldsInput`) so `customFields` (object or `{key,value}[]`),
  `customValues`, and `cf_*`/`cf:*` keys are all folded into the same `customFields` shape before
  Zod strips unknown keys — matching the normalization the route layer already applies to the
  parent payload, and reached by every caller of these schemas (route or direct command dispatch).
- `commands/shipments.ts` / `commands/payments.ts`: each child's custom fields are written via the
  batched writer (`setRecordCustomFieldsBatch`, see below) right after the child rows are created,
  matching the existing order-line pattern but with one definition lookup and one flush for the
  whole batch instead of one per child. Every lifecycle path that removes a child row (full-replace
  on update, delete, and create-undo) now also purges that child's `CustomFieldValue` rows, scoped
  by tenant the same way `setRecordCustomFields` itself reconciles (its own tenant, or the
  instance-global `NULL` tenant — never another tenant's). `ShipmentSnapshot` gained
  `itemCustomFields` (keyed by item id) and `PaymentAllocationSnapshot` gained `customFields` so
  audit/undo/redo restore child custom fields. Allocation rows get an explicit `id` at creation
  time so restore can recreate them under their original id.
- Parent-order optimistic-lock enforcement (`enforceSalesDocumentOptimisticLock` on create/update/
  delete of shipments and payments) is unchanged — still guards the parent order's aggregate
  version before any child write.

### Scope note — replace semantics, not retained-child identity

Shipment items and payment allocations use a full "replace" write model on update (every update
deletes all existing children and recreates them from the submitted array) — the same model
order/quote lines already use for their bulk `lines[]` replace. This change keeps that model and
matches it exactly: a child's custom fields are written when supplied and left untouched when
omitted, because there is no previous row to retain across a replace — consistent with how
order/quote line custom fields already behave. Introducing identity-preserving partial upserts for
shipment items/allocations (so a retained child's omitted custom fields explicitly preserve its
prior values across an update) would be a separate, larger behavior change beyond custom-field
exposure, and is left as a follow-up if that stronger guarantee is wanted.

### Batched child custom-field writes — `setRecordCustomFieldsBatch`

Writing N children's custom fields by calling `setRecordCustomFields` once per child (the original
shape of this change) cost N definition lookups and N flushes per request — the repository's
request-path gate flagged this as it scales with the submitted children, both here and on the
pre-existing `replaceOrderLines`/`replaceOrderAdjustments` paths. `entities/lib/helpers.ts` now
exports `setRecordCustomFieldsBatch(em, { entityId, organizationId, tenantId, items })`, sharing the
per-record write logic (`buildRecordCustomFieldUpdates`) that `setRecordCustomFields` already used,
but loading definitions and existing rows once for the whole batch and flushing once at the end
(one definition load, one flush, for N children) — a single item still goes through the exact
`setRecordCustomFields` code path (no change to its cost or semantics).

Six call sites in this module were switched to the batched writer — three in `commands/shipments.ts`
(`createShipmentCommand.execute`, `updateShipmentCommand.execute`, `restoreShipmentSnapshot`) and
three in `commands/payments.ts` (`createPaymentCommand.execute`, `updatePaymentCommand.execute`,
`restorePaymentSnapshot`). `replaceOrderLines`/`replaceOrderAdjustments` were not touched — adopting
the batched writer there is tracked separately in #10912 so this PR's diff stays scoped to the two
entities it actually adds custom-field support for.

## Migration & Backward Compatibility

All changes are additive and pass the `BACKWARD_COMPATIBILITY.md` contract-surface checks:

| Surface | Change | Classification |
|---|---|---|
| API request schema (`shipmentCreateSchema.items[]`, `paymentCreateSchema.allocations[]`) | New optional `customFields` field, plus payload normalization for existing supported forms (`customValues`, `cf_*`, `cf:*`) | ✓ ADDITIVE — existing payloads that omit `customFields` continue to validate and behave exactly as before |
| Exported type (`ShipmentSnapshot`) | New optional `itemCustomFields?: Record<string, Record<string, unknown>> \| null` | ✓ ADDITIVE (optional field) |
| Exported type (`PaymentAllocationSnapshot`) | New optional `customFields?: Record<string, unknown> \| null` | ✓ ADDITIVE (optional field) |
| `entities/lib/helpers.ts` exports | New `setRecordCustomFieldsBatch` function plus `SetRecordCustomFieldsBatchEntry`/`SetRecordCustomFieldsBatchOptions` types | ✓ ADDITIVE — new exports only; `setRecordCustomFields` (signature and behavior) is unchanged, and single-item batches route through it unmodified |
| Database schema | None — custom field values are stored in the existing `CustomFieldValue` EAV table under the existing `sales_shipment_item` / `sales_payment_allocation` entity ids | ✓ NO CHANGE |
| Command IDs, event IDs, route URLs | Unchanged | ✓ NO CHANGE |

No deprecation protocol applies — no existing contract is narrowed, renamed, or removed.

## Test Coverage

- **Unit** (`packages/core/src/modules/entities/lib/__tests__/helpers.test.ts`): `setRecordCustomFieldsBatch`'s N-children-in-one-definition-load-and-one-flush behavior, per-child reconciliation isolation, multi-value fields, the single-item fallback to `setRecordCustomFields`, rollback on a mid-batch failure, and both best-effort failure paths (a failing `onChanged` callback and a failing rollback) reporting through `getTelemetryRuntime()?.reportError` instead of being silently swallowed, for both `setRecordCustomFields` and `setRecordCustomFieldsBatch`.
- **Unit** (`packages/core/src/modules/sales/data/__tests__/validators.child-custom-fields.test.ts`): every supported child payload form (`customFields` object, `{key,value}[]`, `customValues`, `cf_*`/`cf:*`, empty array/object/omission, malformed-scalar rejection) for both shipment items and payment allocations.
- **Unit** (`packages/core/src/modules/sales/commands/__tests__/{shipments.item-custom-fields,payments.allocation-custom-fields,payments.restore-custom-fields,payments.affected-orders,payments.tenant-scope,shipments.undo-transactions}.test.ts`): command-level write/snapshot/restore/purge behavior against a mocked `EntityManager`.
- **Persisted integration** (`packages/core/src/modules/sales/commands/__tests__/shipments-payments.child-custom-fields.integration.test.ts`, real Postgres via `test:pg-integration`): the boundary the earlier mock-only coverage above could not reach —
  - the real `POST`/`PUT` shipment and payment routes (`api/shipments/route.ts`, `api/payments/route.ts`) end to end, including the `customFields: []` → `{}` normalization, through the real `CommandBus`;
  - `captureAfter`/`buildLog`/`undo`/`redo` on the real command handlers for shipment and payment create, update, and delete, each asserting the undone/redone side (and the purged-away side) of the child `CustomFieldValue` rows — no orphaned EAV rows survive an undo. Create has a dedicated `redo` handler (restores the same shipment/payment id and allocations/items with their custom fields); update and delete have none, so their redo coverage exercises the command bus's legacy replay path — re-running `execute` with the original input — after the preceding undo, for both entities;
  - the parent order's optimistic-lock guard rejecting a stale version before any shipment/payment or child EAV row is written, for both entities;
  - a create attempt against another tenant/organization's order rejected before any shipment or EAV row is written;
  - two organizations sharing one custom-field definition key keep their shipment-item values isolated.

No further persistence/HTTP-boundary gap is open for this change. The retained-child-identity
semantics and the `replaceOrderLines`/`replaceOrderAdjustments` batching adoption remain the two
explicitly deferred follow-ups described above (#10912 for the latter).
