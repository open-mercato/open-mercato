# Checkpoint 1 — steps 1.1..2.1

**When:** 2026-12-14T17:41:22Z
**Steps:** 1.1–2.1 (`57f58aac97`..`ea044f33cd`)
**Areas:** `packages/core/src/modules/sales` (validators, entities, migration + snapshot, privacy, `lib/paymentOperationKeys.ts`, `commands/payments.ts`, `commands/documents.ts`, `api/payments/route.ts`, i18n)

| Check | Result |
|---|---|
| `jest src/modules/sales` (core) | ✅ 243 suites / 2794 tests passed (6 suites skipped: real-PG without `OM_PG_INTEGRATION`) |
| `jest src/__tests__/privacy-table-coverage.test.ts` | ✅ passed |
| `OM_PG_INTEGRATION=1` `payments.create.operation-key.integration.test.ts` | ✅ 6/6 (N=10 parallel creates with pool max = 10; key per order + conflict; undo/redo; payments.delete + undo; orders.delete + undo; unkeyed unchanged) |
| `OM_PG_INTEGRATION=1` `Migration20261214180000_sales_payment_operation_key.integration.test.ts` | ✅ 1/1 (legacy repeated references migrate; index + ledger; down; reapply) |
| core `tsc --noEmit` | ✅ |
| `yarn generate` | ✅ |
| `yarn db:generate` (throwaway Postgres container, never a shared DB) | ✅ same SQL as the hand-written migration (plus CONCURRENTLY / IF NOT EXISTS / table drop in down); with the surgical snapshot it reports `sales: no changes`; unrelated forms/query_index/wms output deleted |
| `yarn i18n:check-sync` | ✅ |
| `yarn i18n:check-usage` | ✅ (no new unused key) |
| `yarn money:check-new-code --strict` | ✅ no new monetary field outside Money/MoneyColumns |
| UI | ⏭️ none: the step adds no UI |

Fix found during the window: `loadPaymentSnapshot` writes `operationKey` only for keyed payments, so unkeyed snapshots stay equal to audit-log snapshots taken before this change (the order-graph undo staleness check compares them; `documents.undo-stale-array-order.test.ts` caught it). That suite's fake EM gained `nativeUpdate`.
