# Sales Invoices & Credit Memos — Backend UI

> Status: **Draft** · Issue: [#100 UIV8 Invoices & Credit Memos](https://github.com/open-mercato/open-mercato/issues/100) · Follow-up of [`2026-10-21-sales-recurring-orders.md`](./2026-10-21-sales-recurring-orders.md) (PR #12879, issue #13504) · **Requires PR #12879 merged** (all phases: `sales_recurring_periods`, the R13 credit-memo outstanding rule, the recurrence `GET`) · Phase 4 also requires PR #13627 (invoice line replacement) and issue #8067 (credit-memo line updates)

## 📝 TLDR

The `sales` module stores invoices and credit memos and exposes CRUD APIs for them, but the backend has no screen that lists, opens, issues or edits one, and reading them requires a *manage* feature. This spec adds read-only features `sales.invoices.view` and `sales.credit_memos.view`, standalone list and detail pages for both documents, an *Invoices* tab on the order detail page built from a reusable billing-documents section (#100), server-side **whole-order invoicing** and **full credit of an invoice**, header editing, and links from recurring orders' *Billing periods* to the new detail pages (#13504). Partial invoicing and line editing are later phases.

## Overview

| Decision | Answer |
|---|---|
| D1 — Scope | One spec, phased: view first, then issue/edit. |
| D2 — Placement | Both: standalone `/backend/sales/invoices[/id]` and `/backend/sales/credit-memos[/id]` pages with sidebar entries, and an *Invoices* tab on the order detail page whose rows open the standalone detail page. |
| D3 — Read permission | New additive features `sales.invoices.view` and `sales.credit_memos.view`; *manage* stays accepted for reads through a deprecated bridge until 0.13.0. |
| D4 — Recurring billing period links | To the invoice and credit-memo detail pages. |
| D5 — Issuing | Whole-order invoices only (every order line, order adjustments applied). Partial invoicing (chosen lines and quantities, invoiced-quantity tracking) is a possible future phase, not in this spec. A credit memo issued from the UI credits its invoice in full; partial credits follow partial invoicing. |
| D6 — Line editing | Header-only editing in Phases 1–3. Line editing is Phase 4, which starts only after PR #13627 (invoice `replaceLines`) has merged and #8067 (credit-memo line updates) is fixed. |
| D7 — Out of scope | PDF rendering and printing, emailing documents to customers, and a cross-order invoice register with accounting filters (ageing, GL export). |
| D8 — Read gates outside `sales` | This spec moves only the API routes and notes to *view*. Custom fields (`entities` ACL), search results (`search` config) and attachments on invoice and credit-memo notes (attachments parent-feature reader) stay on *manage*: none of them can accept alternative feature sets today. **Target:** all three accept *view* with *manage* as a deprecated alternative, through additive optional fields in the `entities`, `search` and attachments contracts. That target is delivered by a separate follow-up spec (see Follow-ups), not here. |

## 📝 Problem Statement

- `SalesInvoice` and `SalesCreditMemo` are first-class documents: numbering sequences, statuses, lines, undoable commands, CRUD events, custom fields and attachments. Yet the order detail tabs are Items, Addresses, Adjustments, Shipments, Payments, Returns and Comments, and no backend page reads `/api/sales/invoices` or `/api/sales/credit-memos` (only warranty claims look up a credit-memo number).
- Screens that refer to billing documents have nothing to link to:
  - recurring orders' *Billing periods* show `INV-…` / `Credited by CM-…` as text (#13504);
  - `2026-08-18-sales-invoice-gl-posting.md` moved its "Post to ledger" widget to a later phase because "an invoice detail page does not exist";
  - `2026-09-26-app-spec-xero-integration.md` § 0.2.5 places imported invoices on the Company page because "OM has no invoice list", and gates that tab on a customers feature because "sales has no read-only invoice feature".
- Every `GET` on invoices and credit memos requires `sales.invoices.manage` / `sales.credit_memos.manage`, so letting someone *see* an invoice also lets them change and delete it.
- Issuing an invoice through the API requires the caller to send totals: `sales.invoices.create` stores the totals it is given. A form that builds an invoice in the browser would have to compute document math client-side, which the sales module forbids.

## 📝 Proposed Solution

1. **Read features and read routes.** Add `sales.invoices.view` and `sales.credit_memos.view`. The list and detail routes and the notes route require *view* and keep accepting *manage* through the deprecated legacy-feature bridge (`legacyRequireFeatures` / `checkFeatureSetsWithLegacy`, `earliest-removal=0.13.0`, as `customers/api/todos` does for #11279), so no existing role, user or API key loses read access. Custom fields, search results and note attachments stay on *manage* in this spec (D8). New detail routes return a document with its lines and related documents in one call.
2. **Standalone pages** for both document types (list + detail), reached from the Sales sidebar group and from every link in the product.
3. **Reusable billing-documents section** (`OrderBillingDocumentsSection`) — two `DataTable`s (invoices, credit memos) scoped to one order with row and toolbar actions — rendered as the order detail page's *Invoices* tab (#100).
4. **Server-built documents.** `POST /api/sales/orders/{id}/invoices` issues a whole-order invoice and `POST /api/sales/invoices/{id}/credit-memos` credits an invoice in full. Both build the document on the server with `salesCalculationService` and dispatch the existing `sales.invoices.create` / `sales.credit_memos.create` commands, so numbering, undo, events, indexing and the recurring protections stay where they are. The order builder is `buildRecurringDocumentInput` (`lib/recurringDocuments.ts`), which already defaults to factor `1`; it is re-exported under the neutral name `buildOrderDocumentInput` from `lib/orderDocuments.ts`, with no behaviour change.
5. **Header editing** through `CrudForm` on the existing `PUT` routes (number, status, issue date, due date for invoices, reason for credit memos, custom fields), with optimistic locking.
6. **Recurring links.** The recurrence `GET` gains `canViewInvoices` / `canViewCreditMemos`; *Billing periods* render numbers as links to the detail pages when allowed.

### Alternatives considered

- **Client-built invoice form (CrudForm with editable lines and totals).** Rejected: it computes document math in the browser and duplicates `salesCalculationService`; it also invites partial invoicing without the invoiced-quantity model D5 defers.
- **Gate reads with `requireAnyFeatures: [view, manage]`.** Rejected: `requireAnyFeatures` is honoured for pages only (`pageRouteMetadata.ts`, backend catch-all, nav), not by the API dispatcher.
- **An upgrade action that grants *view* wherever *manage* is granted.** Rejected: upgrade actions run per organization when an administrator presses their call to action (`shared/modules/upgrade-actions.ts`), so integrations and API keys would get `403` until someone does. `legacyRequireFeatures` keeps them working with no operator step.
- **Order tab only, rows expand inline (no standalone pages).** Rejected by D2/D4: recurring periods, GL posting and Xero all need an addressable document page.
- **Injected tab widget.** The order page already renders injected tabs (`placement.kind: 'tab'`), but the section belongs to `sales` itself; a native tab keeps it out of the injection table and lets it share the page's guarded-mutation context.

## 📝 Architecture

```
backend/sales/invoices/page.tsx            list      ── GET /api/sales/invoices            (view)
backend/sales/invoices/[id]/page.tsx       detail    ── GET /api/sales/invoices/{id}        (view)  ─┐
backend/sales/credit-memos/page.tsx        list      ── GET /api/sales/credit-memos         (view)   │ header edit: PUT (manage, optimistic lock)
backend/sales/credit-memos/[id]/page.tsx   detail    ── GET /api/sales/credit-memos/{id}    (view)  ─┘ delete: DELETE (manage)
backend/sales/documents/[id]/page.tsx      order detail → tab "invoices" → components/documents/OrderBillingDocumentsSection.tsx
                                              ├─ Issue invoice   → POST /api/sales/orders/{id}/invoices            → sales.invoices.create
                                              └─ Credit in full  → POST /api/sales/invoices/{id}/credit-memos      → sales.credit_memos.create
widgets/injection/recurrence-section       Billing periods → <Link href="/backend/sales/invoices/{invoiceId}">
lib/orderDocuments.ts                      buildOrderDocumentInput (generalized from lib/recurringDocuments.ts)
```

- **Reused unchanged:** the four existing CRUD routes for writes, `sales.invoices.*` / `sales.credit_memos.*` commands and their undo, numbering (`salesDocumentNumberGenerator`, kinds `invoice` / `credit_memo`), status dictionaries, `recurring_invoice` protection (R5/R10 of the recurring spec), the R13 credit-memo outstanding rule, attachments (`lib/attachment-parent-feature.ts`).
- **Changed (read gates, each *view* with *manage* as the legacy alternative):** `GET` metadata on the two list routes; `api/notes/route.ts` (`view` for invoice and credit-memo notes, checked with `checkFeatureSetsWithLegacy`). Search results for invoices and credit memos keep their *manage* gate, but `resolveUrl` now points at the new detail pages instead of the order.
- **Unchanged until the follow-up spec (D8):** `lib/attachment-parent-feature.ts`, `entities/lib/entityAcl.ts` and the `search.ts` `aclFeatures` for invoices, credit memos and their lines stay on *manage*. Detail pages render custom fields, note attachments and search shortcuts only for users with *manage*, so a view-only user sees no broken section.
- **Changed (other):** `acl.ts`, `setup.ts`, the recurrence `GET` response (two additive booleans), the order detail page (one tab, added to the hard-coded `tabButtons`).
- **New:** two detail read routes, two issue routes plus an issue-preview route, four pages, one section component, `lib/orderDocuments.ts`, i18n under `sales.billing.*`.
- **Write path for issue routes:** the route builds the command context from the request (`ctx.auth`, the request container), not a system-actor context, so audit, command interceptors and undo attribute the write to the user; it holds the container write-key pin for the whole write (`packages/shared/AGENTS.md`, `runWithContainerWritePin`). Inside one transaction it locks the parent row `FOR UPDATE` (the order for *Issue invoice*, the invoice for *Credit in full*), re-checks the refusals, builds the input, dispatches the create command in ambient mode on the same transaction (as `recurringInvoicing.ts` does), commits, then returns the created id and the command's undo token (`x-om-operation`). A double click therefore creates one document and the second request gets the matching `409`.
- **Cross-module reads:** the detail routes show the order's number and customer name from `sales_orders.customer_snapshot` (same module). No new cross-module dependency.

## 📝 Data Model

No new tables, columns or migrations. No new monetary columns.

- Invoice protection state is derived, not stored: an invoice is *recurring* when a `sales_recurring_periods` row references it (`invoice_id`), and a credit memo when a row references it (`credit_memo_id`). The detail routes return it so the UI can disable protected actions instead of failing on save.
- *Credited* on an invoice is the sum of `grand_total_gross_amount` of its non-deleted credit memos, computed in the detail and list responses.
- **Money shape:** new response amounts (`credited`, and the totals block of the detail routes) are `MoneyInput` (`{ amount, currencyCode }`). Existing list-response fields keep their current string shape.

## 📝 API Contracts

All new route files export per-method `metadata` and `openApi`, validate with zod schemas in `data/validators.ts`, read with `findWithDecryption` / `findOneWithDecryption` scoped by `tenantId` and `organizationId`, and run `runRouteMutationGuards` on writes.

| Route | Feature | Notes |
|---|---|---|
| `GET /api/sales/invoices` | `sales.invoices.view` (was `.manage`) | Unchanged response plus `credited: MoneyInput`. New filters `status`, `issueDateFrom`, `issueDateTo`; `search` also matches the order number. |
| `GET /api/sales/credit-memos` | `sales.credit_memos.view` (was `.manage`) | Unchanged response; filters as above plus the existing `invoiceId`, `orderId`. |
| `GET /api/sales/invoices/{id}` | `sales.invoices.view` | `{ invoice (with `organizationId`, `tenantId`), lines[], creditMemos[] (id, number, issueDate, total), order: { id, orderNumber, customerName } \| null, totals: { subtotalNet, tax, grandTotalGross, credited, paid, outstanding } (MoneyInput), recurringPeriod: { index, start, end } \| null, protected: boolean, updatedAt }`. `404` outside scope. |
| `GET /api/sales/credit-memos/{id}` | `sales.credit_memos.view` | `{ creditMemo, lines[], invoice: { id, invoiceNumber } \| null, order: {…} \| null, totals, recurringPeriod, protected, updatedAt }`. |
| `POST /api/sales/orders/{id}/invoices/preview` | `sales.invoices.manage` | Body `{ issueDate? }`. `200 { lines[], totals }` (`MoneyInput`) from the same builder; no write, no mutation guard; the same refusals as the issue route, returned as `409`. |
| `POST /api/sales/orders/{id}/invoices` | `sales.invoices.manage` | Body `{ issueDate?, dueDate?, statusEntryId? }`, optimistic-lock header with the order's `updatedAt`. `201 { invoiceId }`. `409 order_is_recurring` (recurring orders are invoiced by their schedule), `409 order_already_invoiced` (the order has a non-deleted invoice that its credit memos do not fully cover; D5 — an invoice credited in full no longer counts, so a corrected invoice can be issued), `409 order_has_no_lines`, `409 optimistic_lock_conflict`. Mutation guard: `resourceKind: 'sales.invoice'`, `operation: 'create'`. |
| `POST /api/sales/invoices/{id}/credit-memos` | `sales.credit_memos.manage` | Body `{ reason, issueDate? }` (reason required, ≤ 4000). Lines mirror the invoice's lines and amounts (no recomputation; the invoice already carries computed totals). `201 { creditMemoId }`. `409 invoice_already_credited` when the invoice has **any** non-deleted credit memo (partial credits from the generic route or warranty claims included; partial credits are out of scope, D5), checked under the invoice row lock. Mutation guard: `resourceKind: 'sales.credit_memo'`, `operation: 'create'`. |
| `GET /api/sales/orders/{id}/recurrence` | unchanged | Additive `canViewInvoices`, `canViewCreditMemos`. |

The generic `POST /api/sales/invoices` keeps accepting any number of invoices per order: integrations import partial and repeated invoices (#7336). `order_already_invoiced` applies to the new issue route only.

**ACL (`acl.ts`, additive):** `sales.invoices.view` (`dependsOn: ['sales.orders.view']`) and `sales.credit_memos.view` (`dependsOn: ['sales.invoices.view']`); `sales.invoices.manage` and `sales.credit_memos.manage` gain `dependsOn` on their *view* feature. `setup.ts` grants both *view* features to `employee` (`admin` has `sales.*`). Existing tenants: `yarn mercato auth sync-role-acls`.

**Legacy bridge:** the read surfaces listed under Architecture → Changed accept `[['sales.invoices.manage']]` (resp. `[['sales.credit_memos.manage']]`) as a deprecated alternative, `earliest-removal=0.13.0`. An `upgrade-notes/unreleased/` fragment lists each read surface, the legacy grant accepted and the declared grant to migrate to, in the format of the #11279 note (`2026-12-10-customer-task-and-dashboard-analytics-grants.md`).

## 📝 UI/UX

- **Sidebar (Sales group):** *Invoices* and *Credit memos*, after *Orders*, gated by the *view* features.
- **List pages:** `DataTable` with number, order number (link), customer, issue date, status, total, credited, outstanding (invoices) / linked invoice (credit memos); search, status and issue-date filters; rows open the detail page. `pageSize` ≤ 100.
- **Detail pages:** header (number, status badge, dates, order and customer links, recurring-period badge when generated by a schedule), lines table, totals summary (subtotal, tax, total, credited, paid, outstanding), related documents (an invoice lists its credit memos; a credit memo links its invoice). Phase 1 ships these read-only sections; attachments and custom fields are editable, so they arrive in Phase 3 with the header edit dialog, shown only with *manage* (D8). Actions: *Edit* (header `CrudForm` dialog, `initialValues.updatedAt`, `Cmd/Ctrl+Enter` / `Escape`; the number field shows only with `sales.documents.number.edit`, as `SalesDocumentForm` does), *Delete* (confirm dialog), *Credit in full* (invoice only). Protected documents show *Delete* and money-affecting actions disabled with *Generated by a recurring order; correct it with a credit memo* instead of failing on save. Actions are hidden without the *manage* feature.
- **Order detail → *Invoices* tab** (`OrderBillingDocumentsSection`, shown with `sales.invoices.view`): the order's invoices and credit memos in two compact tables; toolbar *Issue invoice* (disabled with the refusal reason for recurring, already invoiced or empty orders); row action *Credit in full*. Writes go through the page's `useGuardedMutation` / `useSalesDocumentMutation`; results refresh the tab and the order's money via `emitSalesDocumentDataRefresh`.
- **Issue dialogs:** *Issue invoice* asks for issue date (default today), due date and status, and shows the server-computed totals before confirming, from the preview route; *Credit in full* asks for the reason and shows the invoice's total and what is already credited.
- **Recurring orders:** *Billing periods* numbers become links to the detail pages when `canViewInvoices` / `canViewCreditMemos` (#13504).
- **Extension points for other modules** (requested by a maintainer, so a ledger integration can show a posting status and a *Post to ledger* action on these pages instead of adding a second invoice list):
  - `detail:sales.{kind}:header` (`kind` = `invoice` or `credit_memo`): a render-widget spot directly below the detail header. Context: `kind`, `documentId`, `record` (the detail payload), `canManage`, `organizationId`, `tenantId`, `reload()`. `onDataChange` updates the in-page record only; widget writes enforce their own authorization and call `reload()` afterwards.
  - `sales.invoices` and `sales.credit_memos` DataTable extension ids on the list tables (also used by the order *Invoices* tab), so columns, row actions and filters can be injected.
  - All three are declared in `extension-points.ts`. They are additive and become stable contract surfaces once released.
  - The `example` app module ships reference widgets for all three (`billing-ledger-status`, `billing-ledger-column`, `billing-ledger-row-action`): a *Ledger posting (example)* card with a confirmed *Post to ledger* button that writes nothing, a *Days since issue* column and an *Open ledger posting* row action. List rows carry `kind` (`invoice` or `credit_memo`) so one row action serves both lists.
- i18n under `sales.billing.*` in every sales locale (en, de, es, pl, ko); DS tokens and primitives only (`StatusBadge`, `Alert`, `LoadingMessage`, `ErrorMessage`).

## 📝 Edge Cases & Failure Scenarios

| Scenario | Behaviour |
|---|---|
| User with *view* but not *manage* | Lists, details and links work; no write actions are rendered; direct writes get `403`. |
| Custom role or API key that has only *manage* | Reads keep working through the legacy bridge until 0.13.0; the upgrade note tells operators to grant *view*. |
| Invoice without an order (imported) | Detail shows *No order*; *Credit in full* still works (credit memo with `orderId` null). |
| Order deleted after invoicing | Invoice detail still renders from its own data; the order link is omitted. |
| Two users press *Issue invoice* together | Order row lock + in-transaction check: one `201`, one `409 order_already_invoiced`. |
| Order edited between preview and confirm | `409 optimistic_lock_conflict` via the order `updatedAt` header; the dialog refreshes. |
| Credit in full twice, or on a partly credited invoice | `409 invoice_already_credited`; two parallel calls create one credit memo (invoice row lock). |
| Invoice credited in full, order needs a corrected invoice | *Issue invoice* is enabled again: a fully credited invoice does not count toward `order_already_invoiced`. |
| Recurring invoice | Header edit allowed (recurring spec R5); delete and money edits disabled in UI and still refused by the API with `409 recurring_invoice`. |
| Undo of an issued invoice / credit memo | Existing command undo via the returned operation token; refused for recurring documents as today. |
| Cross-organization id in URL | `404` from the scoped read; the page shows `ErrorMessage`. |
| Document soft-deleted while its page is open | Next write `404`/`409`; detail reload shows not found. |

## 📝 Risks & Impact Review

| Risk | Area | Severity | Mitigation | Residual |
|---|---|---|---|---|
| Read gate change locks out principals holding only *manage* | API, RBAC | High | `legacyRequireFeatures` bridge on every read surface until 0.13.0; upgrade note; `dependsOn` keeps the ACL editor consistent | Low — after 0.13.0 only for principals not migrated |
| View-only users miss custom fields, note attachments and search results | RBAC, UX | Low | Deliberate (D8); the sections are hidden instead of failing; the follow-up spec moves them to *view* | Low until the follow-up lands |
| Whole-order invoice differs from the order total | money | Medium | Same `salesCalculationService` builder the recurring worker uses; integration test asserts equality with the order totals | Low |
| Issue route double-bills via the generic `POST /api/sales/invoices` | money | Medium | The generic route is unchanged by design; the UI only uses the guarded issue route | Medium — accepted, matches today |
| The neutral builder name drifts from the recurring one | recurring | Low | A re-export, not a copy; TC-SALES-058/062 unchanged and green | Low |
| Large orders (hundreds of lines) slow the detail route | performance | Low | One query per relation, no N+1; lines are not paginated (documents are bounded) | Low |

## Follow-ups

- **Read gates outside `sales` (D8 target) — separate spec, to be written.** Add optional alternative-feature-set fields to the `entities` ACL requirement, the `search` entity config and the attachments parent-feature reader, all additive; then move invoice and credit-memo custom fields, search results and note attachments to *view* with *manage* as the deprecated alternative, and drop the *manage*-only hiding on the detail pages.

## Migration & Backward Compatibility

- Additive: two ACL features, routes, pages, response fields. No schema change.
- Behaviour change: the invoice and credit-memo list routes and notes declare *view* instead of *manage*. *Manage* stays accepted through the deprecated legacy bridge (`earliest-removal=0.13.0`), documented in `upgrade-notes/unreleased/`.
- Search results for invoices and credit memos open the new detail pages instead of the order.
- No event, spot id, DI name, import path or command id is renamed or removed; `buildRecurringDocumentInput` stays exported.
- New, additive extension points: the `detail:sales.{kind}:header` spot (invoice, credit memo) and the `sales.invoices` / `sales.credit_memos` DataTable ids.

## 📋 Phasing

1. **Read** — features, read gates with the legacy bridge (list routes, attachments, notes, custom fields, search), list filters, detail routes, standalone list and detail pages, sidebar, recurring *Billing periods* links (closes #13504).
2. **Order tab** — `OrderBillingDocumentsSection` and the *Invoices* tab (read-only rows, links to details).
3. **Issue and edit** — builder extraction, issue and credit-in-full routes with preview, dialogs, header edit and delete on detail pages and in the tab (closes #100).
4. **Line editing** *(blocked)* — starts after PR #13627 merges (invoice `replaceLines`) and #8067 is fixed (credit memos); its scope is written then.
5. **Partial invoicing** *(future, not committed)* — chosen lines and quantities with invoiced-quantity tracking; partial credits.

## 📋 Implementation Plan

### Phase 1 — Read
1. ACL and grants: `acl.ts` *view* features and `dependsOn`, `setup.ts` employee grants, upgrade note. *Unit:* `acl.ts` / `setup.ts` consistency test.
2. Read gates with the legacy bridge: list routes and notes; search `resolveUrl` to the detail pages. *Unit:* the notes permission accepts *view* or *manage* for invoice and credit-memo notes and nothing else. *Integration (TC-SALES-064):* a view-only role lists invoices and credit memos and reads their notes, and gets `403` on `POST`/`PUT`/`DELETE`; a manage-only role still reads all of them; a role with neither gets `403`.
3. List route extras: `credited`, `status` / issue-date filters, order-number search. *Integration (TC-SALES-064):* filters narrow results; cross-tenant ids return nothing.
4. Detail routes. *Integration (TC-SALES-064):* lines, credit memos, totals (credited, paid, outstanding), `recurringPeriod` and `protected` for a generated invoice; `404` for another organization's id.
5. Pages and sidebar. *Playwright (TC-SALES-065):* list → detail → order link → back; view-only user sees no actions; an invoice without an order renders.
6. Recurrence `GET` flags and links. *Unit:* period rows render links only with the flags. *Playwright (TC-SALES-065):* a recurring order's period number opens the invoice detail page; *Credited by* opens the credit memo.

### Phase 2 — Order tab
1. `OrderBillingDocumentsSection` + *Invoices* tab gated by `sales.invoices.view`. *Unit:* tables render both document types for an order; empty state. *Playwright (TC-SALES-066):* the tab lists the order's invoices and credit memos and rows open the detail pages; hidden without *view*.

### Phase 3 — Issue and edit
1. `lib/orderDocuments.ts` re-exports the builder as `buildOrderDocumentInput`. *Unit:* factor `1` equals the order totals; existing recurring document tests unchanged.
2. Preview and issue routes. *Integration (TC-SALES-067):* preview writes nothing and its totals equal the issued invoice's and the order's; second issue `409 order_already_invoiced`; after crediting that invoice in full, issuing succeeds again; recurring order `409 order_is_recurring`; stale `updatedAt` `409`; the undo token removes the invoice; two parallel calls create one invoice; the action log names the requesting user.
3. `POST /api/sales/invoices/{id}/credit-memos`. *Integration (TC-SALES-067):* the credit memo mirrors lines and total; invoice outstanding drops to zero (R13); a second call, or a call on an invoice partly credited through the generic route, gets `409 invoice_already_credited`; two parallel calls create one credit memo; reason required.
4. Dialogs, header edit and delete. *Playwright (TC-SALES-068):* issue from the order tab with `Cmd/Ctrl+Enter`, credit in full from the detail page, header edit with a stale version shows the conflict, protected recurring invoice shows delete disabled with the explanation.

## Final Compliance Report — 2026-12-21 (draft)

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| sales AGENTS.md | `salesCalculationService` for document math; never inline price math | Compliant | Totals built on the server by the shared order builder; credit memos mirror stored invoice amounts |
| sales AGENTS.md | Quote → Order → Invoice flow; workflow states | Compliant | Invoices issued from orders only; statuses from the existing dictionaries |
| core AGENTS.md | Writes through commands; mutation guards on custom write routes | Compliant | Issue routes dispatch existing create commands with the request's command context and run `runRouteMutationGuards` |
| core AGENTS.md | ACL grant sync | Compliant | `setup.ts` defaults, `sync-role-acls` |
| root AGENTS.md | Optimistic locking on edit forms | Compliant | Header `CrudForm` with `updatedAt`; issue route checks the order's `updatedAt` |
| root AGENTS.md | `Money` for new monetary values | Compliant | New response amounts are `MoneyInput`; no new columns |
| ui AGENTS.md | `DataTable`, `CrudForm`, `apiCall`, guarded mutations, dialog shortcuts, DS tokens, i18n | Compliant | — |
| root AGENTS.md | Integration coverage for every new API and UI path | Planned | TC-SALES-064–068 |
| BACKWARD_COMPATIBILITY.md | Deprecation protocol for the read-gate change | Compliant | `legacyRequireFeatures` bridge, `earliest-removal=0.13.0`, upgrade-note table |
| root AGENTS.md | Ask before contract changes or touching several modules | Pending | New ACL features and the read-gate change need maintainers' confirmation on the PR; the spec stays inside `sales` (D8 defers the `entities`, `search` and attachments changes to a follow-up spec) |

## Changelog

### 2026-12-21
- Created from issue #100 as the follow-up of the recurring orders spec (#13504). Decisions D1–D7 recorded from the author's answers: one phased spec; standalone pages plus an order tab; new *view* features; recurring links to detail pages; whole-order invoicing only (partial is future); line editing waits for PR #13627 and #8067; PDF, email and an accounting register are out of scope.
- Revised after an independent review: the read-gate change uses the `legacyRequireFeatures` bridge instead of an upgrade action; attachments, notes, custom fields and search join the read surfaces moved to *view*; *Credit in full* refuses any invoice that already has a credit memo and locks the invoice row; an invoice credited in full no longer blocks issuing a new one; the issue preview is its own route; issue routes run with the request's command context and the write-key pin; the builder is re-exported, not generalized; PR #12879 is a precondition for every phase.
- Phase 1 detail pages are read-only; attachments and custom fields move to Phase 3 with the header edit dialog.
- Added the `detail:sales.{kind}:header` spot on the invoice and credit memo pages and DataTable extension ids on their lists, at a maintainer's request, for ledger posting status and actions.
- Added example-module reference widgets for the new spots and `kind` on billing list rows.
- D8: this spec moves only the API routes and notes to *view*; custom fields, search results and note attachments stay on *manage* until a separate follow-up spec adds alternative feature sets to the `entities`, `search` and attachments contracts (the target).
