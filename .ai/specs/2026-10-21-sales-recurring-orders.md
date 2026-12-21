# Sales — Recurring Orders

| Field | Value |
|-------|-------|
| **Status** | Phases 1–3 implemented (Phases 2–3 in one PR, 2026-12-16) |
| **Created** | 2026-10-21 |
| **Module** | `sales` (`packages/core/src/modules/sales`) — additive change |
| **Touches** | `scheduler` (one module-registered system schedule, optional peer) |
| **First consumer** | `property_management` leases (`.ai/specs/2026-10-15-property-management.md`) |

## 📝 TLDR

**Key Points:**
- A sales order can be **recurring**: a **start date**, a **frequency** (weekly, monthly, quarterly, yearly) and either a **number of periods** or no end. The end date is derived, never typed, so every period is whole.
- A scheduled sales job issues the **invoice for each period** once its **anniversary** arrives, in advance, for the period that starts that day. Customers **pay per invoice**; the order's paid and outstanding amounts are derived from its invoices.
- A recurring order can be **cancelled** with an effective date (today, past or future). The effective date is the first day no longer served. The person cancelling chooses how the partly served period before it is settled — **prorate**, **credit or skip it entirely**, or **bill it in full** — pre-set to the organization's default.
- **Quotes carry the same recurrence**; a recurring quote cannot be accepted once its start date has passed.

**Scope:** recurrence on quotes and orders; conversion; invoice generation; per-invoice payment model; cancellation with settlement; organization default; UI; events.

**Out of scope:** changing a recurring order's schedule, lines or adjustments after its first invoice (a new recurring order is created instead); pausing; usage-based billing; automatic payment collection; payment terms and due dates (`dueDate` stays as today); refunds of credited amounts already paid (handled by the existing refund flows); daily frequency; invoiced-revenue dashboard analytics (R11, a follow-up); undoing a cancellation (R14); invoice and credit-memo views and the links to them from the billing periods (the follow-up spec [`2026-12-21-sales-invoices-credit-memos-backend-ui.md`](./2026-12-21-sales-invoices-credit-memos-backend-ui.md), #100; see Follow-ups).

## Overview

Open Mercato's sales module turns quotes into orders and orders into invoices, one document at a time. Recurring orders add a schedule to that flow: an order (or the quote it comes from) can say "bill this every month from 1 October for 24 months", and sales issues those invoices itself. Operators of subscriptions, rentals and service contracts get repeat billing without each module building its own; the first consumer is `property_management`, whose leases each become one monthly recurring order.

## Decisions

Settled with the maintainer (2026-10-21):

| # | Decision |
|---|----------|
| R1 | Recurring orders are a sales feature with their own spec; consumers reference it. |
| R2 | Each invoice is issued once the period's anniversary has arrived and pays for the period that starts that day (in advance). |
| R3 | The term is a number of periods or open-ended; the end date is calculated and always closes a whole period. |
| R4 | Cancelling settles the partly served period before the effective date (the first day no longer served) in one of three ways — prorate by days, credit (or skip) it entirely, or bill it in full — defaulting to the organization's setting and overridable per cancellation. |
| R5 | Nothing that changes what is billed can be edited after the first invoice; a new recurring order is created instead. |
| R6 | Monthly and quarterly anniversaries on the 29th–31st fall on the last day of shorter months; a yearly one on 29 Feb falls on 28 Feb in common years. A recurrence may take an explicit anchor day so a follow-on order keeps the original billing day. |
| R7 | Quotes carry the recurrence; `sales.quotes.convert_to_order` copies it. A recurring quote whose start date has passed cannot be accepted or converted — a new quote is needed. |
| R8 | Customers pay per invoice. For a recurring order, the order's paid and outstanding amounts are derived from its issued invoices, credit memos and payments; payment gateways charge the oldest unpaid invoice. |
| R9 | Order-level adjustments (discounts, surcharges, shipping) apply to every period's invoice. |
| R10 | Only *Cancel recurring order* stops a recurring order: setting an order with an unfinished recurrence to canceled, rejected, or on hold is refused, and so is converting a recurring quote with one of those statuses. Until the cancel action ships in phase 3, the refusal asks to remove the schedule first; on an order with issued invoices, whose schedule cannot be removed (R5), it says that the order cannot be canceled, rejected, or put on hold. There is no pause. |

Adopted from the pre-implementation audit (2026-12-16, `.ai/specs/analysis/ANALYSIS-2026-10-21-sales-recurring-orders.md`), using its recommended options; to be confirmed by the sales maintainers when this revision is reviewed:

| # | Decision |
|---|----------|
| R11 | Dashboard aggregates are unchanged in Phase 2: the single-table aggregation engine (`dashboards/lib/aggregations.ts`) cannot sum invoices for recurring orders and order totals for the rest. The new-orders widget labels a recurring order's amount as per-period. Invoiced-revenue analytics (a projected `MoneyColumns` total or a view) is a follow-up spec. |
| R12 | A payment on a recurring order sent without `allocations` is allocated to the order's unpaid invoices, oldest first, split across invoices; any excess stays as an order-level allocation (`invoiceId: null`), which is credit the customer is owed. Explicit allocations are respected as sent; an allocation that names only an invoice of the payment's order (no `orderId`) is stored against that order, so it counts toward the named invoice. |
| R13 | A credit memo against an invoice reduces that invoice's outstanding. For invoices linked to a recurring period the invoice's paid and outstanding are recomputed (allocations and credit memos). For every other invoice the memo's gross amount is subtracted on create (floored at zero) and added back when the memo is deleted or its create is undone; values callers set are otherwise kept. |
| R14 | *Cancel recurring order* is not undoable. Corrections go through credit memos or a new recurring order. |
| R15 | Removed order recurrences (`deleted_at` set) are kept; there is no purge. They are bounded at one row per deleted order and keep `schedule_version` from repeating. |

## 📝 Problem Statement

Anything sold by subscription or by term — a lease, a maintenance contract, a membership — needs one agreement billed repeatedly. Today a sales order is billed once, or by hand invoice by invoice: sales has no recurrence, no schedule and no job that issues invoices. Each module that needs it would build its own ledger, worker and crash recovery around `sales.invoices.create`, which commits on its own — the property-management spec had to design exactly that, and its reviews kept finding races in it. Recurring billing belongs in sales, where invoice creation and its bookkeeping can share one transaction.

## 📝 Proposed Solution

Add a recurrence to quotes and orders, stored in two small sales-owned tables. A sales worker, scheduled once for the whole system, finds recurring orders whose next anniversary has arrived and issues each due period's invoice — invoice and period ledger row in **one transaction**, through the regular `sales.invoices.create` command running on the worker's transaction. Cancellation records an effective date; billing continues until it, and the period containing it is settled as chosen.

> **Market Reference:**
> - **Odoo Subscriptions** — a subscription is a sale order with a recurrence plan; invoices are generated on the "next invoice date", in advance; payments are against invoices. **Adopted:** recurrence on the order, generation in advance, pay per invoice. **Rejected:** subscription templates and upsell flows.
> - **Stripe Billing** — anchor-date billing with month-end clamping; cancel at period end or immediately, with or without proration. **Adopted:** anchor clamping and an explicit anchor (R6), future-dated cancellation with a settlement choice (R4). **Rejected:** mid-period plan changes with automatic proration (R5).
> - **ERPNext Subscription** — scheduler-generated sales invoices per period, with a "prorate" switch. **Adopted:** scheduler-driven generation; prorate as one settlement.

### Alternatives Considered

| Alternative | Why rejected |
|-------------|--------------|
| Each consuming module bills on its own schedule | Duplicates a ledger, worker and recovery in every module, each needing cross-module compensation. |
| Recurrence columns on `sales_orders` / `sales_quotes` | Widens two hot tables for a minority of orders; separate 1:1 tables keep the existing entities untouched. |
| Editable schedule and price after the first invoice | Needs period-splitting rules for every edit; R5 keeps each recurring order immutable once billing starts. |
| Writing invoices from the worker through extracted helpers | Bypasses the command bus — no action log, undo, interceptors or mutation guards. The commands accept the caller's transaction instead, as `convert_to_order` already does. |

## 📝 Architecture

```
quote (+ SalesQuoteRecurrence) ──convert_to_order──▶ order (+ SalesOrderRecurrence)
                                                             │
scheduler (system scope, hourly) ──▶ queue sales-recurring-invoicing ──▶ worker (maintenance DB context: scan)
                                                             │  per due recurrence: tenant DB context + request container
                                                             │  per due period, one transaction:
                                                             │  lock order row → lock recurrence → re-check cutoff → ledger row
                                                             │  → sales.invoices.create (ambient transaction) → advance
                                                             ▼
                                              SalesInvoice (+ SalesRecurringPeriod)
cancel ──▶ sales.orders.recurrence.cancel ──▶ record effective date + settlement; settle what is already invoiced
preview ──▶ same settlement code, no writes ──▶ credit amounts for the dialog
```

| Component | Responsibility |
|-----------|----------------|
| `lib/recurrence.ts` (pure) | Exists from Phase 1: `anniversary(schedule, index)` with clamping (R6), `endsOn(schedule)`, `periodBounds(schedule, index)`, `prorationFactor(effectiveOn, period)` (days used ÷ days in period, 4 decimals), `localToday()`. Phase 3 adds `settlementFor(period, effectiveOn, settlement)`, returning `{ kind: 'none' \| 'credit' \| 'skip' \| 'prorate' \| 'full', factor }`. |
| `lib/recurringSettlement.ts` | Phase 3. Builds the settlement plan for a cancellation (credit memos with lines and totals from `salesCalculationService`, the final-period factor, skipped periods) from the locked recurrence and its ledger. The cancel command executes the plan; the preview route returns it without writing. |
| `lib/recurringMoney.ts` | Phase 2. `allocateRecurringPayment` (R12), `recomputeInvoicePaymentTotals` and `recomputeRecurringOrderTotals` (R8, R13), called from the payment, credit memo and invoice commands on the transaction that changed them. |
| `commands/recurrence.ts` | `sales.orders.recurrence.cancel` (Phase 3, not undoable — R14). Recurrence set/replace/remove stays on the quote and order commands, as in Phase 1. |
| `sales.invoices.create`, `sales.credit_memos.create` | Gain support for the command bus's **ambient transaction mode**: when the caller passes `ctx.transactionalEm` together with `ctx.transactionLifetime`, the command calls `ctx.beforeTransactionalWrite(em, input)`, writes on the caller's transaction, and reads its `captureAfter` snapshot through the same manager, so the action log records the document. The bus defers cache invalidation, after-interceptors and queued side effects until the lifetime completes (`command-bus.ts` `bindAmbientCommandTransaction`). The legacy mode `convert_to_order` uses (transaction without lifetime) is **not** used: in it the bus invalidates caches and flushes side effects before the caller commits. Behaviour without a caller transaction is unchanged. |
| `workers/recurring-invoicing.ts` | Queue `sales-recurring-invoicing`, worker id `sales:recurring-invoicing`, concurrency 1. Exports `runRecurringInvoicing({ container, organizationId?, limit? })`, used by the worker and the CLI. Scans in the maintenance database context, then handles each due recurrence in its own tenant database context and request container, oldest first, up to `limit` periods per run (default 500); when the limit is reached it enqueues another run instead of continuing. |
| `database.ts` | Declares a `maintenance` job provider matching queue `sales-recurring-invoicing` and worker `sales:recurring-invoicing` (precedent: `payment_gateways/database.ts`), and the per-tenant runner (precedent: `runPaymentMaintenanceTenant`). Without it, a system job with no tenant id fails when the database runtime is enabled. |
| `setup.ts`, `runtime.ts`, `index.ts` | **One system-scope schedule** registered with the optional `schedulerService`: `scopeType: 'system'`, `scheduleType: 'interval'`, `scheduleValue: '3600s'`, `targetType: 'queue'`, `targetQueue: 'sales-recurring-invoicing'`, `sourceModule: 'sales'` (the scheduler dispatches only to a worker of the same module), and a deterministic id with UUID v5 version and variant bits (checkout's `stableUuidFromString`; a validator test runs the id through `z.uuid()`). It is registered from `seedDefaults` (precedent: `registerDomainSchedules` in `customer_accounts/setup.ts`) and idempotently from a module `runtime.ts` (`roles: ['worker']`), which `mercato queue worker --all` starts; registration there is wrapped in try/catch because a failing runtime stops the worker process. Single-queue worker processes do not start runtimes and rely on `seedDefaults` and the CLI. `index.ts` declares `optionalRequires: ['scheduler']`. The schedule is one system row, not per tenant, so no tenant-creation hook registers it. The CLI `mercato sales run-recurring-invoicing` runs the same path. |
| `services/paymentOrderTotalResolver.ts` | `resolveOrderTotal` returns, for a recurring order, the oldest unpaid invoice's outstanding amount (R8); the pure `resolveOrderAmountDue` and non-recurring orders are unchanged. Payment gateways use it only to check a session amount (`payment_gateways/lib/order-amount-reconciliation.ts`); they do not record payments. |

**Lock order.** Every write that touches a recurring order takes locks in one order: the order row, then the recurrence row, then invoice rows. Phase 1 writes already lock the order row first (`writeLockedOrderGraph`, payment and shipment updates, `sales.orders.delete`); the worker, the cancel command, the payment and credit-memo recomputes follow the same order, so none of them can deadlock against each other.

**Worker command context.** The worker dispatches commands as a system actor, as `warranty_claims/workers/sla-escalation-sweep.ts` does: `{ container, auth: null, systemActor: true, tenantId, organizationScope: null, selectedOrganizationId: organizationId, organizationIds: [organizationId] }`. The command keeps its action log and command interceptors that require no features. Mutation guards run only in HTTP routes, so they do not apply to the worker's commands.

**Time.** Anniversaries are calendar dates; "today" is the deployment's local date (`TZ`), computed in Node and passed to SQL as a parameter — never the database's `now()`/`current_date`, which follow the session `TimeZone`. Deployments set `TZ` to the organizations' business timezone (containers default to UTC). A period is due from 00:00 on its anniversary and is issued at the next hourly run. There is no per-organization timezone: an organization whose local day differs from the deployment's sees its invoices issued, and its cancellation cutoffs applied, on the deployment's day — up to one calendar day early or late near midnight. This is the same documented limitation as in `2026-10-15-property-management.md`; an optional organization timezone can be added later as a nullable `sales_settings` column without migrating stored dates (see Risks).

## 📝 Data Model

All new tables carry `organization_id`, `tenant_id`, `created_at`, `updated_at`; existing tables gain only one additive `sales_settings` column. Order recurrences carry `deleted_at` (below); the other new tables have no `deleted_at`: quote recurrences are owned child rows deleted with their quote, and the period ledger is append-only.

### SalesQuoteRecurrence (`sales_quote_recurrences`)
`quote_id` (unique, `on delete cascade`), `frequency` (`weekly|monthly|quarterly|yearly`), `starts_on` (date), `anchor_day` (int 1–31, nullable = day of `starts_on`), `period_count` (int ≥ 1, null = open-ended). Removed inside `convert_to_order`'s transaction when the quote is deleted.

### SalesOrderRecurrence (`sales_order_recurrences`)
`order_id` (unique), `frequency`, `starts_on`, `anchor_day`, `period_count`, `ends_on` (derived; null when open-ended), `next_period_index` (0-based), `next_invoice_on`, `status` (`scheduled|active|cancelling|completed|cancelled`), `schedule_version` (int, the optimistic-lock token for schedule actions), cancellation fields — `cancel_requested_at`, `cancel_effective_on`, `cancel_settlement` (`prorate|credit_full|keep`), `cancelled_by_user_id`, `cancel_idempotency_key`, `cancel_result` (json: credit memo ids), `deleted_at`. Removing a recurrence, or deleting its order, sets `deleted_at` instead of deleting the row, so `schedule_version` keeps counting when a recurrence is added back or an undo restores it (including an undone order delete), and a consumed version is never current again. `order_id` is a plain column with no foreign key and no ORM relation for that reason: the removed row outlives a hard-deleted order, and removing the order does not touch it. Orders are deleted only through the sales commands, which mark the row removed. `Migration20261107120000_sales_order_recurrences_drop_order_fk` drops the cascading `order_id` foreign key that early builds of the recurring-orders migration created; on other databases it is a no-op. Every read filters `deleted_at is null`; the invoicing scan must too. Removed rows are kept, one per deleted recurring order at most, and are never purged (R15). Index `(status, next_invoice_on)` for the system-wide scan, and `(organization_id, status)`.

Order lines and order-level adjustments describe **one period's charge**; the order's own totals are therefore the per-period amount, labelled with the billing interval on the order and quote summaries, and on the public quote page and quote email. What the customer owes overall lives on the invoices (R8).

### SalesRecurringPeriod (`sales_recurring_periods`) — the ledger
`order_id`, `period_index`, `period_start`, `period_end`, `invoice_id` (nullable — null when a cancellation skipped the period), `billed_factor` (1, or the prorated factor when the period was issued already prorated), `credit_memo_id`, `credited_factor`, `events_emitted_at`. **Unique `(order_id, period_index)`**, inserted with `ON CONFLICT DO NOTHING` (a conflict means the period exists — skip it). `invoice_id` and `credit_memo_id` are `ON DELETE SET NULL`; generated documents are never hard-deleted because their delete, undo and money edits are refused (see What is locked). Phase 2 adds indexes on `invoice_id` and `credit_memo_id` (`sales_recurring_periods_invoice_idx`, `sales_recurring_periods_credit_memo_idx`) for those refusals; no column changes, so the privacy column list in `__tests__/privacy.test.ts` is unchanged.

### SalesSettings — additive column (Phase 3 migration)
`recurring_cancel_settlement` (`prorate|credit_full|keep`, not null, default `keep`). The Phase 1 migration did not add it; Phase 3 adds it in its own additive migration. Saved through `sales.settings.save`; the dedicated route merges the existing number formats into the payload, as `api/settings/order-editing` does.

### Money shape
Phases 2–3 add no monetary column or field. The derived values reuse the existing legacy columns (`sales_orders.paid_total_amount`, `refunded_total_amount`, `outstanding_amount`; `sales_invoices.paid_total_amount`, `outstanding_amount`), which the Money rule exempts. The only new monetary fields are in responses: the cancel preview's credit amounts and the recurrence `GET`'s `outstanding`, returned as `MoneyInput` (`{ amount, currencyCode }`, `@open-mercato/shared/lib/money`), built in domain code as `Money`. Event payloads carry no amounts. A future invoiced-revenue column (R11) must use `MoneyColumns`.

## 📝 Behaviour

### Creating
- `sales.quotes.create/update` and `sales.orders.create/update` accept `recurrence: { frequency, startsOn, anchorDay?, periodCount? } | null` (`null` removes it before the first invoice). `periodCount ≥ 1` when present, and a finite schedule's closing boundary must be within the supported four-digit calendar range. `anchorDay` defaults to the day of `startsOn`. A recurring quote needs at least one line **when it is sent or converted**, not when created.
- The order recurrence is written inside `sales.orders.create`'s own `withAtomicFlush` and, during conversion, on the caller-supplied EntityManager, so it commits with the order.
- **Acceptance and conversion after the start date are refused** (`422 recurring_quote_started`): the public accept route, `convert_to_order` and any caller check `starts_on ≥ today` (R7). The public GET exposes an optional `isRecurrenceStarted` boolean using the same deployment date as acceptance. The quote page keeps the schedule and totals visible, hides Accept, and directs the customer to the seller for an updated quote. It shows the same notice if the start date passes while the page is open and acceptance returns `recurring_quote_started`. The page and email both show the schedule ("Monthly from 1 Oct 2026, 24 payments").
- The order recurrence is `scheduled` until its first invoice, then `active`.

### What is locked (R5, R10)
Once a recurrence has an issued period, these are refused with `409 recurring_order_locked`: `sales.orders.update` changes to currency, channel, customer, tax info or methods, a `totalsMode` change, and externally supplied header totals; `sales.orders.lines.upsert/delete` and the batch `sales.orders.lines.upsert_many` (`POST /api/sales/order-lines/batch`); `sales.orders.adjustments.upsert/delete`; `sales.returns.create` and `sales.returns.delete`, including undo and redo of a return, because a return adds or removes credit adjustments and recalculates the order total; recurrence set/replace/remove. Recording a payment stays allowed, but on an order with an issued period `sales.payments.create` no longer copies the payment's method onto an order that has none, and its undo and redo leave the order's payment method as it is, so payments cannot change the locked payment method. Money goes back to the customer of an invoiced recurring order through a credit memo instead (the Phase 3 cancel settlement, or a manual credit memo). A canceled, rejected, or on-hold order never carries a `scheduled`, `active` or `cancelling` recurrence; a write that would leave one is refused with `409 recurring_order_use_cancel`. The check uses the status and the recurrence the write leaves on the order, so it also covers creating an order with both, setting both in one update, and adding a recurrence to an order that is already stopped. Payment and shipment status changes run it after taking the order row lock that recurrence writes take. Sending the current schedule back unchanged is not a recurrence change, so it is neither locked nor checked. `sales.orders.delete` is refused with `409 recurring_order_invoiced` while any period exists — checked under the recurrence row lock; an order with an unbilled recurrence is deleted together with it.

Documents generated by a recurrence are protected too (Phase 2 for invoices, Phase 3 for credit memos), so a period can never lose its invoice or credit and look skipped. These are refused with `409 recurring_invoice` when the invoice or credit memo is referenced by a ledger row (`sales_recurring_periods.invoice_id` or `credit_memo_id`): `sales.invoices.delete`; undo and redo of the `sales.invoices.create` that issued it; `sales.invoices.update` changes to totals, lines, currency, `paidTotalAmount` or `outstandingAmount` (header fields such as notes and due date stay editable); `sales.credit_memos.delete`; undo and redo of `sales.credit_memos.create`; and `sales.credit_memos.update` changes to totals or the linked invoice. The undo refusal reads the ledger inside the undo's transaction, so a document linked after the action was logged is still protected.

### Invoicing (R2)
The worker selects recurrences with `deleted_at is null`, `status in (scheduled, active, cancelling)` and `next_invoice_on ≤ today` (today computed in Node, passed as a parameter), oldest first, across organizations, in the maintenance database context. Each due recurrence is then handled in its own tenant database context and request container, with the system-actor command context above. For each due period, **one transaction**, opened as a command-bus transaction lifetime:
1. lock the order row, then the recurrence (`SELECT … FOR UPDATE`, in that order — see Lock order); re-read `deleted_at`, `status`, `cancel_effective_on`, `cancel_settlement` and `next_period_index`, and stop if the recurrence was removed or is no longer due;
2. compute the period; if a cancellation cutoff applies, settle it here (see Cancelling) — the period may be skipped, issued prorated, or issued in full;
3. insert the ledger row (`ON CONFLICT DO NOTHING`; conflict → skip the period);
4. dispatch `sales.invoices.create` in ambient mode (`ctx.transactionalEm` + `ctx.transactionLifetime`) — lines from the order lines with their `orderLineId` link, order-level adjustments applied (R9) and reflected in the header totals (invoice lines are non-negative, so adjustments are not invoice lines; fixed adjustment amounts scale with the billed factor, rates do not), quantities scaled by the period's billed factor, totals from `salesCalculationService.calculateDocumentTotals({ documentKind: 'invoice' })`, `issueDate` = **today** (the actual issue day), `outstandingAmount` = grand total gross, `paidTotalAmount` = 0, `metadata.recurringPeriod = { index, start, end }`; store the invoice id on the ledger row; the command keeps its action log and feature-free command interceptors;
5. recompute the order's derived money (an earlier overpayment is applied to the new invoice);
6. advance `next_period_index` / `next_invoice_on`, and set `status = active` after the first invoice; after a finite recurrence's last period, set `next_invoice_on = ends_on + 1 day` so the next run marks it `completed` (emitting `sales.recurring_order.completed`). When the period settles a pending cancellation, or the run reaches the cutoff with nothing left to bill, the worker sets `cancelled` and emits `sales.recurring_order.cancelled` with `final: true`.

Commit, then complete the transaction lifetime: the invoice command's deferred cache invalidation, side effects and index updates run. Then the worker enqueues `sales.recurring_order.invoice_issued` and only after that stamps `events_emitted_at` on the ledger row (enqueue then stamp, so a crash in between re-emits rather than loses the event). Each run starts by re-emitting `invoice_issued` for ledger rows with an invoice and `events_emitted_at` unset; subscribers must therefore be idempotent. Missed runs catch up oldest first, each invoice issued with today's date and the period it covers in `metadata.recurringPeriod`. A run stops after its period limit and enqueues a follow-up run, so a large backlog never holds the queue past the job timeout.

`sales.invoices.create` and `sales.credit_memos.create` passed `orderLineId` to `em.create`, while the line entities' property is `orderLine` (`order_line_id`), so the link was never stored (the snapshot loaders read the same missing property). Phase 2 stores it as a reference, after checking every referenced line belongs to the referenced order in scope (`400 sales.errors.orderLineNotInOrder` otherwise).

Invoice numbers come from the existing number generator, whose Postgres sequence is not transactional: a rolled-back period leaves a gap in invoice numbers, as any rolled-back invoice does today. In the counter numbering mode (`uses_counter`) the counter update runs inside the worker's transaction, so the counter row stays locked until each period commits; periods are short and the worker runs with concurrency 1.

### Money (R8, R12, R13)
Today nothing computes invoice money: an invoice's `paidTotalAmount` and `outstandingAmount` are whatever its creator sent, a payment without `allocations` gets one order-level allocation (`invoiceId: null`), and the order's outstanding is `grandTotalGross − paid + refunded` (`recomputeOrderPaymentTotals` in `commands/payments.ts`, `applyOrderTotals` in `commands/documents.ts`). Phase 2 adds, for recurring orders only unless stated:
- **Allocation (R12).** Payments are applied to the recurring invoices as a derived projection, recomputed whenever the order's money is (`applyPaymentsToRecurringInvoices` in `lib/recurringMoney.ts`); allocation rows are not rewritten, so payment undo, redo and updates keep working on their own snapshots. Allocations that name an invoice count toward it first; everything else the customer paid, less refunds, is applied oldest `issueDate` first (ties by invoice number). Whatever remains after every invoice is paid stays as credit and pays the next invoice when it is issued. Failed and cancelled payments count for nothing, as today.
- **Invoice money.** For each invoice linked to a period, `paidTotalAmount` is what the projection applied to it and `outstandingAmount` = `max(grandTotalGross − credit memos gross − paid, 0)`. `recomputeOrderPaymentTotals` (every payment create, update, delete, undo and redo), credit memo create/delete/undo on such an invoice, invoice issue, a header-only order update and the order-graph restore all run it on their transaction.
- **Order money.** Once a recurring order has an issued invoice, its `outstandingAmount` is the sum of its recurring invoices' outstanding; `paidTotalAmount` and `refundedTotalAmount` stay the sums over its payments. `recomputeOrderPaymentTotals` branches on the order having recurring invoices, and `sales.orders.update` and the order-graph restore re-run it after their totals write when the order has a period, so a header-only update on a locked order no longer resets outstanding to `grandTotalGross − paid`. Before the first invoice the order's money is computed as for any other order.
- **Credit memos (R13).** For a ledger-linked invoice the recompute applies the memo. For any other invoice, `sales.credit_memos.create` subtracts the memo's gross from the invoice's `outstandingAmount` (floored at zero) and records the amount actually subtracted on the memo's `metadata.appliedToInvoiceOutstanding`; `sales.credit_memos.delete` and the undo of create add exactly that recorded amount back. A credit beyond what is still outstanding is credit the customer is owed; refunding it uses the existing refund flows.
- **Amount due.** `resolveOrderTotal` in `services/paymentOrderTotalResolver.ts` returns, for a recurring order with issued invoices, the oldest unpaid invoice's outstanding (0 when nothing is unpaid). Other orders and the pure `resolveOrderAmountDue` are unchanged.
- **Analytics (R11).** Dashboard aggregates are unchanged. The new-orders widget shows a recurring order's per-period amount with the billing-interval label used on the document summaries (`sales.recurring.totalLabel`).

### Cancelling (R4)
`sales.orders.recurrence.cancel { orderId, effectiveOn?, settlement?, idempotencyKey, scheduleVersion }` — `effectiveOn` defaults to today; `settlement` defaults to `sales_settings.recurring_cancel_settlement`. `effectiveOn` is the **first day no longer served** (exclusive): a customer who leaves on 14 March has `effectiveOn` = 15 March. It runs in one transaction lifetime, locks the order row and then the recurrence (`SELECT … FOR UPDATE`, waiting for a running worker), compares `scheduleVersion` with the locked row (`409 recurring_order_stale` when it differs — the check is in the command, not only the route, so a direct `commandBus.execute` from another module is covered), then:
- **Cutoff:** no period starting on or after `effectiveOn` will be billed. Periods already issued that start on or after it are credited in full.
- **Final period:** the period that contains `effectiveOn` and **starts before it** (days used = from its start to the day before `effectiveOn`). When `effectiveOn` is a period start there is no final period: the period starting that day is cut like any later one, the period before it was fully served, and the settlement has nothing to settle — so `keep` can never bill a period that the cutoff excludes.
- **Settlement of the final period**:
  - already issued → `prorate`: credit memo for (1 − days used ÷ days in period) of each line; `credit_full`: credit memo for the whole invoice; `keep`: nothing;
  - not yet issued (future effective date) → recorded; when the worker reaches it, `prorate` issues it already prorated (billed factor = days used ÷ days in period), `credit_full` skips it (ledger row, no invoice), `keep` issues it in full.
- **Status:** `cancelled` when the final period is settled (immediately for today or a past date), otherwise `cancelling` — billing continues up to the cutoff. With no final period (`effectiveOn` is a period start), it becomes `cancelled` at once when `effectiveOn` ≤ today, and otherwise when the worker reaches `effectiveOn` and finds nothing left to bill.
- A `cancelling` recurrence can be cancelled again with an **earlier** effective date (re-settles as above); a later date is refused.
- Credit memos are created with `sales.credit_memos.create` in ambient mode on the cancel's transaction, each linked to its invoice and order, with lines and totals from `lib/recurringSettlement.ts` (per-line factors through `salesCalculationService`, `documentKind: 'credit_memo'`). The ledger row gets `credit_memo_id` and `credited_factor`, and the invoice's money is recomputed. The result (credit memo ids) is stored on the recurrence with the idempotency key: a repeat call with the same key returns it with `200`; a different key on a cancelled recurrence gets `409 recurring_order_already_cancelled`. Each successful cancel bumps `schedule_version` and emits `sales.recurring_order.cancelled` (`final: true` when the status becomes `cancelled`).
- **Not undoable (R14).** The command records an action-log entry for the audit trail without an undo payload, and the undo API refuses it. The credit memos it creates are protected by the `recurring_invoice` refusals.
- **Preview.** `planCancellation(recurrence, ledger, { effectiveOn, settlement })` in `lib/recurringSettlement.ts` computes the cutoff, the final period, the credit memos to create (invoice, lines, totals), the periods that will be skipped or prorated, and the resulting status. The cancel command executes that plan under the locks; the preview route returns it without locking or writing, so the dialog shows exactly what the command does.
- Once *Cancel recurring order* exists, the `recurring_order_use_cancel` and `recurring_order_invoiced_stop` messages point to it instead of asking to remove the schedule (codes unchanged).

## 📝 API Contracts

- Quote and order create/update: optional `recurrence` (above). Responses include `recurrence` with `endsOn`, `nextInvoiceOn`, `status`, `scheduleVersion`.

All new route files export per-method `metadata` (`requireAuth`, `requireFeatures`) and `openApi`, validate input with zod schemas in `data/validators.ts`, use the dispatcher's `ctx.auth` (no second auth resolution), create at most one request container per handler, and read with `findWithDecryption` / `findOneWithDecryption` filtered by `tenantId` and `organizationId` in the `where` clause.

- `GET /api/sales/orders/{id}/recurrence` (Phase 2) → `{ recurrence, periods, outstanding, canCancel, defaultCancelSettlement, schedulerAvailable, scheduleActive }`: the schedule and cancellation as in `toRecurrenceResponse`; periods (`periodIndex`, `periodStart`, `periodEnd`, `billedFactor`, `invoiceId`, `invoiceNumber`, `creditMemoId`, `creditMemoNumber`, `creditedFactor`) in one query plus one batched query each for invoice and credit-memo numbers; `outstanding` (`MoneyInput`) across the order's invoices; `schedulerAvailable` (`schedulerService` registered) and `scheduleActive` (`schedulerService.isActive(<schedule id>)`) for the banner, since `/api/scheduler/jobs` needs `scheduler.jobs.view`. `404` when the order has no live recurrence. `sales.orders.view`. Expected cost: 5 statements.
- `POST /api/sales/orders/{id}/recurrence/cancel/preview` (Phase 3) `{ effectiveOn?, settlement? }` → `200 { effectiveOn, settlement, finalPeriod: { periodIndex, periodStart, periodEnd, daysUsed, daysInPeriod, factor } | null, creditMemos: [{ invoiceId, invoiceNumber, periodIndex, factor, total: MoneyInput }], prorateNextInvoice: { periodIndex, factor } | null, skipPeriods: number[], resultingStatus }`. Reads only. `400` for an invalid date (not an ISO date, before 1900, or after 9998-12-31 — the period containing a later date can end past year 9999); `409 recurring_order_already_cancelled`, `recurring_order_finished` (a completed schedule), or `recurring_order_cancel_later`. Same features as cancel.
- `POST /api/sales/orders/{id}/recurrence/cancel` (Phase 3) `{ effectiveOn?, settlement?: 'prorate'|'credit_full'|'keep', idempotencyKey, scheduleVersion }` → `200 { status, cancelEffectiveOn, creditMemoIds, scheduleVersion }`. `409 recurring_order_stale` on a stale `scheduleVersion`; `409 recurring_order_cancel_later` for a later effective date than a pending one; `409 recurring_order_already_cancelled` for another key after cancellation; `409 recurring_order_finished` for a completed schedule. Requires `sales.orders.manage` **and** `sales.credit_memos.manage`. The route runs `runRouteMutationGuards` (`resourceKind: 'sales.order'`, `resourceId: orderId`, `operation: 'update'`) before dispatching and `runAfterSuccess` after it, as `api/settings/order-editing` does.
- `GET`/`PUT /api/sales/settings/recurring` (Phase 3) `{ cancelSettlement, updatedAt }` — `sales.settings.manage`. `PUT` runs `runRouteMutationGuards` (`resourceKind: 'sales.settings'`, `operation: 'update'`) and dispatches the dedicated, undoable `sales.settings.recurring.save` command (mirroring `sales.settings.quote_validity.save`: optimistic lock on `updatedAt`, settings row created when missing, so the number formats are untouched), then `runAfterSuccess`.
- CLI `mercato sales run-recurring-invoicing [--org <id>] [--tenant <id>] [--order <id>] [--limit <n>]` (Phase 2) runs `runRecurringInvoicing` in the maintenance database context and prints one JSON result line (`{ action: 'run-recurring-invoicing', issued, skipped, completed, cancelled, reemitted, failed, limitReached }`).
- Command `sales.orders.recurrence.cancel` (Phase 3) is a contract: `property_management` dispatches it through `commandBus.execute`.

**Events (additive, declared in `events.ts` with payload schemas, `persistent: true`, tenant and organization passed as trusted emit options):** `sales.recurring_order.invoice_issued` (`orderId`, `invoiceId`, `periodIndex`, `periodStart`, `periodEnd`), `sales.recurring_order.cancelled` (`orderId`, `effectiveOn`, `settlement`, `creditMemoIds`, `final`), `sales.recurring_order.completed` (`orderId`). No broadcast flags. Delivery is at least once: subscribers must be idempotent.

## 📝 UI/UX

- **Quote and order create/edit**: a *Recurring* switch with frequency, start date and *Number of periods* (or *No end date*), showing the calculated end and first invoice dates; disabled once locked.
- **Order detail**: a *Recurrence* section (spot `sales.document.detail.order:details`) — schedule, next invoice date, status (including *Cancelling — billing ends 31 Dec*), periods with their invoice and credit-memo numbers (plain text in this spec; the follow-up turns them into links, see Follow-ups), the billing end date (*Ends on* shows the day before a pending or completed cancellation's effective date when that is earlier than the schedule's end), outstanding across invoices, and *Cancel recurring order*.
- **Cancel dialog** (Phase 3): effective date (default today; past and future allowed), settlement radio pre-set to the organization default, and a preview of what happens, fetched from the preview route whenever the date or settlement changes — "credit 1,240 zł on INV-…", "the December invoice will be prorated (16/31)", "the December invoice will not be issued". The browser formats the returned amounts and never computes them. Confirm (button and `Cmd/Ctrl+Enter`) is enabled only while a preview for the current date and settlement is shown without error, so a cancellation is never confirmed blind; `Escape` cancels. The confirm write goes through the page's guarded mutation (`useSalesDocumentMutation`, as the Phase 1 *Recurring billing* dialog does), sending a fresh `idempotencyKey` per dialog opening and the displayed `scheduleVersion`; a `409 recurring_order_stale` refreshes the section and keeps the dialog open with an inline `<Alert>`. *Cancel recurring order* is shown only to users with both required features.
- **Quote page and email**: the schedule line.
- **Orders list** (Phase 2): *Recurring* column (frequency, or blank) and a *Recurring only* filter in `SalesDocumentsTable` (orders and quotes), backed by `recurring=true` on the list route (the API also accepts `recurring=false`): a `recurrence` join in `api/documents/factory.ts` (`sales_order_recurrences` with `deleted_at` null, or `sales_quote_recurrences`), applied by the query engine as an `EXISTS` / `NOT EXISTS` subquery. **Sales settings** (Phase 3): *Default settlement when a recurring order is cancelled*, a section in `backend/config/sales` alongside `OrderEditingSettings`.
- A banner (`<Alert>` with the warning status) on recurring order details when `schedulerAvailable` is false **or** `scheduleActive` is false (Phase 2), telling operators that invoices are issued only through `mercato sales run-recurring-invoicing` until the schedule is active.
- i18n under `sales.recurring.*` in every sales locale (en, de, es, pl, ko); DS tokens and primitives only (`<StatusBadge>` for *Cancelling* and *Completed*, `<Alert>`, `<FormField>`, `<LoadingMessage>`).

## 📝 Edge Cases & Failure Scenarios

| Scenario | Behaviour |
|----------|-----------|
| Worker crashes mid-period | The transaction rolls back (an invoice-number gap may remain); the next run issues the period. |
| Two workers or the CLI run at once | Row lock on the recurrence plus the unique ledger key: each period is issued once. |
| Cancel while the worker issues a period | The cancel waits for the recurrence lock; the worker re-reads the cutoff inside each period's transaction. |
| Quote accepted after its start date | `422 recurring_quote_started`; a new quote is needed. |
| Generated invoice deleted | `sales.invoices.delete` is refused for an invoice linked to a ledger row (`409 recurring_invoice`); corrections use credit memos. |
| Generated invoice or settlement credit memo undone | The undo is refused (`409 recurring_invoice`); the period keeps its invoice or credit, so it is neither re-billed nor silently skipped. |
| Database runtime enabled | The scan runs in the maintenance context from `database.ts`; each recurrence runs in its own tenant context, so tenant data is never read under another tenant's context. |
| Worker and a payment or order edit on the same order | Both lock the order row first; one waits for the other, and neither deadlocks. |
| Large backlog after a long outage | Each run issues at most `limit` periods and enqueues a follow-up run. |
| Event enqueue fails after commit | `events_emitted_at` stays unset; the next run re-emits `invoice_issued`. |
| Overpayment on a recurring order | The excess stays as an order-level allocation and is applied to the next issued invoice. |
| Cancellation undo requested | Refused: the cancel command is not undoable (R14). |
| Order set to canceled / rejected / on hold | Refused while the recurrence is not finished (R10): `409 recurring_order_use_cancel`, or `409 recurring_order_invoiced_stop` once a period exists. |
| Order deleted | Refused while any period exists; otherwise deleted with its recurrence. |
| Scheduler absent or schedule row missing | No automatic invoices; banner; the CLI issues due periods. |
| Credit on an invoice already paid | The invoice's outstanding floors at zero; the excess is customer credit, refunded through existing flows. |

## 📝 Risks & Impact Review

| Risk | Affected area | Severity | Mitigation | Residual |
|------|---------------|----------|------------|----------|
| Duplicate invoice for a period | invoicing | High | One transaction for ledger row + invoice; recurrence row lock; `ON CONFLICT DO NOTHING` | Low |
| Unbilled months after a future-dated cancellation | invoicing, consumers | High | `cancelling` keeps billing until the cutoff; tests with future effective dates | Low |
| Payment gateways or KPIs misread a recurring order | payments, analytics | High | Derived order money fields; resolver uses invoices; analytics use invoiced amounts | Low |
| Missed invoices when the schedule is missing | invoicing | Medium | System schedule registered on worker start; banner; CLI | Low |
| Organizations in different timezones in one deployment | invoicing, cancellation | Medium | Anniversaries are calendar dates and "today" is the deployment clock (`TZ`), so an organization in another timezone gets invoices and cutoffs up to one day off near midnight — documented limitation, as in the property-management spec; an optional organization timezone can be added later as a nullable `sales_settings` column without migrating stored dates | Low |
| Behaviour change: credit memos now reduce invoice outstanding | invoices, payments | Medium | Documented in UPGRADE_NOTES; previously outstanding stayed overstated after a credit | Low |
| Lost post-commit events after a crash | integrations, consumers | Low | `events_emitted_at` on the ledger row; enqueue then stamp; re-emission on the next run | Low |
| Undo of a generated document unbills or double-credits a period | invoicing, cancellation | High | `409 recurring_invoice` on undo, delete and money edits of ledger-linked invoices and credit memos, checked inside the undo's transaction | Low |
| Caches or side effects run before the worker commits | invoicing, query index | High | Ambient transaction mode; tests that a rollback leaves no event, index entry or cache invalidation | Low |
| Worker fails or reads across tenants under the database runtime | invoicing, security | High | `database.ts` maintenance provider for the scan; a fresh tenant context per recurrence; test with the runtime enabled | Low |
| Deadlock between the worker, cancel and payment commands | invoicing, payments | Medium | One lock order (order row, recurrence, invoices); a two-writer integration test | Low |
| Allocation or recompute drift between invoices and the order | payments | Medium | One recompute path called from every payment, credit memo and invoice write; tests on payment update, delete, undo and redo | Low |
| A failing `runtime.ts` stops the worker process | operations | Medium | Registration wrapped in try/catch and logged; `seedDefaults` and the CLI remain | Low |

## Migration & Backward Compatibility

### Privacy classification of recurrence metadata

`sales/privacy.ts` classifies `sales_quote_recurrences`, `sales_order_recurrences`, and `sales_recurring_periods` as reference-only business metadata: schedule frequency and dates, lifecycle state, opaque cancellation tokens and credit-memo identifiers, and billing-period factors linked to scoped parent documents. They copy no buyer/contact/address snapshots or descriptive free text. `cancelled_by_user_id` is the staff audit reference retained with the business history under the privacy coverage contract.

This declaration preserves existing order/quote lifecycle, recurrence tombstones, and financial-ledger retention. It does not declare the parent Sales records covered: the existing order, quote, invoice, and payment tables remain in the legacy privacy-coverage baseline pending the Sales data-class work. That baseline is unchanged. Adding buyer data, descriptive free text, or arbitrary payloads to a recurrence table requires reassessing the exemption and implementing the appropriate handler. The schema regression checks the actual migration snapshot so new columns cannot silently inherit this classification.


- New tables (Phase 1); one additive `sales_settings.recurring_cancel_settlement` column (Phase 3 migration); two additive indexes on `sales_recurring_periods` (Phase 2 migration). No existing column changes.
- Optional `recurrence` on existing create/update schemas and responses; optional ambient-transaction support in `sales.invoices.create` and `sales.credit_memos.create` (behaviour without a caller transaction unchanged).
- New auto-discovered files in `sales`: `workers/recurring-invoicing.ts`, `database.ts`, `runtime.ts`; `index.ts` adds `optionalRequires: ['scheduler']`; `cli.ts` adds one command. All additive.
- **Behaviour changes**, each documented in an `upgrade-notes/unreleased/` fragment (`2026-12-16-sales-recurring-invoicing-and-cancellation.md`, covering Phases 2 and 3; it also states that the "once Phase 3 ships" note in `2026-12-11-sales-recurring-orders.md` is in effect):
  1. a credit memo against an invoice now reduces that invoice's `outstanding` (R13) — for non-recurring invoices by subtracting the memo's gross on create and adding it back on delete or undo; this corrects an outstanding that previously stayed overstated;
  2. `409 recurring_invoice` on delete, undo, redo and money edits of invoices and credit memos linked to a recurring period;
  3. for recurring orders, payments without `allocations` are allocated to invoices oldest first (R12), the order's paid/refunded/outstanding are derived from its invoices, and `paymentOrderTotalResolver` returns the oldest unpaid invoice's outstanding — integrations that read `outstandingAmount` on a recurring order see the amount invoiced and unpaid, not the per-period total;
  4. `sales.orders.delete` and the canceled, rejected, and on-hold status changes are refused for recurring orders as described (Phase 1), now pointing to *Cancel recurring order*.
- The public quote response adds optional `isRecurrenceStarted` and preserves the existing `isExpired` validity flag. Conflict display rows can optionally supply a localized label.
- New events, routes, the `sales.orders.recurrence.cancel` command, the CLI command, the queue and the settings field are additive surfaces, frozen once released. No ACL feature, DI name, spot id, import path or type is removed or renamed; no compatibility record or security exception applies.

## Follow-ups

- **Invoice and credit-memo views — [`2026-12-21-sales-invoices-credit-memos-backend-ui.md`](./2026-12-21-sales-invoices-credit-memos-backend-ui.md) (#100).** The backend has no screen that lists or opens an invoice or credit memo, and reading them requires `sales.invoices.manage`. That follow-up adds the views, and its scope includes turning the *Billing periods* invoice and credit-memo numbers on recurring orders into links (#13504). The recurrence `GET` already returns `invoiceId` and `creditMemoId` on every period for that purpose, so no change to this spec's API is needed.
- **Invoiced-revenue dashboard analytics (R11).**

## 📋 Phasing

1. **Recurrence on quotes and orders** — tables, `lib/recurrence.ts`, create/update/convert, the locks, start-date guard, form fields, quote page/email line, read-only order section.
2. **Invoicing and money** — planned as two PRs (2a, 2b); shipped together with Phase 3 in one PR at the maintainer's request:
   - **2a** ambient-transaction support in the invoice and credit-memo commands, the `recurring_invoice` refusals, worker, `database.ts`, system schedule (`setup.ts` + `runtime.ts`), CLI, events and completion;
   - **2b** allocation, derived invoice and order money, the credit-memo outstanding change, resolver, the new-orders label, and the items deferred from Phase 1 (recurrence `GET`, orders-list column and filter, scheduler banner).
3. **Cancellation** — settings column, settlement planner, preview route, command with past/today/future effective dates, idempotency, settings default, cancel dialog.

## 📋 Implementation Plan

### Phase 1
1. Entities and migration; `lib/recurrence.ts`. *Unit tests:* anniversaries per frequency including 31 Jan monthly, 31 Aug quarterly, 29 Feb yearly and an explicit anchor day 31 starting on 30 Apr; `endsOn` for 1, 12 and 24 periods; proration factors.
2. `recurrence` on quote and order create/update (`null` removes it); convert copies it and removes the quote recurrence in the same transaction. *Integration:* a recurring quote converts to a recurring order with the same schedule; an order without recurrence is unchanged; converting or accepting after the start date → `422`.
3. Locks and status guards. *Integration:* after a period exists, line/adjustment/order edits → `409`; status change to canceled → `409 recurring_order_use_cancel`; delete → `409 recurring_order_invoiced`.
4. Form fields, order-detail section, quote page and email line. *Playwright:* creating a monthly order shows the calculated end date; the public quote page shows the schedule.

### Phase 2a — transactional commands, protection, worker
1. Ambient-transaction support in `sales.invoices.create` / `sales.credit_memos.create` (`beforeTransactionalWrite`, writes and `captureAfter` on the caller's manager), and the `orderLineId` → `orderLine` mapping fix. *Unit:* the handlers call `beforeTransactionalWrite` and read `captureAfter` through the caller's manager; the line link is stored. *Integration (TC-SALES-056):* inside a transaction lifetime that rolls back, no invoice, no `sales.invoice.created` event, no index entry and no action-log entry exist; one that commits leaves exactly one action-log entry with an `after` snapshot and emits after commit; without a caller transaction, behaviour is unchanged (existing invoice and credit-memo tests stay green).
2. `recurring_invoice` protection for invoices (delete, undo, redo, money edits) and the ledger indexes migration (with snapshot). *Integration (TC-SALES-056):* each refused path returns `409 recurring_invoice`, the ledger row keeps its `invoice_id`, and a header-only invoice update (notes, due date) still succeeds; an invoice with no ledger row is deleted and undone as before.
3. Worker, `database.ts`, CLI, schedule. `runRecurringInvoicing` with the per-tenant context and system-actor command context; schedule registration from `seedDefaults` and `runtime.ts`; `optionalRequires: ['scheduler']`. *Unit:* the schedule id passes the scheduler's `z.uuid()` validator; `runtime.ts` swallows and logs a registration failure; the job provider matches only `sales-recurring-invoicing` / `sales:recurring-invoicing`. *Integration (TC-SALES-058):* a monthly order whose start was two anniversaries ago (created through the internal command, bypassing the quote guard) gets two invoices issued today through the CLI, each with its period in metadata, `orderLineId` links, order adjustments on every invoice, and totals equal to `salesCalculationService`'s; a second run issues nothing; two concurrent runs issue each period once; a removed recurrence is skipped; `--limit 1` issues one period and leaves the next for the follow-up run; the run succeeds with the database runtime enabled.
4. Events, re-emission, completion. *Integration (TC-SALES-058):* `invoice_issued` is emitted once per period with the declared payload; with the enqueue forced to fail, `events_emitted_at` stays unset and the next run re-emits once; a 3-period order is `completed` after its third period ends and emits `completed` once.
5. Concurrency. *Integration (TC-SALES-058):* the test holds the order row lock while a worker run waits, commits a payment, and checks the run then issues the period without deadlock (pattern of TC-SALES-053).
6. Upgrade-notes fragment for 2a.

### Phase 2b — money and deferred Phase 1 items
1. `lib/recurringMoney.ts`: allocation (R12), invoice recompute, recurring order recompute; branches in `recomputeOrderPaymentTotals` and `applyOrderTotals`. *Unit:* allocation oldest-first with splits and remainder; recompute with payments, refunds and credit memos; outstanding floors at zero. *Integration (TC-SALES-060):* after month 1 is paid, the order's outstanding and the resolver's amount due equal month 2's invoice; a payment larger than all unpaid invoices leaves an order-level remainder that is applied to the next issued invoice; payment update, delete, undo and redo recompute both invoices and order; a header-only order update on a locked order keeps the derived outstanding.
2. Credit memos and outstanding (R13). Also fix two defects on this path: the undo of `sales.credit_memos.delete` re-inserts the memo with `em.create` under its existing id while the soft-deleted row still exists (restore it by clearing `deletedAt` instead), and `sales.credit_memos.create` checks the invoice with a raw `em.findOne` (use `findOneWithDecryption` with tenant and organization). *Integration (TC-SALES-060):* a credit memo reduces its non-recurring invoice's outstanding by its gross, floored at zero, and its delete and undo restore exactly the recorded amount; a credit memo on a generated invoice is applied through the recompute.
3. Resolver and new-orders label. *Unit:* `resolveOrderTotal` returns the oldest unpaid invoice's outstanding for a recurring order and is unchanged for others. *Integration:* a payment session for a recurring order with the per-period total as amount is accepted only when it equals the oldest unpaid invoice.
4. `GET /api/sales/orders/{id}/recurrence`, orders-list *Recurring* column and filter, scheduler banner. *Integration (TC-SALES-060):* the `GET` returns periods with invoice numbers, `outstanding`, and the scheduler flags; `404` for an order without a live recurrence; a user from another organization gets `404`; `?recurring=true` lists only recurring orders. *Playwright (TC-SALES-061):* the list shows the column and filters by it; the banner appears when the schedule is inactive and disappears once it is active.
5. Upgrade-notes fragment for 2b (behaviour changes 1 and 3).

### Phase 3 — cancellation
1. Migration for `sales_settings.recurring_cancel_settlement` (with snapshot); `settlementFor`; `lib/recurringSettlement.ts`. *Unit:* every settlement for today, past and future dates, including the boundaries below; credit-memo lines and totals per factor equal `salesCalculationService`'s.
2. `sales.orders.recurrence.cancel` and the preview route; `recurring_invoice` protection for credit memos. *Integration (TC-SALES-062):* today + prorate → credit memo for the remainder; past date → later issued periods credited in full; **future date** + prorate → billing continues, the final period is issued prorated, then `cancelled`; future + `credit_full` → the final period is not issued; moving a pending cancellation earlier re-settles; a later date → `409 recurring_order_cancel_later`; **boundaries** — `effectiveOn` equal to a period start with `keep` issues nothing for that period and no credit for the one before it, and `effectiveOn` the day after a period's last day behaves the same; a repeat call with the same idempotency key returns the stored result; another key → `409 recurring_order_already_cancelled`; a stale `scheduleVersion` → `409 recurring_order_stale`, also through a direct `commandBus.execute`; without `sales.credit_memos.manage` → `403`; undo of the cancel and of its credit memos is refused; the preview's credit memos equal the ones the command then creates; a registered mutation guard can block the route.
3. Settings default and cancel dialog; the stop-status messages point to *Cancel recurring order*. *Integration (TC-SALES-062):* `GET`/`PUT /settings/recurring`, including the stored number formats being kept and a stale `updatedAt` → `409`. *Playwright (TC-SALES-063):* the dialog previews the credit, `Cmd/Ctrl+Enter` creates it and `Escape` closes without writing; the section then shows *Cancelling* or *Cancelled* with the credit memo number; a viewer without the features does not see the action.
4. Upgrade-notes fragment for Phase 3; move the spec to `implemented/` once all phases have shipped.

## Final Compliance Report — 2026-12-16 (Phases 2–3)

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| sales AGENTS.md | `salesCalculationService` for document math | Compliant | Invoice and credit-memo totals, proration per line with tax; the cancel preview is computed on the server |
| sales AGENTS.md | Quote → Order → Invoice; channel scoping | Compliant | Recurrence rides on existing documents and the order's channel |
| sales AGENTS.md | Never skip configured workflow states | Compliant | Status changes that would bypass the recurrence are refused (R10) |
| core AGENTS.md / root | Commands for writes; never bypass command side effects | Compliant | The worker and cancel dispatch `sales.invoices.create` / `sales.credit_memos.create` through the bus in ambient transaction mode, so cache, events and indexing run after commit |
| core AGENTS.md | Commands are undoable | Compliant | Generated documents refuse undo explicitly (`recurring_invoice`); cancel is declared non-undoable (R14) |
| core AGENTS.md | Idempotent workers via `@open-mercato/queue`; domain writes through commands | Compliant | Ledger key, order + recurrence row locks, enqueue-then-stamp re-emission, per-run limit |
| core AGENTS.md | Custom write routes run mutation guards | Compliant | Cancel and settings routes call `runRouteMutationGuards` / `runAfterSuccess`; the worker's commands are not HTTP writes |
| core AGENTS.md | Per-method route metadata, `openApi`, zod validation | Compliant | All new routes |
| root AGENTS.md | Tenant/organization scoping; `findWithDecryption` | Compliant | `where` filters by tenant and organization; worker runs each recurrence in its tenant database context |
| core AGENTS.md | Encryption / privacy | Compliant | No new PII; no new columns on the recurrence tables; `sales_settings` column is configuration |
| scheduler lessons | Same-module schedule targets; valid deterministic ids | Compliant | `sourceModule: 'sales'`, worker in `sales/workers/`, v5 id with validator test |
| root AGENTS.md | Optimistic locking on editable entities | Compliant | `scheduleVersion` on cancel (checked in the command); `updatedAt` on the settings route |
| root AGENTS.md | Money value objects for new monetary values | Compliant | No new money columns; new response amounts are `MoneyInput` |
| ui AGENTS.md / root | Guarded mutations, `apiCall`, i18n, dialog shortcuts, DS tokens | Compliant | Dialog writes through `useSalesDocumentMutation`; `sales.recurring.*` keys in all locales; `<Alert>`, `<StatusBadge>` |
| BACKWARD_COMPATIBILITY.md | Additive surfaces; behaviour changes documented | Compliant | Four behaviour changes in `upgrade-notes/unreleased/` fragments per PR |
| root AGENTS.md | Integration coverage for every new API and UI path | Compliant | TC-SALES-056, 058, 060–063 |
| root AGENTS.md | Ask before cross-module or contract changes | Pending | R11–R15 adopt the audit's recommended options and need the sales maintainers' confirmation on the spec PR; the spec stays within `sales` plus the optional `scheduler` |

## Changelog

### 2026-10-21
- Initial specification from the property-management review: recurrence on quotes and orders, anniversary invoicing in advance, cancellation with an organization-default settlement (R1–R7, decided with the maintainer).
- Revised after an adversarial review (maintainer decisions R8–R10): pay per invoice with derived order totals; adjustments apply to every period; a recurring quote cannot be accepted after its start date; only *Cancel recurring order* stops a recurring order. Future-dated cancellations keep billing until the cutoff (`cancelling`) and settle the final period when it comes due; the worker dispatches the invoice and credit-memo commands on its own transaction instead of bypassing the bus; one system-scope schedule covers existing deployments; recurrence row locking shared by cancel and worker; explicit anchor day; idempotent cancel; issue date is the actual issue day; invoices generated by a recurrence cannot be deleted; credit memos reduce invoice outstanding.

### 2026-10-22
- Review of #7765 by `om-auto-review-pr`: the single-deployment `TZ` assumption is documented in Architecture → Time and as a Risks row (mirroring the property-management spec); the system schedule's registration now cites `seedDefaults` (`customer_accounts/setup.ts` `registerDomainSchedules`) plus worker start, with no tenant-creation hook; the recurring-order branch of `resolveOrderAmountDue` is marked as new logic.

### 2026-10-26
- From the review of #7472: `effectiveOn` is defined as the first day no longer served (decision R4 and the overview reworded to match); the final period is the one containing it that starts before it, so a cancellation at a period start settles nothing and `keep` can never bill a cut-off period (boundary tests added); a cancellation with no final period becomes `cancelled` at the cutoff. "Today" is computed in Node and passed to SQL; deployments set `TZ` to the business timezone.
- Phase 1 implemented (`feat/sales-recurring-orders-phase1`):
  - The migration creates all three tables with their full columns now, so Phases 2 and 3 need no further schema change. Only test fixtures write ledger rows until the worker ships.
  - `recurrence` is accepted on quote and order create and update (`null` removes it) and carried through `convert_to_order`. Undo snapshots, restores and staleness checks include it, and a restored `scheduleVersion` never moves backwards.
  - Converting, publicly accepting or sending a recurring quote is refused once its start date has passed (`422 recurring_quote_started`) or when it has no lines (`422 recurring_quote_no_lines`).
  - The locks (`recurring_order_locked`), status guard (`recurring_order_use_cancel`, including status changes made through payment and shipment commands) and delete guard (`recurring_order_invoiced`, under the recurrence row lock) are in place.
  - List, detail and PUT responses carry the persisted `recurrence` or null when no schedule is configured. POST includes the field when it creates a schedule. The object includes the schedule, derived dates, the order schedule version and the `locked` flag. The UI refetches the document after saving.
  - UI: the create form has a recurrence section with a live date preview; quote and order details have a *Recurring billing* section (spot `sales.document.detail.{kind}:details`) with an edit dialog until the first invoice; the public quote page and quote email show the schedule line.
  - Proration uses exact integer day arithmetic, because the shared decimal toolkit (#7324) is not on `main` yet.
  - Deferred to Phase 2: `GET /api/sales/orders/{id}/recurrence`, the orders-list *Recurring* column and filter, and the missing-scheduler banner.
  - Until Phase 3, an unbilled recurring order cannot be set to canceled or on hold; the way out is removing its recurrence or deleting the order.
  - Line references in this spec to `documents.ts` are approximate: `convert_to_order` handles `ctx.transactionalEm` at `const callerEm = ctx.transactionalEm` (~6814) and `return runConversion(callerEm)` (~7168) as of this phase.
  - Integration coverage: TC-SALES-045 (create, update, convert and the start-date guards), TC-SALES-046 (locks and status guards), TC-SALES-052 (UI).

### 2026-10-29
- From the review of #8008:
  - Returns are locked like line and adjustment edits: `sales.returns.create`, `sales.returns.delete`, and the undo and redo of a return are refused with `409 recurring_order_locked` once the order has an issued period. A return changes the order total through credit adjustments, which R5 forbids after billing starts. Header-only edits (`sales.returns.update`) are still allowed.
  - The undo staleness check compares the recurrence without `scheduleVersion`. Each undo bumps the version on purpose, so comparing it made the next undo in a chain fail as stale. Schedule, status, next period and cancellation fields are still compared.
  - The migration was checked by rolling it down and up on a migrated database: down drops the three tables and leaves existing sales data unchanged; up restores the same tables, unique constraints and foreign keys.
  - Integration coverage: TC-SALES-046 adds a return on a locked order (create, delete and undo refused, order total unchanged) and two edits undone in sequence.
- From the re-review of #8008:
  - Every recurrence query filters by tenant and organization in its `where` clause, not only through the decryption scope: the quote and order recurrence lookups, the period check, the delete guard's locked lookup, and the list enrichment. The list enrichment filters by the organizations the list covers, using the same rule as the tag and channel enrichments.
  - TC-SALES-048 runs the migration in a throwaway schema. That schema copies the structure of the four sales tables the migration references and holds a quote and an order created for the test. The test checks the three tables, both unique constraints on the recurrence tables, the period unique constraint and all five foreign keys. It checks that duplicate quote, order and period keys are rejected, along with a recurrence for an unknown order and deleting an order that has periods. It checks that down removes only the new tables and leaves the sales rows unchanged, and that up applies again after rollback.

### 2026-10-30
- Merged `main`, which moved order line and adjustment writes into `writeLockedOrderGraph` and made order updates and returns lock the order row. The recurrence lock now runs inside those locked transactions. Order updates also refuse a `totalsMode` change or externally supplied header totals on a locked order, because both change what is billed.

### 2026-10-31
- Merged `main`, which added the batch line command `sales.orders.lines.upsert_many` (`POST /api/sales/order-lines/batch`) and locked the order row in `sales.orders.delete`. The batch command refuses a locked order with `409 recurring_order_locked` like the per-line command; its undo goes through the same order-graph undo, which already refuses once a period is issued. The delete guard now runs after the order row lock. TC-SALES-046 covers batch edit and batch delete on a locked order.

### 2026-11-03
- Merged `main`. From pkarw's re-reviews of #8008:
  - Status and recurrence are validated together: order create, and an update that sets the status, the recurrence or both, refuse with `409 recurring_order_use_cancel` when the order would be canceled or on hold with an unfinished recurrence. Payment update and shipment create/update run the check after locking the order row (and re-reading the order), so a recurrence committed by another writer in between is seen.
  - Removing an order recurrence marks the row deleted (`deleted_at`) instead of deleting it. Adding it back, and undo, continue from the stored `schedule_version`, so remove → undo → redo never makes a used version current again.
  - `POST /api/sales/quotes/send` locks the quote row, re-reads the quote, and checks the recurrence and line count inside the transaction that stores the send state.
  - An order update that sends back the current schedule is not treated as a recurrence change, so it is accepted on a locked order.
  - TC-SALES-053 covers the combined payloads, coordinated two-writer races for payment, shipment and quote send (the test holds the row lock, commits the competing write while the request waits, then checks the refusal), and schedule versions across remove, undo and redo. TC-SALES-046 covers the echoed schedule.

### 2026-11-07
- Merged `main`. From pkarw's and haxiorz's re-reviews and the QA run on #8008 (issues #8963–#8965):
  - `sales.quotes.convert_to_order` checks the status and recurrence of the order it would create, under the quote lock and before anything is written, so a canceled or on-hold recurring quote is refused with `409 recurring_order_use_cancel` and stays as it was. Conversion of quotes without a schedule is unchanged.
  - The `recurring_order_use_cancel` message no longer points to *Cancel recurring order*, which phase 1 does not have. It says a canceled or on-hold order cannot keep a schedule and asks to remove the schedule first. The code is unchanged.
  - Deleting an order, and undoing an order create or a conversion, mark the order recurrence removed instead of deleting it, and `order_id` loses its foreign key (edited in the unreleased migration) and becomes a plain `orderId` column on the entity, so removing an order never rewrites the loaded recurrence. Undo of an order delete therefore continues from the stored `schedule_version`, and conversion reuses a removed row of the same order id.
  - The `recurring_order_invoiced` message no longer ends with "Cancel it instead.": cancelling is refused for an order with issued invoices until the Phase 3 cancel action ships. The code is unchanged.
  - `Migration20261107120000_sales_order_recurrences_drop_order_fk` drops the order foreign key on databases that ran an early build of the recurring-orders migration (such as the QA environment), so retired rows survive there too. TC-SALES-048 checks it is a no-op without the key and drops it when present.
  - The integration specs were renumbered because `main` added its own TC-SALES-047 and TC-SALES-049: the recurring UI spec is now TC-SALES-052, the integrity spec TC-SALES-053. TC-SALES-053 adds the canceled-quote conversion, the repeated order delete → undo → redo and the quote conversion → undo → redo regressions; TC-SALES-046 expects the removed row after an order delete.

### 2026-11-09
- From the QA retest of #8008 (issue #9065):
  - The *Recurring billing* dialog saves through the sales document guarded mutation (`useSalesDocumentMutation`), so record locking sees the write and the next status change or conversion on the same page no longer opens a false conflict.
  - The shared `Switch` primitive no longer toggles on Enter or Space held with Cmd, Ctrl or Alt, so Cmd/Ctrl+Enter in a dialog submits the switch's current value instead of flipping it first.
  - Setting a recurring order with issued invoices to canceled or on hold is refused with the new `409 recurring_order_invoiced_stop`, whose message no longer asks to remove a schedule that is locked. Orders without periods keep `recurring_order_use_cancel`. TC-SALES-046 covers both statuses on a locked order.
- From the re-review of #8008: recording a payment could still change the payment method of an invoiced recurring order. `sales.payments.create` copies the payment's method onto an order that has none, and its undo and redo restore or re-apply that copy, all without the R5 check that `sales.orders.update` applies to `paymentMethodId`/`paymentMethodCode`. They now skip the order's payment method once the order has an issued period; the payment itself is still recorded, undone or redone. TC-SALES-046 covers payment create on a locked order, undo after billing and redo after billing.

### 2026-11-17
- Merged `main`. From the reviews of #8008:
  - TC-SALES-054 covers record locking in the browser with optimistic record locks on for `sales.order` and `sales.quote`: a status change and a quote conversion right after a schedule save go through without a false conflict, and a second tab opened before those saves still gets a real conflict. It lives in core with `dependsOnModules: ['sales', 'record_locks']`, so it runs only where record locks are enabled.
  - The *Frequency* and *Start date* labels in the recurrence fields are linked to their controls, and their validation messages are the controls' accessible descriptions.
  - `startsOn` and every other recurrence date must be a real calendar date from 1900 on. `0000-01-01` used to pass validation and fail with a 500 when stored; it is now refused with `sales.recurring.errors.invalidStartsOn`.
  - TC-SALES-052 submits the create form for a quarterly quote with six periods and for an open-ended one, and checks the stored `recurrence` (`periodCount: null` when open-ended). The TC-SALES-046 delete test cleans up its order if it fails before the delete.

### 2026-11-20
- Quote send resolves and validates To and CC against the locked quote. Delivery uses that quote and its schedule after commit. The send OpenAPI schema documents both recurring quote refusals alongside the acceptance schema.
- Quote and order detail reads expose the actor's manage capability in the document organization. The recurring billing section remains visible to viewers and enables editing only when that capability is granted and the schedule is unlocked. HTTP recurrence writes require manage capability in the target organization, even when the request is scoped to multiple organizations.
- Quote and order writes return the saved recurrence. PUT returns null when there is no schedule, including after removal. Updates record an audit delta for changes to the editable schedule fields.
- TC-SALES-045 checks create, replacement and removal write responses. TC-SALES-052 covers read-only access, TC-SALES-053 covers concurrent recipient removal, and TC-SALES-055 exercises recurrence and issued-period access across organizations and tenants.

### 2026-11-24
- QA on #10141 (#10468–#10473): the status guard covers rejected recurring orders and quote conversions. The public quote explains why acceptance closed and retains the quote details. Document summaries, the public quote, and the email label totals by billing interval.
- Removing an existing schedule asks for confirmation before resetting the form to one-time billing. Saving still applies the change. Record-lock conflicts describe both schedules in the viewer’s language. A return refused on an invoiced recurring order directs the user to issue a credit memo.
- TC-SALES-045/052 cover getting and opening a late quote, including a page left open across the cutoff. TC-SALES-046 checks the credit memo guidance, TC-SALES-052 checks confirmation and interval labels, TC-SALES-053 checks rejected status writes and conversions, and TC-SALES-054 checks the schedule conflict presentation. The quote send unit test checks the rendered email total.

### 2026-12-10
- Classified the three reference-only recurrence schedule/ledger tables in `sales/privacy.ts` without expanding the legacy baseline or changing financial-history retention; added a schema-change assessment guard.
- Integrated the latest main's address custom-field snapshots and uncached detail reads while preserving recurring schedule responses, scoped manage access, and undo/redo snapshots.

### 2026-12-16
- Revised Phases 2–3 after the pre-implementation audit (`.ai/specs/analysis/ANALYSIS-2026-10-21-sales-recurring-orders.md`):
  - Decisions R11–R15 adopt the audit's recommended options, pending maintainer confirmation: no dashboard analytics change in Phase 2 (the new-orders widget labels per-period amounts); oldest-first allocation of unallocated payments; credit memos reduce invoice outstanding (recompute for generated invoices, subtract-and-restore for others); cancellation is not undoable; removed recurrences are never purged (the Phase 2 purge step is dropped).
  - The invoice and credit-memo commands use the bus's ambient transaction mode (`transactionLifetime` + `beforeTransactionalWrite`), not the legacy mode `convert_to_order` uses, so caches, events and indexing run after the worker commits and the action log records generated documents.
  - Undo, redo, delete and money edits of invoices and credit memos linked to a period are refused with `409 recurring_invoice`, because the ledger's `ON DELETE SET NULL` would otherwise turn an undone invoice into a silently skipped period.
  - The worker scans in a maintenance database context declared in a new `sales/database.ts` and handles each recurrence in its own tenant context, with a system-actor command context and a per-run limit. Mutation guards apply to the HTTP routes, not to the worker's commands; the text no longer claims otherwise.
  - Schedule registration names the module `runtime.ts` hook, the same-module `sourceModule` rule and v5 deterministic ids; `index.ts` declares `optionalRequires: ['scheduler']`.
  - One lock order for all writers: order row, recurrence, invoices.
  - Money: allocation rule, invoice and recurring-order recomputes and their triggers; the resolver change is limited to `resolveOrderTotal`.
  - Phase 3 gains a server-side preview route used by the dialog, the cancel command checks `scheduleVersion` under its own lock, and `sales_settings.recurring_cancel_settlement` gets its own migration (Phase 1 did not add it). Phase 2 adds indexes on the ledger's `invoice_id` and `credit_memo_id`.
  - The items Phase 1 deferred (recurrence `GET` with scheduler flags, orders-list column and filter, banner) are in Phase 2b. Phase 2 is split into 2a and 2b. Integration tests are assigned TC-SALES-056, 058 and 060–063. Behaviour changes are documented in `upgrade-notes/unreleased/` fragments rather than `UPGRADE_NOTES.md`.
  - Phase 2 checks and fixes the `orderLineId` mapping of invoice and credit-memo lines, which probably never stored the order-line link.

- Implemented Phases 2–3 in one PR (maintainer request):
  - Backend: `lib/recurringMoney.ts`, `recurringDocuments.ts`, `recurringSettlement.ts` (`settlementFor`, `planCancellation`), `recurringInvoicing.ts`, `recurringCancellation.ts`, `recurringSchedule.ts`, `recurringRouteContext.ts`; `commands/recurrence.ts`; `workers/recurring-invoicing.ts`; `database.ts`; `runtime.ts`; ambient-transaction support and `recurring_invoice` protection in the invoice and credit-memo commands; the credit-memo outstanding rule; the order-line link fix; the credit-memo delete-undo fix; `Migration20261216120000_sales_recurring_invoicing`.
  - Implementation choices recorded in the text above: the queue is `sales-recurring-invoicing` (hyphenated, like every other queue); payments are applied to recurring invoices as a recomputed projection rather than by rewriting allocation rows; the orders list offers *Recurring only* (`recurring=true`; the API also accepts `recurring=false`); order-level adjustments are reflected in the generated invoice's header totals; the CLI accepts `--order` so an operator (and the integration tests) can invoice one order.
  - UI: the *Recurring billing* section shows periods, outstanding, the scheduler banner and *Cancel recurring order*; the cancel dialog previews through the preview route; the settings page has *Recurring orders*; the orders and quotes list has the *Recurring* column and filter; the new-orders widget labels recurring amounts per period.
  - Tests: unit tests for the planner, the money projection, the document builder, the schedule and the job provider, plus undo refusal; integration specs TC-SALES-056, 058, 060, 061, 062 and 063.

### 2026-12-21
- QA round on PR #12879 (issues #13502–#13506):
  - An allocation that names only an invoice of the payment's order is stored against that order, so the per-invoice split pays the named invoice instead of the oldest (#13502, R12).
  - The cancel preview and cancel routes reject an `effectiveOn` after `9998-12-31` with the effective-date validation error, because the billing period containing a later date can end past year 9999 (#13503).
  - The cancel dialog enables Confirm only while a preview for the current inputs is shown without error (#13505).
  - *Ends on* shows the last served day of a pending or completed cancellation instead of *No end date* (#13506).
  - Links from the billing periods to their invoice and credit memo (#13504) move to the follow-up spec `2026-12-21-sales-invoices-credit-memos-backend-ui.md` (#100): the backend has no invoice or credit-memo view to link to. UI/UX and TC-SALES-063 now say *numbers*, not *links*; see Follow-ups.

## Implementation Status

| Phase | Status | Date | Notes |
|-------|--------|------|-------|
| Phase 1 — Recurrence on quotes and orders | Done | 2026-11-24 | #10141 |
| Phase 2 — Invoicing and money | Done | 2026-12-16 | One PR with Phase 3 |
| Phase 3 — Cancellation | Done | 2026-12-16 | One PR with Phase 2 |
- From the independent review of the implementation (no Critical or High findings): the cancel dialog takes the organization default from the recurrence `GET` (`defaultCancelSettlement`) instead of the settings route, so users without `sales.settings.manage` still get it; the payment projection leaves out allocations to other invoices of the order, returns an explicit allocation's excess to the pool, and orders invoices by period index; the amount a credit memo took off an invoice (`metadata.appliedToInvoiceOutstanding`) is server-owned (stripped from caller input, kept on update); credit memos lock their invoice `FOR NO KEY UPDATE` so concurrent memos do not deadlock on the foreign-key share lock; updating a manual credit memo on a recurring invoice recomputes it; a follow-up invoicing run is queued only when the run's budget was used up by issued or skipped periods.
