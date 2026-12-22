# Pre-Implementation Analysis — Sales Recurring Orders, Phases 2–3

| Field | Value |
|-------|-------|
| **Spec** | `.ai/specs/2026-10-21-sales-recurring-orders.md` |
| **Scope audited** | Phase 2 (invoicing and money) and Phase 3 (cancellation); Phase 1 shipped in #10141 |
| **Audited at** | 2026-12-16, `main` @ `1b70c84298` |
| **Earlier audit** | None (`ANALYSIS-2026-10-21-sales-recurring-orders.md` did not exist) |
| **Initial verdict** | **No-go as written.** The design is sound, but the spec has 4 Critical and 7 High findings. Each one changes what an implementer would build. All of them can be fixed with a short spec revision. None needs a redesign. |
| **Re-audit verdict (after the 2026-12-16 revision)** | **Conditional go.** All Critical, High and Medium findings are resolved in the spec (see Re-audit below). The one condition: the sales maintainers confirm decisions R11–R15 when the revised spec is reviewed, because they were adopted from this audit's recommendations, not decided with a maintainer. |

## Executive Summary

The core of Phases 2–3 holds up: the ledger, the row lock, one transaction per period, and dispatching through the command bus. Phase 1 already created every column on the three recurrence tables. The code the spec relies on does not behave the way the spec assumes in four places:

1. **The invoice and credit-memo create commands ignore caller transactions.** The bus has two caller-transaction modes. Only one of them, ambient mode, gives "post-commit work runs after the caller commits". The spec does not name a mode.
2. **Undoing a generated invoice silently unbills a period.** The undo of `sales.invoices.create` hard-deletes the invoice. `sales_recurring_periods.invoice_id` is `ON DELETE SET NULL`, so the period row then looks skipped and is never billed again.
3. **The worker cannot run under the database runtime as designed.** A system-scope job carrying no tenant id fails unless sales declares a `maintenance` job provider. Sales has no `database.ts`.
4. **There is no allocation or recompute machinery for "pay per invoice" (R8).** Invoices' `paidTotalAmount` and `outstandingAmount` are caller-supplied and never recomputed. A payment without explicit allocations gets one order-level allocation (`invoiceId: null`). The spec says "payments are allocated to invoices" but gives no rule.

Analytics (R8, last bullet) has no feasible design in the spec. The dashboard aggregation engine reads a single table. The Phase 3 cancel dialog previews credit amounts, but the spec has no API that computes them.

## Spec Completeness

| Section | Status | Notes |
|---------|--------|-------|
| TLDR, Overview, Problem, Proposed Solution | Complete | |
| Architecture | Partial | Transaction mode, lock order, database-runtime context and the worker-start hook are missing (C1, C3, H2, H4) |
| Data Models | Partial | Spec claims "Phases 2 and 3 need no further schema change". `sales_settings.recurring_cancel_settlement` does not exist, and ledger FK columns have no index (M3) |
| API Contracts | Partial | No cancel-preview contract (H6). The banner needs scheduler state from the recurrence `GET` (H5) |
| UI/UX | Complete for intent | Dialog write path is not stated (H3) |
| Risks & Impact Review | Partial | Undo of generated documents, the database runtime, deadlocks and analytics cost are not covered |
| Migration & Backward Compatibility | Partial | Points to `UPGRADE_NOTES.md`. The repo uses `upgrade-notes/unreleased/` fragments (M5) |
| Phasing / Implementation Plan | Partial | Items Phase 1 deferred to Phase 2 are missing from the Phase 2 plan (H5). The purge step is undefined (H7) |
| Integration coverage | Partial | No tests for undo refusal, the database runtime, allocation FIFO, the preview, the banner or the list column |
| Final Compliance Report, Changelog | Present | The Compliance Report is dated 2026-10-21 and has not been refreshed for Phases 2–3 |

## Codebase Inventory (what exists today)

- **Entities:** `SalesOrderRecurrence` (`data/entities.ts:2180`) has every schedule, state and cancel field. `SalesRecurringPeriod` (`:2254`) has `invoice`, `billedFactor`, `creditMemo`, `creditedFactor`, `eventsEmittedAt` and a unique `(order_id, period_index)`. `SalesSettings` (`:803`) has **no** `recurring_cancel_settlement`.
- **Library:** `lib/recurrence.ts` has `anniversary`, `periodBounds`, `endsOn`, `localToday`, and `prorationFactor(effectiveOn, period)` (2 arguments, not the spec's 3). There is no `settlementFor`. `lib/recurrenceStore.ts` and `lib/recurringOrderGuard.ts` hold six error codes; `recurring_invoice` and `recurring_order_already_cancelled` are missing.
- **Commands:** `sales.invoices.create` (`commands/documents.ts:11503`) and `sales.credit_memos.create` (`:12076`) use `em.fork()` and never read `ctx.transactionalEm`. They store caller totals without `salesCalculationService`. Their `captureAfter` reads from a new fork.
- **Events:** `sales.invoice.*` and `sales.credit_memo.*` are declared with no subscribers. No `sales.recurring_order.*` events exist.
- **Routes:** there is no `api/orders/[id]/*`. The settings precedent is `api/settings/order-editing/route.ts`: per-method metadata, `runRouteMutationGuards`, and merging the number formats into the payload.
- **ACL:** `sales.credit_memos.manage` and `sales.settings.manage` exist. No new features are needed.
- **UI:** the recurrence section widget is `widgets/injection/recurrence-section/widget.client.tsx` (spots `sales.document.detail.{order,quote}:details`). Its status map already has `cancelling`. The orders list is `components/documents/SalesDocumentsTable.tsx`, with `tableId` `sales.orders`. There are 54 `sales.recurring.*` keys in en/de/es/pl/ko and no cancel, settings or banner keys.
- **Scheduler and worker:** sales has no `workers/`, no `runtime.ts`, no `database.ts`, no `optionalRequires: ['scheduler']` and no recurring CLI command.
- **Tests:** TC-SALES-045/046/048/052/053/054/055 cover Phase 1. The highest sequential number is TC-SALES-059.

## Findings

### Critical

**C1. The caller-transaction mode for `sales.invoices.create` and `sales.credit_memos.create` is not specified, and the obvious copy of `convert_to_order` is the wrong one.**
- The command bus has two modes. **Legacy mode** passes `transactionalEm` without `transactionLifetime`, and is what `convert_to_order` uses (`documents.ts:8277`, `8666–8671`). In legacy mode the bus runs cache invalidation, after-interceptors and `flushCrudSideEffects` *before the caller commits* (`command-bus.ts:1198–1227`). That is why `convert_to_order` defers its own index work by hand.
- **Ambient mode** passes `transactionLifetime` and requires `ctx.beforeTransactionalWrite`. It defers all post-commit work to the end of the lifetime (`command-bus.ts:800–818`, `1236–1255`).
- Both commands also capture `after` from a new fork (`documents.ts:11686`). Inside an uncommitted worker transaction that read finds no invoice, so `buildLog` returns null and **no action-log entry or undo is recorded**. That breaks the spec's "the command keeps its action log".
- **Fix:** name ambient mode in Architecture and in Phase 2 step 1. Read `captureAfter` through the caller's manager. Add tests: (a) a rollback leaves no invoice, no event and no cache invalidation; (b) a commit leaves exactly one action-log entry with a usable `after` snapshot.
- **Note:** in ambient mode the `uses_counter` numbering path runs its `UPDATE` inside the worker transaction. Numbers become gap-free for the worker, but the counter row stays locked for the length of each per-period transaction. That is acceptable with concurrency 1 and short transactions; the spec should say so.

**C2. Undo and redo of generated invoices and settlement credit memos can unbill or double-credit a period.**
- The undo of `sales.invoices.create` hard-deletes the invoice (`documents.ts:11705–11724`). Because the ledger FK is `ON DELETE SET NULL` (`Migration20261026120000…:20`), the period keeps its row with `invoice_id = null`, which the spec defines as "skipped by a cancellation". The worker never bills it again. Redo then recreates an invoice with no ledger link.
- The same applies to `sales.credit_memos.create` undo and `sales.credit_memos.delete` on a cancel credit memo (`credit_memo_id` is also `SET NULL`).
- `sales.invoices.update` can still overwrite `outstandingAmount`/`paidTotalAmount`/totals on a generated invoice, which contradicts R8's derived money.
- The spec says nothing about undo of `sales.orders.recurrence.cancel` itself. The repo rule is that writes are undoable commands or are declared non-undoable.
- **Fix:** add to "What is locked":
  - undo of `sales.invoices.create` and `sales.credit_memos.create` is refused for ledger-linked documents with `409 recurring_invoice`;
  - so are `sales.credit_memos.delete` and changes to totals, paid or outstanding through `sales.invoices.update`;
  - the cancel command is non-undoable, or define its undo.
- Add tests for each refusal, and for the period still being linked afterwards.

**C3. The system-scope worker fails under the database runtime, and its per-tenant execution context is unspecified.**
- With the database runtime on, `resolveDeclaredDatabaseJobContext` needs a tenant UUID unless the owning module declares a job provider (`shared/lib/db/declarations.ts:105–115`). Sales has no `database.ts`.
- The spec's single cross-organization scan, followed by per-period commands, needs two things:
  - a `maintenance` provider for the `sales.recurring_invoicing` queue (precedent: `payment_gateways/database.ts`);
  - for each due recurrence, a fresh tenant context and request container (precedent: `runPaymentMaintenanceTenant`).
- The command context should follow `warranty_claims/workers/sla-escalation-sweep.ts:267–277`: `auth: null`, `systemActor: true`, `tenantId`, `selectedOrganizationId`, `organizationIds: [orgId]`.
- **Fix:** add these to Architecture and to Phase 2 step 2, with an integration or unit test of the worker under `isDatabaseRuntimeEnabled()`.

**C4. "Pay per invoice" (R8) has no allocation rule and no invoice recompute.**
- Today nothing computes invoice money. `SalesInvoice.paidTotalAmount`/`outstandingAmount` are written only from caller input (`documents.ts:11584`, `11804`). `sales.payments.create` without `allocations` creates one allocation with `invoiceId: null` (`commands/payments.ts:808–821`). `recomputeOrderPaymentTotals` (`payments.ts:392–471`) derives order outstanding as `grandTotalGross − paid + refunded`. `applyOrderTotals` (`documents.ts:4307`) re-derives it on every order update, and header-only `sales.orders.update` stays allowed on a locked order, so it would overwrite derived values.
- The spec must define:
  - (a) the **allocation rule** for recurring orders when the caller sends no allocations. The recommendation is oldest unpaid invoice first, split across invoices, with any excess left as an order-level allocation (customer credit);
  - (b) **`recomputeInvoicePaymentTotals`**: paid = allocations to the invoice; outstanding = `max(gross − paid − credit memos, 0)`. Name the triggers: payment create/update/delete and their undo/redo, credit memo create/delete/undo, and invoice create;
  - (c) a recurring-order branch in **both** `recomputeOrderPaymentTotals` and `applyOrderTotals`;
  - (d) whether "credit memos reduce outstanding" for **non-recurring** invoices is a recompute, which overwrites caller-supplied `outstandingAmount`, or a decrement. This is a cross-cutting behaviour change and needs its own upgrade-notes entry.
- The resolver change (`resolveOrderTotal` → oldest unpaid invoice) is the only payment-gateway touchpoint (`payment_gateways/lib/order-amount-reconciliation.ts:90–118`). Gateways never create `SalesPayment`s, so "gateways charge the oldest unpaid invoice" means the session amount check only. The spec should say that.

### High

**H1. Analytics (R8) as specified cannot be built on the current engine.**
- `dashboards/lib/aggregations.ts` builds `FROM <single table>`, with no joins and no base predicate per entity.
- Five widgets (revenue-kpi, revenue-trend, aov-kpi, top-customers, sales-by-region) hard-code `grandTotalGrossAmount` on `sales:orders`. The new-orders widget shows `order.grandTotalGrossAmount`.
- Options:
  - (a) a SQL view that UNIONs non-recurring orders with recurring orders' invoices, registered as a new analytics `tableName`;
  - (b) a projected invoiced-total column on `sales_orders`, maintained by the worker and the money recompute. It must use `MoneyColumns` (`money:check-new-code` flags a new numeric `*_total`), plus a migration;
  - (c) defer invoiced-revenue analytics to a follow-up, and in Phase 2 only label a recurring order's amount as per-period in the new-orders widget.
- **Decision needed.** The recommendation is (c) for Phase 2, with (b) as the follow-up.

**H2. "Registered on every worker start" names no hook, and the actual hook has sharp edges.**
- The supported hook is a module-root `runtime.ts` (`ModuleRuntime`, `roles: ['worker']`). It is started only by `mercato queue worker --all` (`cli/src/mercato.ts:2299–2317`), and a throw or timeout in `start` stops the whole process (`cli/src/lib/module-runtimes.ts:96–103`). No module registers a schedule from `runtime.ts` yet, so sales sets the precedent.
- The spec should name `runtime.ts` and wrap registration in try/catch. It should also state that single-queue worker processes rely on `seedDefaults` and the CLI.
- Lessons:
  - `module-schedules-can-only-target-workers-owned-by-the-same-module`: use `sourceModule: 'sales'` and a worker in `sales/workers/` on `sales.recurring_invoicing`;
  - `deterministic-schedule-ids-must-pass-scheduler-validators`: the id must carry v5 version/variant bits. Copy checkout's `stableUuidFromString`, not payment_gateways'. Add a validator test.
- Add `optionalRequires: ['scheduler']` to `sales/index.ts`.

**H3. Mutation guards do not apply to command-bus dispatch, so the spec's guarantee is overstated.**
- Line 124 says the worker's `sales.invoices.create` "keeps its action log, interceptors and guards". Mutation guards run only in the CRUD factory and in `runRouteMutationGuards` (`shared/lib/crud/factory.ts:1005–1013`). They never run inside `command-bus.ts`. With `auth: null`, command interceptors that require features are skipped (`command-bus.ts:1636`). Correct the text.
- For Phase 3, `POST /orders/{id}/recurrence/cancel` and `PUT /settings/recurring` must call `runRouteMutationGuards` and `runAfterSuccess` themselves, like `api/settings/order-editing/route.ts:128–148`.
- The cancel dialog must write through the page-level guarded mutation (`useSalesDocumentMutation`, as the Phase 1 section does). See lesson `detail-sections-must-route-writes-through-page-level`.
- Lesson `authoritative-command-guards-must-validate-final-interceptor-input`: the cancel command must re-check `scheduleVersion` against the row-locked recurrence inside its own transaction, not only in the route.

**H4. Lock order is undefined, and the worker and existing writers can deadlock.**
- Phase 1 writes take the **order row lock first** (`writeLockedOrderGraph`, payment and shipment updates, `sales.orders.delete`), then the recurrence lock.
- The spec's worker and cancel take the **recurrence lock first**, then create invoices and credit memos. With C4, they also recompute order and invoice totals, which payment commands do under the order row lock.
- **Fix:** define one order everywhere (order row, then recurrence row, then invoice rows). The worker and cancel should take the order row lock first. Add a two-writer test of worker vs payment create, in the style of TC-SALES-053 (lesson `cart-contention-tests-must-prove-transaction-liveness`).

**H5. Items Phase 1 deferred to Phase 2 are missing from the Phase 2 plan.**
- The 2026-10-26 changelog defers three items to Phase 2, but Phase 2's Implementation Plan lists none of them or their tests:
  - `GET /api/sales/orders/{id}/recurrence`;
  - the orders-list *Recurring* column and filter (`SalesDocumentsTable.tsx` filters `:374–440`, server filters `factory.ts:158–225`);
  - the missing-scheduler banner.
- No generic API exposes whether a schedule exists: `/api/scheduler/jobs` requires `scheduler.jobs.view`. Following the backups and data_exit precedent, the recurrence `GET` should return `schedulerAvailable` and `scheduleActive` (`schedulerService.isActive(id)`).
- Add a step with integration and Playwright coverage, and a request-path cost note: one container, the dispatcher's `ctx.auth`, and periods batched in one query.

**H6. The cancel dialog's credit preview has no API contract.**
- The preview ("credit 1,240 zł on INV-…", "prorated (16/31)") needs per-line, tax-aware amounts. Computing them in the browser would reimplement document math, which the sales AGENTS.md forbids.
- **Fix:** add `POST /orders/{id}/recurrence/cancel/preview` (or `?dryRun=true`) that runs the same settlement code without writing. Define its response (credit memos with amounts and invoice numbers, the final-period factor, `willSkip`). Add tests that the preview equals the created memos.

**H7. The retention purge (Phase 2 step 5) depends on an "undo window" that does not exist, and it breaks a Phase 1 invariant.**
- There is no platform undo window; only `cart` defines its own.
- Phase 1 keeps removed rows (`deleted_at`) precisely so `schedule_version` never repeats. After a purge, undoing the order delete and re-adding a schedule restarts at version 1, so a consumed version can become current again.
- **Recommendation:** drop step 5. The tombstones are bounded at one per deleted order. Alternatively, define a concrete window and make order-delete undo refuse (`409`) after a purge.

### Medium

- **M1. Existing defect on the generated-invoice path.** Invoice lines map `orderLineId: line.orderLineId`, but the entity property is `orderLine` (`entities.ts:1561`), so the order-line link is probably not persisted. Fix it in Phase 2 step 1, because generated invoices are built from order lines.
- **M2. Existing defects on the settlement path.**
  - `sales.credit_memos.create` checks the invoice with a raw `em.findOne` (`documents.ts:12132`), which breaks the `findOneWithDecryption` rule.
  - The undo of `sales.credit_memos.delete` re-inserts the same id with `em.create` while the soft-deleted row still exists (`:12650`). That looks like a duplicate-key bug.
  - Fix both in Phase 3 step 1, or refuse those paths for ledger-linked memos (C2).
- **M3. Schema is not finished.**
  - `sales_settings.recurring_cancel_settlement` needs a Phase 3 migration.
  - Add indexes on `sales_recurring_periods(invoice_id)` and `(credit_memo_id)` for the `recurring_invoice` refusal and the FK actions.
  - The privacy test pins the recurrence tables' *columns* (`__tests__/privacy.test.ts:37–73`). Indexes are fine; any new column needs that list updated.
  - Correct the 2026-10-26 changelog claim that no further schema change is needed.
- **M4. Stale signatures and line numbers.** `prorationFactor` takes `(effectiveOn, period)`. `settlementFor` does not exist yet. `convert_to_order`'s transaction handling is at `documents.ts:8277`/`8666`, not the cited lines.
- **M5. Backward compatibility and upgrade notes.**
  - The spec says "documented in `UPGRADE_NOTES.md`". Use `upgrade-notes/unreleased/` fragments: extend `2026-12-11-sales-recurring-orders.md` or add a Phase 2 and a Phase 3 fragment.
  - Cover:
    - the credit-memo outstanding change (C4d);
    - `409 recurring_invoice` on invoice delete, undo and update;
    - new routes, events, the CLI command, the queue and the settings field;
    - the cancel command id (`sales.orders.recurrence.cancel`, already called by `property_management` through `commandBus.execute`);
    - an update to the fragment's "once Phase 3 ships" sentence, and to the `recurring_order_use_cancel` / `recurring_order_invoiced_stop` messages so they point at *Cancel recurring order*.
- **M6. Event delivery.**
  - `sales.recurring_order.*` are consumed by `property_management`, so declare them `persistent: true`, matching the order lifecycle events (`upgrade-notes/unreleased/2026-12-11-sales-persistent-order-lifecycle-events.md`).
  - Re-emission must enqueue the event before stamping `events_emitted_at` (lesson `enqueue-then-stamp`).
  - Add the payload schemas and the trusted `tenantId`/`organizationId` emit options.
- **M7. Worker batching.** A single hourly job with concurrency 1 catches up "oldest first across organizations" with no batch size or time budget. Add a per-run limit and re-enqueue, so one tenant's backlog cannot hold the queue past the job timeout.
- **M8. Money shape.** As long as Phase 2 reuses the existing legacy order and invoice columns, no new money fields are added, and existing columns are exempt from the `Money` rule. Say this explicitly. Any new derived total (H1 option b) or preview amount field must use `MoneyColumns` in entities and `MoneyInput` in payloads, per `.ai/specs/AGENTS.md`.

### Low

- **L1.** Refresh the Final Compliance Report for Phases 2–3.
- **L2.** Reserve integration test ids: TC-SALES-056 and 058 are free, and 060 and up are sequential.
- **L3.** Plan i18n keys for cancel, preview, settings, banner and list column under `sales.recurring.*` in all five locales.
- **L4.** The dialog needs `Cmd/Ctrl+Enter` and `Escape` (already in the spec), and a `<StatusBadge>` for *Cancelling*, which already exists in the widget map.

## Backward Compatibility Audit (BACKWARD_COMPATIBILITY.md §1–14)

| # | Surface | Impact | Status |
|---|---------|--------|--------|
| 1 | Auto-discovery files | New `workers/recurring-invoicing.ts`, `runtime.ts`, `database.ts`; `cli.ts` gains a command; `index.ts` gains `optionalRequires` | Additive. OK once C3/H2 are specified |
| 2 | Types | `CommandRuntimeContext` unchanged; `RecurringErrorCode` gains codes | Additive |
| 3 | Signatures | `resolveOrderAmountDue` (pure) is unchanged; only the factory's `resolveOrderTotal` gains a branch | OK |
| 4 | Import paths | None | OK |
| 5 | Event IDs | Three new `sales.recurring_order.*` | Additive; frozen once released (M6) |
| 6 | Spot IDs | Reuses `sales.document.detail.order:details` | OK |
| 7 | API routes | New `orders/[id]/recurrence`, `…/cancel`, preview (H6), `settings/recurring` | Additive |
| 8 | DB schema | Settings column and two indexes (M3) | Additive-only, OK |
| 9 | DI names | `paymentOrderTotalResolver` behaviour changes only for recurring orders | OK, document it |
| 10 | ACL features | None new | OK |
| 11 | Notification IDs | None | OK |
| 12 | AI IDs | None | OK |
| 13 | CLI | `mercato sales run-recurring-invoicing` | Additive |
| 14 | Generated files | Regenerated by `yarn generate` | OK |
| — | Behaviour changes | Credit-memo outstanding (all invoices); refusals on invoice delete, undo and update | Needs upgrade-notes fragment (M5) and C4d decision |

No compatibility records or security exceptions apply.

## Repo-Rule Compliance (proposed implementation)

| Rule | Status | Notes |
|------|--------|-------|
| Module structure / auto-discovery | Gap | `database.ts`, `runtime.ts`, `optionalRequires` are not planned (C3, H2) |
| zod validation, `findWithDecryption`, tenant scoping | Gap | Worker tenant context (C3); existing raw `findOne` in credit memo create (M2) |
| Encryption maps | OK | No PII columns added; `cancelled_by_user_id` is a reference, already classified in `privacy.ts` |
| CRUD / custom write routes and mutation guards | Gap | Cancel and settings routes must call `runRouteMutationGuards` (H3) |
| Route metadata per method | OK if planned | Follow `order-editing/route.ts` |
| Backend UI (guarded writes, `apiCall`) | Gap | Dialog write path not stated (H3) |
| Cache | Gap | Ambient mode needed so invalidation happens after commit (C1) |
| Request-path cost | Gap | Not stated for the new routes (H5) |
| Dialogs and i18n | Partial | Shortcuts are specified; keys are not planned (L3) |
| Design system | OK | No mock or className snippets in the spec; reuse existing primitives |
| Events | Gap | Persistence and enqueue-then-stamp (M6) |
| Commands / undo | **Critical gap** | Undo of generated documents; cancel undo policy (C2) |
| `salesCalculationService` for document math | OK in intent | The preview must run on the server (H6) |
| Optimistic locking | OK | `scheduleVersion` on cancel; settings `PUT` should carry `updatedAt` like other settings routes |

## Lessons Applied

`module-schedules-can-only-target-workers-owned-by-the-same-module`, `deterministic-schedule-ids-must-pass-scheduler-validators`, `enqueue-then-stamp`, `authoritative-command-guards-must-validate-final-interceptor-input`, `detail-sections-must-route-writes-through-page-level`, `cart-contention-tests-must-prove-transaction-liveness`, `request-path-work-runs-per-call`, `weve-got-centralized-helpers-for-extracting-undopayload`, `full-spec-requests-require-full-delivery` (Phases 2 and 3 are each a full delivery; no proof-only PR).

## Decisions Needed From the Maintainer

1. **Analytics (H1):** defer invoiced-revenue analytics (recommended), a SQL view, or a projected `MoneyColumns` total.
2. **Allocation rule (C4a):** oldest-unpaid-first automatic allocation for recurring orders (recommended), or manual allocation only.
3. **Credit memo vs outstanding on non-recurring invoices (C4d):** decrement on create and restore on undo or delete (recommended, least intrusive), or a full recompute that overwrites caller-supplied values.
4. **Cancel undo (C2):** non-undoable (recommended; credit memos are the correction path), or undo that reverses memos and restores the schedule.
5. **Retention purge (H7):** drop it (recommended) or define a window.

## Re-audit — 2026-12-16 revision

The spec was revised the same day, adopting the recommended option for each decision above as R11–R15, marked as pending maintainer confirmation. Every finding was then re-checked against the revised text:

| Finding | Status | Where the spec resolves it |
|---------|--------|----------------------------|
| C1 transaction mode | Resolved | Architecture: ambient mode (`transactionLifetime` + `beforeTransactionalWrite`), `captureAfter` on the caller's manager; Phase 2a step 1 tests rollback and commit |
| C2 undo of generated documents | Resolved | What is locked: `409 recurring_invoice` on delete, undo, redo and money edits; R14 cancel not undoable; Phase 2a step 2, Phase 3 step 2 |
| C3 database runtime | Resolved | Architecture: `database.ts` maintenance provider, per-tenant context, system-actor command context; Phase 2a step 3 runs with the runtime enabled |
| C4 pay per invoice | Resolved | Money: allocation rule (R12), invoice and order recomputes with triggers, both order recompute paths branch, credit memo rule (R13) |
| H1 analytics | Resolved by decision | R11: no aggregate change in Phase 2; new-orders label; follow-up spec |
| H2 worker-start hook | Resolved | Architecture: `runtime.ts` with try/catch, `sourceModule: 'sales'`, v5 id with validator test, `optionalRequires` |
| H3 guards | Resolved | Worker command context paragraph; routes call `runRouteMutationGuards`; command re-checks `scheduleVersion`; dialog via `useSalesDocumentMutation` |
| H4 lock order | Resolved | Architecture → Lock order; Invoicing step 1; Cancelling; Phase 2a step 5 test |
| H5 deferred Phase 1 items | Resolved | API Contracts `GET` with scheduler flags and statement count; UI orders list and banner; Phase 2b step 4 |
| H6 cancel preview | Resolved | `planCancellation` and the preview route; dialog uses it; Phase 3 step 2 compares preview and result |
| H7 purge | Resolved by decision | R15: no purge; step dropped |
| M1 `orderLineId` mapping | Resolved | Invoicing note; Phase 2a step 1 (test first, since the defect is likely but unconfirmed) |
| M2 credit memo defects | Resolved | Phase 2b step 2 fixes the delete-undo re-insert and the raw `findOne`; the protection refuses delete and undo of generated memos |
| M3 schema | Resolved | Phase 2 ledger indexes; Phase 3 settings-column migration |
| M4 signatures | Resolved | Architecture table lists the real `lib/recurrence.ts` exports |
| M5 upgrade notes | Resolved | Migration & BC: four behaviour changes, per-PR fragments, existing fragment updated |
| M6 events | Resolved | `persistent: true`, payload schemas, enqueue then stamp |
| M7 batching | Resolved | Per-run `limit` and follow-up run |
| M8 money shape | Resolved | Data Model → Money shape |
| L1–L4 | Resolved | Compliance Report refreshed; TC-SALES-056, 058, 060–063 (057 and 059 are taken); i18n locales listed; DS primitives listed |

**Residual items for the implementer:**
- The `orderLineId` mapping defect is unconfirmed. Phase 2a starts with a test that proves it.
- In `uses_counter` numbering mode, the counter row stays locked for each period's transaction (documented).
- Invoiced-revenue analytics is out of scope until its follow-up spec.

## Recommended Next Action

Get the sales maintainers' confirmation of R11–R15 on the spec revision. Then hand off to `om-implement-spec` for **Phase 2a** (transactional commands, `recurring_invoice` protection, worker, `database.ts`, schedule, CLI, events), followed by 2b and Phase 3, each as its own PR.
