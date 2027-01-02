# Sales Invoice GL Posting

**Dependencies and delivery (2026-11-28).** The General Ledger
[implementation](https://github.com/open-mercato/open-mercato/pull/9860)
merged on 2026-11-27; its [design](https://github.com/open-mercato/open-mercato/pull/5663)
merged on 2026-12-01. Posting uses the merged ledger command and event contract.
[Accounts Payable](https://github.com/open-mercato/open-mercato/pull/5962) is a
design precedent. The [Contractor Registry proposal](https://github.com/open-mercato/open-mercato/pull/5955)
closed unmerged on 2026-11-15. Main has no `contractors` module. Phase 1 can
ship and post invoices without it. An explicitly supplied contractor requires
a live, scoped registry lookup (Design Decisions).
[Multi-Currency](https://github.com/open-mercato/open-mercato/pull/6190)
merged on 2026-11-27. Phase 1 initially posts base-currency invoices only. The planned FX
path activates when Sales ships the stored invoice exchange rate.

> **Second-round review (2026-10-09, `@adeptofvoltron`, head `40badbe9`).**
> Found one blocker, one major, two minors and four nits. The blocker:
> Invariant 2 and the "no new subsidiary ledger" decision assumed `sales`
> keeps each invoice's `outstandingAmount` current, but payments only
> recalculate *order* totals and invoice balances are whatever the caller
> sends (default `0`). Invariant 2 is restated on `grandTotalGrossAmount`
> and the subsidiary-ledger claim is withdrawn (Design decisions, "No
> subsidiary ledger in Phase 1"; Invariants). The major: the "Post to
> ledger" widget named an invoice detail page that does not exist in
> `sales`; Phase 1 is now API-only and the widget is Phase 2 (Backend
> Pages). Also: route URLs match the module id, the same-transaction
> mechanism is named, table names are plural, dangling references are
> linked, and out-of-date text is corrected. Changelog: 2026-10-09.

## TLDR

Posts real `sales.SalesInvoice` records to `ledger` as balanced
`JournalEntry` postings: debit the receivable control account for the
gross total, credit a configured revenue account for the net amount,
credit a configured output-VAT account for the tax amount. Unlike
Accounts Payable, this module does not own or duplicate the invoice —
`sales.SalesInvoice`/`SalesInvoiceLine` already exist as real,
shipped entities; this document is the thin write path from that real
data into `ledger`, plus the minimal additive bookkeeping needed to
track what has been posted. Initial delivery supports base-currency invoices.
Foreign-currency posting requires the stored rate in Sales (Design Decisions).

## Overview

`sales` already models orders, invoices, credit memos, shipments, and
payments as real, shipped entities (`packages/core/src/modules/sales`).
None of that is wired to `ledger` (#5663): a `SalesInvoice` can be
created, issued, and paid down entirely within `sales`, with no
journal entry ever posted for it. This document is the integration
that makes a finalized sales invoice show up in the books — the sell-
side, revenue-recognition counterpart to Accounts Payable's
`postVendorInvoice` on the buy side.

It is deliberately the mirror image of Accounts Payable in mechanics
(debit/credit reversed: AP debits an expense and credits a liability;
this credits revenue and debits a receivable) but not in ownership
shape. Accounts Payable owns its entire invoice graph
(`VendorInvoice`/`VendorInvoiceLine`) because no "purchasing" module
exists to source it from. `sales.SalesInvoice` already exists and is
real, shipped data — this module reads it directly (the same hard-
dependency direct-entity-read precedent `journal_entry_line_dimensions`
and `sales` itself already establish) rather than duplicating it, and
owns only the small amount of new state a read-only consumer
genuinely needs: which invoices have been posted, to which journal
entry, and — optionally — which verified contractor stood behind the
sale.

This document is not a full Accounts Receivable subledger. Customer
statements, aging, dunning and collections are not designed here, and neither
is **receipt posting** (the credit to the receivable when a customer pays):
that belongs to Cash & Bank Management (#6055), which posts DR bank / CR the
receivable account configured here (Design decisions, "Contract with Cash &
Bank Management").
`sales.SalesInvoice` carries `outstandingAmount`/`paidTotalAmount`, but
`sales` does not maintain them for invoices — payments recalculate the
*order's* totals only, and an invoice's balances are whatever the caller
wrote (see Design decisions, "No subsidiary ledger in Phase 1"). This
document's job is the invoice-recognition posting, not the receivable
lifecycle.

## Problem Statement

Without this module, three things are true once a Polish tenant using
`sales` needs statutory books, not just a sales system:

1. **Revenue never reaches the ledger.** A `SalesInvoice` with a real
   `grandTotalGrossAmount` has no corresponding `JournalEntry` — the
   P&L and balance sheet `ledger`/#6013 can produce are missing every
   sale.
2. **There is no receivable control account.** #5663 knows nothing
   about customers or sales; nothing today debits a receivable account
   when a sale is made, so the balance sheet has no asset representing
   money owed by customers.
3. **Output VAT is not recorded as a liability.** Every sale to a VAT
   payer generates a tax liability to the tax office; nothing today
   posts it.

## Proposed Solution

An explicit command, `postSalesInvoiceToLedger`, deliberately
triggered by a user action (not an automatic subscriber — see Design
decisions for why this follows Accounts Payable's pattern, not Posting
Rules Engine's). Given a `salesInvoiceId` and a per-line revenue
account assignment, it reads the invoice and its lines directly from
`sales`, validates it hasn't already been posted, and calls
`ledger.postJournalEntry` with: one credit line per `SalesInvoiceLine`
to its assigned revenue account (net amount), one aggregated credit
line to the configured output-VAT account (sum of `taxAmount`), and
one debit line to the configured receivable control account (the
invoice's gross total; after the Sales invoice-rate column ships, each
foreign-currency line is converted at the stored rate and a rounding line balances the
entry — Design decisions, "Foreign-currency invoice"). A new, minimal `SalesInvoiceGlPosting` record
tracks the link from the invoice to its `JournalEntry` (idempotency,
and the lookup a reversal needs); an optional `SalesInvoiceLineRevenueAccount`
record per line carries the manual account assignment, since
`sales.SalesInvoiceLine` is not this module's entity to extend
directly.

## Design Decisions

**An explicit command, not an event-driven subscriber — deliberately
following Accounts Payable's pattern, not Posting Rules Engine's.**
Posting Rules Engine reacts automatically to
`ledger.journal_entry.posted` because "is this a zespół 4 account" is
a clean structural fact (`LedgerAccountType.accountGroupId`), decidable
with no human judgment. "Is this sales invoice ready to be recognized
as revenue" is not the same kind of fact: `sales.SalesInvoice.status`
is a free-form, tenant-configurable dictionary value
(`resolveDictionaryEntryValue` against `statusEntryId` — verified
directly in `sales/commands/documents.ts`), with no generic, cross-
tenant way to detect "this status means finalized." Accounts Payable
faced the identical problem and resolved it the same way this document
does: `postVendorInvoice` is an explicit command a user calls after
`APPROVED`, not a subscriber on invoice creation. This document follows
that precedent rather than Posting Rules Engine's, because the
underlying fact pattern is the same as AP's, not the same as Posting
Rules Engine's.

**Reads `sales.SalesInvoice`/`SalesInvoiceLine` directly — does not
duplicate them.** Checked directly against `sales/data/entities.ts`:
`SalesInvoice` already carries `invoiceNumber`, `issueDate`,
`currencyCode`, `subtotalNetAmount`, `discountTotalAmount`,
`taxTotalAmount`, `grandTotalNetAmount`, `grandTotalGrossAmount`,
`outstandingAmount`, `paidTotalAmount` — every amount a GL posting
needs already exists as real, shipped data (though not every field
combination is handled in Phase 1 — see "Header-level discounts" and
"Currency resolution" below). Unlike Accounts Payable (which had no
"purchasing" module to read from and so built `VendorInvoice` from
scratch), duplicating this data here would create two, drifting copies
of the same invoice. This module takes a hard dependency on `sales`
and reads `SalesInvoice`/
`SalesInvoiceLine` with its own `entityManager`, the same real
precedent `journal_entry_line_dimensions` documents for `fixed_assets`
and, before that, `sales` itself already establishes for reading
`catalog`'s `CatalogProduct`.

**A new entity is still needed — but a thin, additive one, not a
duplicate.** Three things this module needs have no home in `sales`'s
own schema, and cannot be added to it (this module doesn't own that
table): (1) whether an invoice has been posted and to which
`JournalEntry` — needed for idempotency and for a future reversal;
(2) which `LedgerAccount` each line's revenue should post to — `sales`
has no `accountId` concept, unlike Accounts Payable's own
`VendorInvoiceLine.accountId` (AP could add that column because it
owns the line; this module cannot add one to `sales.SalesInvoiceLine`);
(3) which verified `Contractor` (if any) stood behind the sale, for
`JournalEntryLine.contractorSnapshot` (see next decision). Two new,
purely additive entities carry these — `SalesInvoiceGlPosting` (one row
per posted invoice) and `SalesInvoiceLineRevenueAccount` (one row per
line's account assignment) — both referencing `sales`'s entities by
FK-id only, no ORM relation, the same shape
`journal_entry_line_dimensions` already established for referencing
`ledger.JournalEntryLine` without owning it.

**Update (2026-09-17):** the Deferred Revenue spec
([#6193](https://github.com/open-mercato/open-mercato/pull/6193)) reads
`SalesInvoiceLineRevenueAccount` directly rather than adding its own
"which income account" configuration — the per-line revenue account
this module already assigns at posting time is exactly the account a
deferral needs to reclassify against and later recognize back into.
This module gained a second real consumer of that entity without any
schema change here; noted so a future change to
`SalesInvoiceLineRevenueAccount`'s shape checks that dependency too.

**Manual, per-line revenue account assignment in Phase 1 — no
automatic category-to-account mapping.** Closely mirrors Accounts
Payable's own explicit Phase 1 decision: "no precedent whatsoever in
the repo for this kind of mapping (verified — nothing similar
exists); building AP's own rules engine would duplicate the future
Posting Rules Engine." The same
reasoning applies here even though Posting Rules Engine's actual scope
(zespół 4→5 reclassification) has no bearing on the *initial* revenue
posting — the point AP's decision makes is architectural, not
domain-specific: this codebase has exactly one place automatic
account-mapping rules belong, and it isn't a newly-written invoice-
posting module. `postSalesInvoiceToLedger` takes an explicit
`lineAccounts: { salesInvoiceLineId, accountId }[]` array; the caller
(a person, or a future automation built elsewhere) supplies it.

**Per-line revenue, one aggregate output-VAT line, one aggregate
receivable line — the same shape AP already uses, not a
simplification of it.** AP explicitly rejected folding VAT into the
per-line expense amount ("Input VAT gets its own account — it is not
silently absorbed into the expense account") in favor of exactly this
shape: a net DR per line to its own account, one aggregated DR to
`vatInputAccountId`, one CR to the liability account. This document
mirrors that shape with debits and credits reversed — one net CR per
line to its own account, one aggregated CR to `vatOutputAccountId`,
one DR to the receivable account — not a narrower version of it.

**Header-level discounts are out of scope for Phase 1 — the command
validates that the invoice actually balances, rather than assuming it
does.** Checked directly against `sales`'s real, shipped code, not
assumed (external review, 2026-09-14, independently re-verified
against `createInvoiceCommand` in `sales/commands/documents.ts` and
the invoice create/update schemas in `sales/data/validators.ts`): `sales.invoices.create`/`.update`
write every header total (`subtotalNetAmount`, `discountTotalAmount`,
`taxTotalAmount`, `grandTotalNetAmount`, `grandTotalGrossAmount`)
straight from caller input (`toNumericString(parsed.<field> ?? 0)`) —
unlike the quote/order paths, invoices never call
`salesCalculationService.calculateDocumentTotals`, and
`invoiceCreateSchema` marks every one of those fields `.optional()`
with no `.superRefine` tying them to the line sums. So
`grandTotalGrossAmount` is not derived from lines — it is
independent, caller-supplied data that can disagree with Σ(line
`totalNetAmount`) + Σ(line `taxAmount`) for reasons far more common
than a header discount: an operator omitting header totals entirely
(they default to `'0'`), a header discount, or plain bad data entry.
Unlike Accounts Payable — which enforces "sum of lines = header
total" at `createVendorInvoice`/`updateVendorInvoice` time, because
AP owns `VendorInvoice` end to end — this module cannot rely on that
invariant already holding, since it never wrote the invoice and
`sales` enforces no such identity. Resolution:
`postSalesInvoiceToLedger` validates
`grandTotalGrossAmount === Σ(line.totalNetAmount) + Σ(line.taxAmount)`
immediately before posting. Use the shared decimal toolkit from
`@open-mercato/shared/lib/decimal`, merged in [#7324](https://github.com/open-mercato/open-mercato/pull/7324).
Use `sumDecimals` and `addDecimals` for the two sums and `decimalsEqual`
for equality at the stored invoice precision. For example, `'1.2'` and
`'1.2000'` compare equal. Do all arithmetic on decimal inputs and serialize
at the ledger boundary with `decimalToString`.

**Precision rule.** The command reads the exact amounts and never the
floating-point copies. Since #7324 the `SalesInvoice`/`SalesInvoiceLine`
amount columns are `numeric`, mapped by `ExactDecimalType` to decimal
strings on the entity; the `sales` HTTP API exposes the same values as
`<field>Exact` next to a JavaScript `number` copy, which is a double and can
lose precision. The command reads the entity's string values (the
`<field>Exact` values), passes them straight to the decimal toolkit and never
converts them with `Number()` or `parseFloat`. The sales maintainers confirmed
`<field>Exact` as the stored form on 2026-11-30
([PR 9641, comment 7273347693](https://github.com/open-mercato/open-mercato/pull/9641#issuecomment-7273347693)).
The `Money` value object ([#9978](https://github.com/open-mercato/open-mercato/pull/9978),
not merged) is not required here.

The check rejects
with a readable error on any mismatch. This replaces, and is
strictly stronger than, an earlier `discountTotalAmount === 0` guard:
that guard caught only header discounts, while the real precondition
is the line/header identity itself, whatever its cause. Apportioning
a mismatch automatically (a per-line discount split, a
contra-revenue account) remains a real design question this document
does not answer — it would need its own configured account and
method neither `sales` nor any sibling document specifies anywhere;
this module rejects rather than guesses.

**Line-kind scope: Phase 1 posts only `product`/`service`/
`shipping` lines — `discount` and `adjustment` lines are rejected,
not guessed at.** `SalesLineKind` includes `discount`/`shipping`/
`adjustment` alongside `product`/`service`, and every posted line is
credited to its assigned account exactly the same way regardless of
kind. `shipping` is unambiguous — genuine revenue for a service
rendered, just to a different account than a product line, no
different treatment needed. `discount` is not: Kieso's *Intermediate
Accounting* (Ch.7, "Cash and Receivables," pp.7-9–7-11, verified
directly) distinguishes three fundamentally different things a
"discount" can be — a trade/catalog discount, netted into the unit
price before the invoice ever exists, with no separate line or
account ("the manufacturer simply deducts the trade discount from
the list price and bills the customer net"); a cash/settlement
discount for prompt payment, not recognized until payment arrives
and booked only then (`Cash` / `Sales Discounts` (Dr) /
`Accounts Receivable`), never at invoice-posting time; or an
invoice-time allowance, the one case Kieso labels explicitly —
"Sales Returns and Allowances is a contra revenue account to Sales
Revenue and offsets sales revenue on the income statement" —
debited immediately, the same moment this module posts.
`SalesLineKind` does not distinguish which of these three a given
`'discount'` line represents. Fowler's *Analysis Patterns* (§6.4,
"Memo Account," p.104) confirms a contra account is a legitimate,
well-established modeling answer when the case actually calls for
one — it does not resolve which of the three cases applies here.
Since two of the three would be wrong to post at all in this module
(the first has no line to post; the second belongs to a future
payments-side module, not this one), `postSalesInvoiceToLedger`
rejects any invoice containing a `discount` or `adjustment` line
(`adjustment`'s semantics are equally undefined in `sales`) until
`sales` — or a future revision of this module — can distinguish
them. Hay's *Data Model Patterns* has nothing on contra accounts or
sales discounts in the pages available (our copy is partial)
— no pattern to reconcile against.

**Currency resolution: `sales.SalesInvoice.currencyCode` (a string)
must be resolved to `ledger.JournalEntry.currencyId` (a FK-id) — a
step this document owns, since neither side already has it.** Checked
directly: `SalesInvoice` carries only `currencyCode` (`text`, e.g.
`"PLN"`), no `currencyId` and no `exchangeRate` (unlike
`SalesOrder`, which does have `exchangeRate`) — a different situation
from Accounts Payable, whose own `VendorInvoice` stores `currencyId`
directly and never needed this lookup. `currencies.Currency` (checked
directly against that module's own entities) has a `code` field,
unique per `(organizationId, tenantId, code)` — exactly what this
lookup needs. `postSalesInvoiceToLedger` resolves `currencyId` by
querying `currencies.Currency` for `{ code: invoice.currencyCode,
organizationId, tenantId }` (a direct entity read, the same
established precedent) and rejects with a readable error if no match
exists. `currencies` joins `requires` as a third hard dependency (see
Module Dependency) — multi-currency exchange-rate handling itself
is gated on the stored invoice rate as described below.

**Foreign-currency invoice delivery.** Main has `SalesOrder.exchangeRate` and
no `SalesInvoice.exchangeRate`. Until Sales deploys its proposed invoice
column, Phase 1 accepts only base-currency invoices. A non-base invoice
returns 422 `EXCHANGE_RATE_MISSING` before a journal entry, sequence number,
posting row or event is created. This version must run against the shipped
invoice schema without selecting the proposed column. An order rate, live FX
quote and caller-supplied rate are all ineligible substitutes.

Once Sales deploys the invoice column, enable the following Phase 1 algorithm
for invoices with a positive stored rate. Invoices with a missing or invalid
rate still receive the same 422, including older invoices awaiting backfill.

- **Base currency.** `postSalesInvoiceToLedger` resolves the base currency by
  reading `currencies.Currency` for `{ tenantId, organizationId, isBase: true,
  deletedAt: null }`. No live base row is a readable configuration error
  (422 `BASE_CURRENCY_UNRESOLVED`) — never a silent assumption of `PLN`.
- **Rate source.** A foreign-currency invoice requires a stored
  `SalesInvoice.exchangeRate` (decimal string, > 0). That column is owned by
  the Multi-Currency spec ([#6190](https://github.com/open-mercato/open-mercato/pull/6190),
  its Design decision 15) and its one-time backfill; this module only reads it
  (see the "Update" note below). An invoice whose `currencyCode` is not the
  base currency and whose `exchangeRate` is `null` is rejected with 422
  `EXCHANGE_RATE_MISSING`, never posted at an implied rate. One booking-day
  rate per invoice is used for every line (Multi-Currency Design decisions
  9f/9g); per-line rates, FX gain/loss recognition and revaluation stay out of
  scope.
- **Per-line conversion.** Every line (revenue, output VAT, receivable) keeps
  `amountCurrency` — its amount in the invoice currency — next to
  `debit`/`credit`, which are `amountCurrency × exchangeRate` rounded half up
  to the base currency's minor units with `multiplyDecimals` and
  `roundDecimal` at the base currency's configured precision. GL independently rejects a foreign-currency line that lacks
  `amountCurrency` or a rate; the command never relies on that as its only
  guard, which is why the two rejections above are its own.
- **Rounding remainder (decided by the team 2026-10-23; not yet reviewed by a
  controller or maintainer).** When the converted lines do not balance, the
  command adds one ordinary base-currency line (rate `1`, `amountCurrency`
  equal to its base amount) on the module-config account
  `roundingAccountId`, on the side that balances the entry. It refuses to post
  (422) with `ROUNDING_ACCOUNT_UNSET` when a difference exists and
  `roundingAccountId` is not configured, and with
  `ROUNDING_DIFFERENCE_TOO_LARGE` when the difference exceeds half the
  smallest base unit times the number of converted lines. The VAT line is not
  adjusted to absorb the remainder.
- **Out of scope, kept out of scope.** The VAT amount for the VAT register and
  the invoice uses the rate of art. 31a ustawy o VAT (last business day before
  the tax obligation arises) and belongs to `financial_pl`; Phase 1 books one
  rate per invoice, so the two can differ when the obligation date and the
  issue date give different rates. `receivableAccountId` carries no
  `currencyId` (controller, e-mail of 2026-10-23: settlement accounts are kept
  in the base currency); setting a currency on it would reject every line in
  another currency.
- **Base-currency input.** Supply the source currency and unchanged debit/credit
  amounts. The command can omit the rate and original amount in its input.
  Ledger resolves each result/event line to the base currency, rate `'1'` and
  `amountCurrency` equal to its nonzero side. No rounding line is needed.

**Update (2026-09-17, revised 2026-10-15):** the Multi-Currency spec
([#6190](https://github.com/open-mercato/open-mercato/pull/6190)) proposes adding
`SalesInvoice.currencyId`/`exchangeRate` directly, resolved at
invoice-creation time rather than here at posting time. Once that
ships, this resolution step becomes redundant with a value already
on the row — `postSalesInvoiceToLedger` should read the stored
`currencyId` instead of re-querying `currencies.Currency` by code.
Not applied yet; flagged here so the two changes land in the right
order. **What that spec asks of `sales` itself (its Design decision
15), none of it implemented in this module:** (1) a command and route on
`sales`' own pipeline, `POST /api/sales/invoices/:id/exchange-rate/backfill`,
that sets `exchangeRate` on an invoice whose rate is `null` (invoices that
predate the feature) — 409 `EXCHANGE_RATE_ALREADY_SET` when it is set, 422
`EXCHANGE_RATE_UNAVAILABLE` when no rate resolves; (2) re-resolution of
`currencyId` and `exchangeRate` inside `sales.invoices.update` while the
invoice is a draft and `currencyCode` or `issueDate` changes; (3) a guard
that freezes `currencyCode`, `issueDate`, `currencyId` and `exchangeRate`
once the invoice posts, the single allowed transition being `exchangeRate`
`null` → value through the backfill. A one-time migration fills
`SalesInvoice.currencyId` from `currencyCode`. `fx_revaluation` never writes
`SalesInvoice`; the owner's pipeline does. This document only consumes the
stored `currencyId`.

**`operationDate` requires a non-null `issueDate` — the command
validates this rather than guessing a substitute date.** #5663 makes
`JournalEntry.operationDate` non-nullable, "every entry has a business
operation date," never reconstructed after the fact. `SalesInvoice.issueDate`
is nullable in the schema, even though `sales`'s own
`createInvoiceCommand` defaults it to the current date when the caller
omits it — this document cannot assume every invoice in the database
went through that exact path. `postSalesInvoiceToLedger` rejects with
a readable error if `issueDate` is null, rather than substituting
`postedAt` or any other date on the invoice's behalf (see Testing
Strategy). Which calendar day a non-null `issueDate` stands for is decided
in Edge Cases & Failure Scenarios, "Operation date of an issue date with a
time of day": the posting accepts an explicit `operationDate` and requires
it whenever the stored issue moment is not exactly midnight UTC.

**Aggregating every line's tax into one output-VAT credit loses the
per-rate breakdown — a named Phase 1 limitation, not a solved
problem.** Unlike input VAT (where one aggregate deductible-VAT
account is standard), Polish output VAT reporting (JPK_V7) commonly
needs a breakdown by rate (23%/8%/5%/0%/zw.) per document. Posting one
aggregate `vatOutputAccountId` credit per invoice means the `ledger`
posting alone cannot reconstruct that breakdown — a JPK_V7 process
would need to read `sales.SalesInvoiceLine.taxRate`/`taxAmount`
directly rather than the GL posting for that specific purpose. Not
solved here: a per-rate output-VAT account structure is a real design
question with no confirmed consumer yet (see Risks, Out of scope).

**`contractorSnapshot` is populated only when a `contractorId` is
explicitly supplied — no automatic link from `sales.customers.CustomerEntity`
to `contractors.Contractor` exists, and this document does not invent
one.** Checked directly: `sales.SalesOrder.customerEntityId` points at
`customers.CustomerEntity` (a CRM entity — pipeline, deals, contacts);
Contractor Registry's own document confirms `customers.CustomerEntity`
has "zero concept of a vendor, tax verification, or GUS/VIES/Biała
Lista," and Contractor Registry itself names this document as an
"indirect… planned, not yet written" consumer without ever designing
the actual bridge between the two entities. That bridge genuinely does
not exist anywhere in this codebase today, and inventing one here —
a `SalesCustomerContractorLink` table, or a new column on either
entity this module doesn't own — would be exactly the kind of
speculative design this project's own discipline avoids (no confirmed
consumer need for *automatic* resolution has been named anywhere).
An omitted `contractorId` is always valid. Leave the posting's contractor
link null and omit the receivable-line snapshot. When an ID is supplied, use
the optional registry's authorized lookup with **all** of `id`, the posting's
authenticated `tenantId`, active `organizationId` and `deletedAt: null`,
and require the contractor to be active. Only then copy its permitted name
and NIP to the receivable-line snapshot and persist the verified ID. A
missing, inactive, deleted or out-of-scope contractor, or an unavailable
registry for an explicit ID, returns the same 422 `CONTRACTOR_OUT_OF_SCOPE`
before any write or event. Never load or expose a foreign contractor's
identity to distinguish these cases. With the registry absent on main the
normal Phase 1 posting omits the ID.

**No subsidiary ledger in Phase 1 — and `sales.SalesInvoice.outstandingAmount`/
`paidTotalAmount` are not one.** (Corrected in the second-round review;
the first draft said `SalesInvoice` "already is the receivable
subsidiary ledger" and that Invariant 2 reconciled the control account
against `Σ outstandingAmount`.) Checked against the code on `develop`:
`sales/commands/payments.ts` recalculates `order.paidTotalAmount`/
`order.outstandingAmount` only — no payment command writes the invoice's
balances, even though a payment can carry an invoice allocation.
`sales.invoices.create` writes `outstandingAmount` straight from caller
input (default `0`) and `update` copies input as is, the same
no-derivation pattern as the header totals (see "Header-level discounts
are out of scope"). So an invoice created without an explicit `outstandingAmount`
posts `DR receivable = gross` while its `outstandingAmount` is `0`, and
nothing in this module credits the receivable afterwards: receipt posting
is Cash & Bank Management's (#6055), not this module's. Consequences for this
document:

- The reconciliation the Literature section cites (Kieso Ch.7 p.7-12 fn.
  5; UoR art. 13/16/17: control account versus subsidiary ledger) **cannot
  be performed from `sales` data today**. Phase 1 does not claim it.
- Invariant 2 is restated on what this module controls: the receivable
  account's balance is `Σ grandTotalGrossAmount` of the invoices it has
  posted, less the receipts #6055 posts against that account (see Invariants).
- Per-customer receivable balances and aging need two prerequisites,
  both outside this module: `sales` maintaining invoice balances from
  payment allocations (an OM Core `sales` change), and the receipt posting
  into `ledger`, which #6055 specifies. Both are named in Out of scope; the
  split of ownership is in the next decision.

**Contract with Cash & Bank Management (#6055): who owns what.** #6055 as
written posts the receipt itself (DR `BankAccount.ledgerAccountId`, CR this
module's `receivableAccountId`, read for the same tenant and organization) and
emits `cash_bank_management.statement_line.matched`. It then assumes a
subscriber "owned by `sales_invoice_gl_posting`" that calls
`sales.payments.create` to keep the invoice's balances right. This document
did not provide that, and the code shows it is not a one-line call:
`sales.payments.create` rejects a payment without `orderId` (400), while the
event payload carries only the invoice id and a `currencyId` where the
command wants a `currencyCode`; and it recalculates the *order's* totals
only, never the invoice's `outstandingAmount`/`paidTotalAmount`. Resolution:

- **Receipt posting into `ledger` — #6055.** Not this module. Invariant 2
  names it: receivable balance = Σ `grandTotalGrossAmount` of posted
  invoices less the settled part of the receipts #6055 posts against the account
  (an overpayment goes to a separate liability account there, never to this
  one). The event
  contract is #6055's too. #6055 sizes each receipt on the ledger side
  (invoice gross less its own earlier matches) and refuses an invoice with
  no `JournalEntry` carrying this module's reference
  (`referenceType: 'sales:sales_invoice'`, `referenceId: invoice.id`), so it
  does not depend on `sales` balances and that reference is a contract:
  changing it breaks #6055's `INVOICE_NOT_POSTED` check.
- **The `sales`-side payment bridge — this module, Phase 2.** A subscriber on
  `cash_bank_management.statement_line.matched` that resolves the invoice to
  its order and currency and calls `commandBus.execute('sales.payments.create',
  ...)` with an allocation to the invoice. The event carries `settledAmount` and
  `currencyCode` in the invoice's currency and `bankStatementLineId`, which
  the bridge uses as the payment's `paymentReference` so a repeated event
  does not create a second payment. A standalone invoice (nullable
  `SalesInvoice.order`) cannot be paid through that command at all today, so
  the bridge skips it and the gap is part of the `sales` change. It lives here because this is the
  only financial module with a hard dependency on `sales`; a `sales`-owned
  subscriber would make `sales` depend on a financial module's event, the
  reverse of the dependency direction, and #6055 deliberately has no `sales`
  dependency. Phase 1 stays read-only toward `sales` and has no payment
  subscriber; until the bridge exists a payment is recorded in `sales`
  manually (`POST /api/sales/payments`).
- **Invoice-balance maintenance — `sales` (OM Core).** The payments commands
  must recompute the invoice's `outstandingAmount`/`paidTotalAmount` from
  its allocations. Without it the bridge only updates orders. #6055's ledger correctness does
  not wait for it (it sizes receipts ledger-side); the change serves the
  invoice's displayed balances, aging and the bridge. This is a
  change to `sales`, outside the financial-module family and not designed
  here; it needs its own issue.
- **#6055's text needs aligning** (its "follow-up change to
  `sales_invoice_gl_posting`'s own spec" becomes "Phase 2 of that spec", and
  its statement that `sales.payments.create` keeps invoice balances correct
  holds only after the `sales` change). That is a change to #6055 and is not
  made here.

**Decided (2026-10-09, author):** the ownership split above is the final
design for this document; it is not left open for a separate architecture
review.

**`documentType: 'external_own'` — a sales invoice is a dowód
wystawiony przez naszą firmę, the opposite case from Accounts
Payable's `external_foreign`.** #5663 lists the art. 20 ust. 2–3
document types (`external_foreign`/`external_own`/`internal`/`collective`/
`corrective`/`substitute`), and this document uses `external_own`, the
counterpart of the value AP uses. The merged ledger does not enforce that
list: `documentType` is free text of at most 100 characters
(`ledger/data/validators.ts`), so the value is a convention this module
must send exactly, not one the ledger validates.

**Standalone invoices (no `order`) have no customer identity at all in
`sales`'s own schema — named, not solved.** `SalesInvoice.order` is
nullable; `customerEntityId`/`customerSnapshot` live on `SalesOrder`,
not on `SalesInvoice` itself (confirmed directly in
`sales/data/entities.ts`). An invoice created without an order has no
structural customer link anywhere in `sales` today. This does not
block a GL posting (the posting only needs amounts and accounts, not a
customer identity), but it does mean `contractorSnapshot` can only
ever be populated via the explicit, manual `contractorId` argument
above for such an invoice — never inferred. Flagged, not designed
around, since it is a pre-existing `sales` schema gap, not something
this document's scope can fix.

## User Stories

- As an accountant, once a sales invoice is finalized and ready to be
  recognized as revenue, I need to post it to the ledger with one
  action, producing a correctly balanced entry (receivable, revenue,
  output VAT) without hand-entering journal lines.
- As an accountant, I need the system to refuse to post the same
  invoice twice, so a double-click or a retried request can't create a
  duplicate revenue entry.
- As an accountant, when a sales invoice's fiscal period is locked, I
  need a clear rejection explaining why, the same way Accounts
  Payable's postings already behave.
- As an auditor, when a verified contractor stood behind a sale, I
  need that fact captured on the posting itself (`contractorSnapshot`),
  the same audit guarantee Accounts Payable already provides on the
  buy side.
- As a developer running `sales` in a tenant that hasn't installed
  this module, I need `sales`'s own invoice lifecycle to work exactly
  as today, with zero behavior change — this module must be fully
  optional from `sales`'s point of view (a one-way dependency, `sales`
  never imports or resolves it).

## Invariants

1. **Every posted `SalesInvoice` has exactly one `JournalEntry`.**
   `SalesInvoiceGlPosting` records a one-to-one link; a second
   `postSalesInvoiceToLedger` call against an already-posted invoice
   is rejected, not silently re-posted.
2. **The receivable control account's balance equals the sum of the
   receivable *debits* (`JournalEntryLine.debit`, base currency) across
   every `SalesInvoice` this module has posted, less the receipts Cash & Bank
   Management (#6055) has posted against it.** Until #6055 is deployed
   nothing credits the account and the balance equals that sum. For a
   base-currency invoice the debit is `grandTotalGrossAmount`; for a
   foreign-currency invoice posted after the FX dependency ships, it is the converted base amount per Design
   decisions ("Foreign-currency invoice"), and the rounding line stays on
   `roundingAccountId`, not on the receivable. It is deliberately *not*
   compared to `outstandingAmount`, nor to a raw invoice-currency
   `Σ grandTotalGrossAmount`: for invoices `sales` does not maintain the
   former (Design decisions, "No subsidiary ledger in Phase 1"), and the
   latter is not what the posting books once a rate applies. The invariant
   holds only for invoices this module has posted — an unposted invoice is
   not reflected anywhere in `ledger`, by design (see Problem Statement).
3. **Every posting balances in the base currency**: the debit to the
   receivable account equals the sum of the credits to revenue lines plus
   the credit to output VAT plus the signed rounding line, for every
   `postSalesInvoiceToLedger` call. The command checks the
   header/line identity as a precondition before building the lines
   (Commands), and `ledger.postJournalEntry`'s own balance check
   enforces the result independently.
4. **A locked `FiscalPeriod` rejects the posting, full stop.** Unlike
   Posting Rules Engine (which reclassifies through a *second*,
   separate `postJournalEntry` call and therefore needs its own
   period-close guard), this module posts once, directly — #5663's own
   `postJournalEntry` period-lock check is the only guard needed. The
   merged ledger currently answers a posting into a locked period with 422
   and a translated message but no error code, so this module's command
   cannot rely on a code from the ledger for that case.
5. **`contractorSnapshot` reflects the contractor at posting time, not
   retroactively.** A later change to the underlying `Contractor` row
   (name, NIP) never rewrites an already-posted line's snapshot — the
   same point-in-time guarantee Accounts Payable already documents.

## Alternatives Considered

| Alternative | Why Rejected |
|-------------|---------------|
| Duplicate `sales.SalesInvoice`/`SalesInvoiceLine` into a module-owned entity, mirroring Accounts Payable exactly | Rejected: unlike AP (no purchasing module to source from), `sales.SalesInvoice` already exists as real, shipped data — duplicating it creates two drifting copies of the same invoice for no benefit (see Design decisions) |
| An automatic subscriber on `sales.invoice.created`, mirroring Posting Rules Engine | Rejected: `sales.SalesInvoice.status` is a free-form, tenant-configurable dictionary value with no generic "this means finalized" signal — the same problem space as Accounts Payable's explicit-command choice, not Posting Rules Engine's structural-fact one (see Design decisions). Any later automatic trigger on `sales.invoice.*` must also skip invoices that mirror an external ledger (Edge Cases & Failure Scenarios, "Invoices imported from an external ledger"), because those events carry no provenance. |
| Add `accountId` directly to `sales.SalesInvoiceLine`, mirroring `VendorInvoiceLine.accountId` | Not this module's table to alter — `sales` owns that entity and its migrations; a thin, additive `SalesInvoiceLineRevenueAccount` table achieves the same per-line assignment without touching `sales`'s schema |
| Build the `customers.CustomerEntity` ↔ `contractors.Contractor` bridge as part of this document | Rejected as premature: no confirmed need for *automatic* resolution exists anywhere in this codebase yet (Contractor Registry itself only names this document as an undesigned, indirect consumer); an explicit, optional `contractorId` argument covers the one real, confirmed need (contractor snapshotting) without speculatively designing a mapping nobody has asked for |
| A new subsidiary-ledger table for per-customer receivable balances | Deferred, not rejected: `sales` does not maintain invoice balances (payments update orders only), so neither `sales` nor this module can supply per-customer balances today. It needs receipt posting (#6055) and invoice-balance maintenance in `sales` first (see Design decisions, "No subsidiary ledger in Phase 1", and Out of scope) |

## Literature & Prior Art

Per the financial-spec-writing-process. Verification trail recorded in
full in §3 of the financial-module knowledge base
([#6016](https://github.com/open-mercato/open-mercato/pull/6016)).

**Cross-spec consistency (Step 1) — re-verified, no corrections
needed.** Three of this document's own internal citations were checked
directly against the cited sibling specs rather than trusted from
memory: Accounts Payable's "Input VAT gets its own account — it is not
silently absorbed into the expense account" (quoted exactly);
Accounts Payable's Alternatives table entry "No precedent whatsoever in
the repo for this kind of mapping (verified — nothing similar exists);
building AP's own rules engine would duplicate the future Posting Rules
Engine" (quoted exactly); and #5663's `documentType` list
(`external_foreign`/`external_own`/`internal`/`collective`/`corrective`/
`substitute`, art. 20 ust. 2–3) (confirmed exactly in the spec; the merged
ledger stores the field as free text). This is now the
third spec in the family with a clean re-check on its own citations.

**Literature grounding (Step 2) — a real citation gap, now closed.**
This document uses "receivable control account" four times (TLDR,
Problem Statement, Proposed Solution, Invariants) with **no citation
anywhere for the concept** — a gap the process is meant to catch. It
already exists, verified, in this knowledge base: Kieso, *Intermediate
Accounting*, 17th Ed., Ch.7 "Cash and Receivables," p.7-12, footnote 5,
names the exact risk of "a lack of correspondence between the control
account and the subsidiary ledger related to accounts receivable" —
more directly on-point here than the general Ch.3 "Basic Terminology"
definition used for Accounts Payable's payable side, since this is the
receivable side by name. Legally: **Ustawa o rachunkowości, art. 13
ust. 1 pkt 3, art. 16 ust. 1 and art. 17 ust. 1 pkt 2 (settlements with
counterparties; pkt 4 covers sales operations with consecutively numbered own
invoices)**, already established in this knowledge base
as the stronger, directly-applicable citation for the control-
account/subsidiary-ledger pattern generally, applies identically here —
both sources describe a control account reconciled against a
per-party subsidiary ledger. **This document does not satisfy that
reconciliation in Phase 1**: `sales` does not maintain invoice balances,
so there is no subsidiary ledger to reconcile against, and Invariant 2
is restated on `grandTotalGrossAmount` (Design decisions, "No subsidiary
ledger in Phase 1"). The citations stay as the grounding for the control-
account concept and for the prerequisite named in Out of scope.

**Comparison against real systems (Step 3).** Checked how ERPNext
handles the equivalent moment (docs.frappe.io/erpnext/sales-invoice,
verified 2026-09-12): "When it is submitted, ERPNext records the
receivable, income, and taxes in the general ledger" — debiting the
customer's receivable account (party-scoped, a control-account + per-party-subsidiary structure that
this document has no Phase 1 equivalent of), crediting income and tax accounts. The
real divergence: ERPNext's GL posting happens **automatically, in the
same action** as invoice submission — there is no separate posting step
to call. This document deliberately splits that into an explicit,
separate `postSalesInvoiceToLedger` command, for a reason specific to
this codebase (`sales.SalesInvoice.status` is a free-form tenant
dictionary value with no generic "finalized" signal — see Design
decisions) that ERPNext's own fixed `docstatus` lifecycle (Draft →
Submitted → Cancelled) doesn't have to solve, because Frappe's
submission mechanism already **is** the trigger ERPNext needs. This
also explains why `SalesInvoiceGlPosting` needs to exist here at all: it
substitutes for the idempotency/audit guarantee Frappe's own
`docstatus` field gives ERPNext for free. Odoo's customer-invoice
posting flow was not independently re-verified this pass (its
documentation didn't yield a fetchable primary-source confirmation in
this session) — flagged as not done, not silently assumed.

**Structure (Step 4).** Checked against `om-spec-writing`'s required
sections — TLDR, Overview, Problem Statement, Proposed Solution, Design
Decisions, User Stories, Invariants, Alternatives Considered,
Architecture, Data Models, API Contracts, Migration & Deployment,
Implementation Plan, File Manifest, Testing Strategy, Risks & Impact
Review, Out of scope, Final Compliance Report, Changelog — all present,
and the Final Compliance Report already carries a structured Compliance
Matrix from an earlier independent review pass. No gaps found.

## Architecture

### Money by layer

`SalesInvoiceGlPosting` and `SalesInvoiceLineRevenueAccount` have no amount
columns. The posting and settings HTTP responses carry identifiers and
timestamps only. Sales retains the source invoice amounts. The input to
`ledger.postJournalEntry` uses ledger's decimal strings for base
`debit`/`credit` and original-currency `amountCurrency`, with `currencyId`
and decimal-string `exchangeRate` on each foreign-currency line. Posted
result/event lines include all five fields even for a base-currency posting.
Compare amounts numerically with the shared decimal toolkit.
[Ledger OQ-3](https://github.com/open-mercato/open-mercato/pull/5663)
records the Phase 1 Money exception. The [Money follow-up](https://github.com/open-mercato/open-mercato/issues/10431)
adds `Money` alongside the stable fields. This module introduces no competing
amount type and requires no rewrite of posted entries. It does not wait for
the `Money` value object ([#9978](https://github.com/open-mercato/open-mercato/pull/9978),
not merged); it reads the exact decimal strings (Design decisions, "Precision
rule").

### Entities (`data/entities.ts`)

- `SalesInvoiceGlPosting` — `salesInvoiceId` (FK-id to
  `sales.SalesInvoice`, no ORM relation), `journalEntryId` (FK-id to
  `ledger.JournalEntry`), `contractorId` (FK-id to
  `contractors.Contractor`, nullable), `postedAt`, tenant/org-scoped,
  `createdAt`. No `updatedAt`/`deletedAt`: a posting record is never
  edited or removed once created — a correction is a new, separate
  `ledger.reverseJournalEntry` against the linked entry, not a change
  to this row (see Out of scope).
- `SalesInvoiceLineRevenueAccount` — `salesInvoiceLineId` (FK-id to
  `sales.SalesInvoiceLine`, unique per line, no ORM relation),
  `accountId` (FK-id to `ledger.LedgerAccount`), tenant/org-scoped,
  `createdAt`. Written once, at posting time, alongside
  `SalesInvoiceGlPosting`, in the same transaction.

### Access Control (`acl.ts`)

- `ledger_invoices.invoices.post` — required by
  `postSalesInvoiceToLedger` and by the posting-status GET route.
- `ledger_invoices.settings.manage` — required by both settings
  routes (`GET` and `PUT`). Kept separate from `invoices.post` so an
  accountant can post without being able to repoint the account
  configuration, which is the control that keeps revenue out of a wrong
  account (Risks); the posting-status `GET` keeps `invoices.post`.

No *separate* feature gates reading `SalesInvoiceGlPosting` in Phase 1
— the one read route (see API Contracts) reuses
`ledger_invoices.invoices.post`, since there is no dedicated
read UI yet (see Backend Pages) and no confirmed need for a caller who
can check posting status but not post; a reversal, once designed,
would need its own feature.

### Module Dependency (`index.ts`)

```typescript
export const metadata: ModuleInfo = {
  name: 'ledger_invoices',
  title: 'Sales Invoice GL Posting',
  version: '0.1.0',
  description:
    'Posts finalized sales invoices to the General Ledger as balanced journal entries.',
  author: 'Open Mercato Team',
  license: 'MIT',
  requires: ['ledger', 'sales', 'currencies'],
  optionalRequires: ['configs'],
  ejectable: true,
}
```

The optional `contractors` service is resolved only for an explicit
`contractorId`. Base posting requires no contractor service or table.
See Cross-module integration for the scoped lookup.

### Encryption (`encryption.ts`)

None owned by this module. `contractorSnapshot`'s underlying
`Contractor` fields (`nip`, etc.) are encrypted at their source in
`contractors`, per that module's own spec — this module only copies
already-decrypted values into a point-in-time JSON snapshot, the same
pattern Accounts Payable already established, not a new encryption
surface.

### Module Setup (`setup.ts`)

```typescript
defaultRoleFeatures: {
  admin: [
    'ledger_invoices.invoices.post',
    'ledger_invoices.settings.manage',
  ],
}
```

No seed data — unlike Posting Rules Engine's zespół 4→5 template,
there is no natural default revenue/receivable/VAT account mapping to
seed (every tenant's chart of accounts and revenue-account structure
differs); Module Config values start unset and must be configured
before the first posting, and `postingEnabled` starts `false`, so no
organization posts until an admin turns it on (see Migration & Deployment).

### Commands (Command Pattern, `commands/`)

- `postSalesInvoiceToLedger` — the only mutating command, registered as
  `ledger_invoices.postSalesInvoiceToLedger` and not undoable (a
  correction is a credit memo or, later, a reversal). Input:
  `{ salesInvoiceId: string, lineAccounts: { salesInvoiceLineId: string, accountId: string }[], contractorId?: string, operationDate?: string }`
  (`operationDate` is a calendar day `YYYY-MM-DD`; a value that is not a real
  calendar day is invalid input). The result carries the posting day as
  `operationDate`.
  The tenant comes from the authenticated context and the organization from
  the selected organization (else the caller's own); without one the command
  answers 422 `ORGANIZATION_REQUIRED`.
  Input shape is validated against a zod schema (`data/validators.ts`)
  before any business-rule check below runs. Everything below runs in one
  transaction opened by `withAdvisoryXactLock` with the per-invoice key
  `ledger_invoices:invoice:<salesInvoiceId>` (`lib/postingLock.ts`;
  the posted-invoice guard takes the same key, and an invoice id is a UUID, so
  the key needs no tenant or organization):
  a second post of the same invoice waits and then fails the pre-check with
  409 instead of building a second entry, and a lock that cannot be acquired
  in time answers 503. The unique index stays the guarantee. It first reads the active
  organization's settings snapshot (Module Config) and rejects with 422
  `POSTING_DISABLED` unless `postingEnabled` is `true`, before any other
  business-rule check and before any write; with either required account
  unset it answers 422 `ACCOUNTS_NOT_CONFIGURED`. Rejects with 409
  `ALREADY_POSTED` if a
  `SalesInvoiceGlPosting` already exists for
  `salesInvoiceId` (idempotency — see Invariants). Reads the invoice and its
  lines through the query engine by entity id (`sales:sales_invoice`,
  `sales:sales_invoice_line`, resolved with `getEntityIds()`; 503
  `SALES_MODULE_UNAVAILABLE` without `sales`), scoped to exactly one
  `tenantId`/`organizationId`; this module imports no `sales` ORM entity. The
  read happens while the per-invoice lock is held, but not on the posting
  transaction's connection and without a row lock (no `for share`). The invoice
  must have `deletedAt: null` (else 404 `INVOICE_NOT_FOUND`); invoice lines have no
  `deleted_at` column, so they are read by invoice and scope only, ordered by
  `lineNumber`. Validates, in order, rejecting with a
  readable error on the first failure: `issueDate` is not null (422
  `ISSUE_DATE_MISSING`; see
  Design decisions, "`operationDate` requires a non-null `issueDate`");
  the posting day resolves (an explicit `operationDate`, else the UTC day of
  an issue date that is exactly midnight UTC, else 422
  `OPERATION_DATE_REQUIRED`; see Edge Cases & Failure Scenarios, "Operation
  date of an issue date with a time of day");
  `grandTotalGrossAmount === Σ(line.totalNetAmount) + Σ(line.taxAmount)`,
  compared using the shared decimal toolkit at the invoice's stored precision
  (422 `INVOICE_TOTALS_MISMATCH`; see Design decisions, "Header-level discounts are out of scope");
  every `SalesInvoiceLine.kind` is `'product'`, `'service'`, or
  `'shipping'` (422 `UNSUPPORTED_LINE_KIND`; see Design decisions, "Line-kind scope");
  `lineAccounts` contains exactly one assignment per invoice line. Reject
  duplicate line IDs, missing assignments and IDs outside the invoice with
  422 `INVALID_LINE_ACCOUNTS` before any writes. Resolves
  `receivableAccountId`/`vatOutputAccountId` (and, on demand,
  `roundingAccountId`) from the same scoped settings snapshot through `lib/moduleConfig.ts`
  using the **organization-qualified keys** Module Config defines (rejects
  with a readable configuration error if either required value is unset for
  the active organization, mirroring Accounts Payable's own
  configuration-error handling), and resolves `currencyId` by querying
  `currencies.Currency` for `{ code: invoice.currencyCode, organizationId,
  tenantId }` (422 `CURRENCY_UNRESOLVED` if no match — see Design decisions, "Currency
  resolution"; 422 `BASE_CURRENCY_UNRESOLVED` when the organization has no base
  currency). It then applies the FX step: a base-currency invoice posts
  its own amounts. Until Sales ships the invoice rate, reject a foreign
  currency with 422 `EXCHANGE_RATE_MISSING`. Once available, read the
  stored rate, require it to be positive, convert each
  line per Design decisions ("Foreign-currency invoice"), and compute the
  rounding remainder. Calls
  `commandBus.execute('ledger.postJournalEntry', { input, ctx })` with
  revenue credits for positive line totals on their assigned accounts, an
  aggregated VAT credit only when the sum of line taxes is positive, and a
  receivable debit for `grandTotalGrossAmount`. Reject nonpositive
  receivable totals, negative revenue or aggregate VAT, an amount with a
  non-zero digit beyond the ledger's four decimal places (never rounded
  silently), or a final journal
  with fewer than two nonzero lines with 422 `UNPOSTABLE_INVOICE_AMOUNTS`,
  before calling ledger. Omit zero-value lines, including amounts rounded
  to zero in base currency, and calculate any FX rounding remainder from
  the lines actually booked. Persist one account assignment per invoice
  line even when its revenue credit is omitted. Send the
  resolved `currencyId`, `operationDate` = the resolved posting day (UTC
  midnight of that calendar day),
  `documentType: 'external_own'`, `documentNumber: invoice.invoiceNumber`,
  `documentDate` = the same posting day, the translated
  `description` "Sales invoice {number}" (the ledger requires a description;
  type, number and description of the document belong to the entry, art. 23
  ust. 2 pkt 2–3 UoR), `type: 'NORMAL'`, `referenceType: 'sales:sales_invoice'`,
  `referenceId: invoice.id`. For a foreign-currency invoice those three
  groups carry `amountCurrency` plus the converted `debit`/`credit`, and the
  rounding line is appended when a remainder exists. Every account id
  (`lineAccounts`, `receivableAccountId`, `vatOutputAccountId`,
  `roundingAccountId`) is validated to be a live `LedgerAccount` in the
  posting's `tenantId`/`organizationId` scope before the entry is built; an
  account from another organization rejects with 422
  `ACCOUNT_OUT_OF_SCOPE` rather than being posted. Because the line/header balance identity
  is validated above, the debit and credit sides of this posting are
  guaranteed equal before `ledger.postJournalEntry` ever sees them —
  a checked precondition on `sales`'s own, unvalidated data, not an
  assumption (see Design decisions). An explicit `contractorId` must resolve
  to a live, active contractor in the authenticated tenant and organization
  before snapshotting (422 `CONTRACTOR_OUT_OF_SCOPE`). Omission leaves the
  link null and the snapshot absent. Main has no contractor registry, so the
  first implementation posts without a contractor and answers an explicit
  `contractorId` with 422 `CONTRACTOR_OUT_OF_SCOPE`; the registry lookup and the
  receivable-line snapshot arrive with the `contractors` module.

  Persists `SalesInvoiceGlPosting` and every `SalesInvoiceLineRevenueAccount`
  row in the same transaction as the `postJournalEntry` call, by this
  mechanism: the command runs inside `em.transactional(tx => …)`, writes
  its rows through `tx`, and passes `ctx.transactionalEm = tx` to
  `commandBus.execute('ledger.postJournalEntry', …)` (`CommandRuntimeContext.
  transactionalEm`), so the journal entry and the posting rows commit or
  roll back together. A plain `execute` without `transactionalEm` would
  run in its own unit of work. Because the call is composed,
  `postJournalEntry` does not emit `ledger.journal_entry.posted` itself
  (#5663). Return the ledger command result and validated header from the
  transaction callback. Only after the outer transaction has successfully
  committed, publish the existing persistent ledger event as described in Events. **Double-click protection** rests on
  the unique index over `(tenantId, organizationId, salesInvoiceId)`, not
  on the "already posted?" pre-check, which is only a fast path: two
  concurrent requests can both pass the pre-check, and the second one's
  insert violates the index, which rolls back its whole transaction
  *including its journal entry* and is mapped to `409 ALREADY_POSTED`,
  never a 500. A ledger rejection (for example 422 for a locked or missing
  fiscal period, which carries no code) is passed through unchanged after the
  rollback. The composed ledger call writes its own audit log through the same
  transaction, so a rollback removes it too. Requires
  `ledger_invoices.invoices.post`.

### Events (`events.ts`)

Phase 1 declares no AR-specific event or subscriber. It publishes ledger's
existing `ledger.journal_entry.posted` for its composed posting. Take
`journalEntryId`, `sequenceNumber` and the complete serialized `lines` from
the nested command's `PostJournalEntryResult` (the `result` of
`commandBus.execute`). Use the same validated input for `type` (`NORMAL`),
`operationDate` (the resolved posting day, YYYY-MM-DD), `tenantId`, `organizationId`,
`referenceType` and `referenceId`. Build the existing
`LedgerJournalEntryPostedPayload` and call
`emitLedgerEvent('ledger.journal_entry.posted', payload, { persistent: true })`
once after the outer commit. The ledger's `emitPostedEvent` takes an internal
result containing entities. Reusing the public result lines preserves their
IDs and resolved currency fields without a database reread or a cast.

A rollback or losing duplicate request publishes nothing. Report a post-commit
enqueue failure with the entry ID and scope for reconciliation. Delivery uses
the ledger's existing contract. Its planned reconciliation reader (ledger spec
#5663) uses the committed journal and sequence cursor to recover missed events.
The accounting entry is already durable and must never be posted again to
retry delivery. The Phase 2 payment bridge adds a separate subscriber.

### Cross-module integration

- **`sales` (hard dependency, read-only).** Reads
  `SalesInvoice`/`SalesInvoiceLine` directly via `entityManager`,
  scoped by `tenantId`/`organizationId` — the same hard-dependency
  direct-entity-read precedent `sales` itself establishes for reading
  `catalog`'s `CatalogProduct`. Never writes to any `sales` entity in
  Phase 1 — `sales`'s own invoice lifecycle (status, payments) is outside
  this module's authority. The Phase 2 payment bridge is the one planned
  write, through `commandBus.execute('sales.payments.create', ...)`, not a
  direct entity write.
- **`configs` (optional peer).** The four settings rows live in
  `module_configs` and are read and written through the `ModuleConfig`
  entity (`lib/moduleConfig.ts`), one `insert … on conflict` per save in
  the lock transaction (Module Config). The default app also runs with the
  `configs` module omitted (`scripts/ci/test-configs-omitted.sh`), so the
  dependency is declared in `optionalRequires` with the English capability
  label `ledger_invoices.optionalRequires.configs`, not in
  `requires`. `assertConfigsEnabled` (`isModuleEnabled('configs')`) guards the
  settings routes: without `configs` both answer a translated 503
  `SETTINGS_STORAGE_UNAVAILABLE`, as the `entities` settings route does. Any
  later reader of the settings (the posting engine) applies the same guard
  and treats the settings as absent, so posting stays off.
- **`ledger` (hard dependency).** Writes exclusively through
  `commandBus.execute('ledger.postJournalEntry', { input, ctx })` —
  the real, two-argument `execute(commandId, options)` signature.
  Reads `LedgerAccount` directly (to validate `lineAccounts`/config
  account ids resolve to real accounts) via the same direct-read
  precedent.
- **`contractors` (optional peer).** With no `contractorId`, skip registry
  resolution entirely. When supplied, resolve the optional scoped registry
  service via the module-local `tryResolve` pattern. Accept only an active,
  non-deleted record matching that ID, tenant and organization. If the
  provider is absent or cannot verify the record, reject the supplied
  identity with 422 `CONTRACTOR_OUT_OF_SCOPE` and no posting. Registry lookup
  errors must never cause an unverified ID or snapshot to be persisted.

- **This module is never imported or resolved by `sales`, `ledger`, or
  `contractors`.** One-way dependency direction only, matching
  `packages/core/AGENTS.md`.

### Backend Pages

**Phase 1 is API-only for the posting action; the only page is the
module-config settings page.** (Second-round review: the first draft put
the "Post to ledger" button in a widget on "`sales`'s own invoice detail
page", but `sales` has no such page — `backend/sales/` contains channels,
documents, orders and quotes, and `documents/[id]/page.tsx` handles only
`kind: 'order' | 'quote'`, so its `documentDetail` injection spots exist
for those two kinds only.) An accountant, integration or script posts an
invoice by calling the `POST` route (API Contracts) and reads status from
the `GET` route; both are ordinary authenticated, feature-gated routes.

- **Phase 2: a posting widget, once `sales` has a host for it.** The
  widget (status pill via `<StatusBadge>` with semantic tokens only, a
  labelled "Post to ledger" button wrapped in `useGuardedMutation(...)
  .runMutation(...)` with `retryLastMutation`, text via `useT()`) needs
  either an invoices section on the order detail page or a new invoice
  detail surface in `sales`. Neither exists, and designing one is
  `sales`'s scope, not this module's. This is a named dependency, not a
  Phase 1 deliverable. **Decided (2026-10-09, author):** Phase 1 ships API-only, because the
  posting action and its tests do not depend on a UI, and the invoice
  surface is a `sales` deliverable that would otherwise gate this module.
- **The module-config settings page** (`backend/ledger_invoices/settings/page.tsx`,
  File Manifest) is a minimal `<CrudForm>` (from
  `@open-mercato/ui/backend/CrudForm`) with three `<FormField>`-wrapped
  `LedgerAccount` pickers (`receivableAccountId`, `vatOutputAccountId`,
  optional `roundingAccountId`) and a `postingEnabled` checkbox, off by
  default, for the **active organization**. The pickers load their options
  from `GET /api/ledger_invoices/settings/accounts` (API
  Contracts), not from the ledger account list, so they offer only accounts
  of the active organization and need no ledger feature. It loads
  `GET /api/ledger_invoices/settings` into `initialValues`
  (including `updatedAt`) and saves through
  `PUT /api/ledger_invoices/settings`; `CrudForm` derives the
  optimistic-lock header from `initialValues.updatedAt`, so a second admin's
  stale save surfaces the standard conflict bar instead of overwriting the
  first. It does **not** call a generic module-config HTTP endpoint — none
  exists (API Contracts). Field labels and validation errors go through
  `resolveTranslations()` server-side / `useT()` client-side.

## Data Models

```typescript
SalesInvoiceGlPosting {
  id: uuid
  tenantId: uuid
  organizationId: uuid
  salesInvoiceId: uuid   // FK-id to sales.SalesInvoice
  journalEntryId: uuid   // FK-id to ledger.JournalEntry
  contractorId: uuid | null   // FK-id to contractors.Contractor
  postedAt: timestamp
  createdAt: timestamp
}

SalesInvoiceLineRevenueAccount {
  id: uuid
  tenantId: uuid
  organizationId: uuid
  salesInvoiceLineId: uuid   // FK-id to sales.SalesInvoiceLine, unique
  accountId: uuid            // FK-id to ledger.LedgerAccount
  createdAt: timestamp
}
```

Both tenant/org-scoped per `packages/core/AGENTS.md`. Indexes (see API
Contracts): `(organization_id, tenant_id, sales_invoice_id)` unique on
`SalesInvoiceGlPosting` (backs the idempotency check);
`(organization_id, tenant_id, sales_invoice_line_id)` unique on
`SalesInvoiceLineRevenueAccount` — both include `tenant_id` alongside
`organization_id`, matching every comparable scoped-uniqueness
constraint elsewhere in the repo (e.g.
`currencies_code_scope_unique = (organizationId, tenantId, code)`).

### Module Config

Four configuration values in `ModuleConfig`, organized
**per organization** because the accounts they name are organization-scoped:
`receivableAccountId` (FK-id to `ledger.LedgerAccount`),
`vatOutputAccountId` (FK-id to `ledger.LedgerAccount`),
`roundingAccountId` (FK-id to `ledger.LedgerAccount`, required only before the
first foreign-currency invoice that produces a rounding difference) and
`postingEnabled` (boolean, `false` when unset). Both of the first two are
required before the first posting (see Migration & Deployment), and
`postingEnabled` must be `true`, independently of the accounts: it is the
organization's explicit switch for posting (Edge Cases & Failure Scenarios,
"Invoices imported from an external ledger").

`ModuleConfigService` keys a row by `(moduleId, name, tenantId)` and records
`organizationId` as metadata only (`configs/lib/module-config-service.ts`:
`loadRow`/`setValue` both `findOne({ moduleId, name, tenantId })`), so a single
per-tenant value set would make one organization's save silently overwrite the
other's in a multi-organization tenant. This module therefore stores **distinct
organization-qualified names** and does not change the shared service's
contract:

- `lib/moduleConfig.ts` owns the key builder:
  `organizationConfigKey(name, organizationId)` → `"<name>:<organizationId>"` for
  `name` in `receivableAccountId` / `vatOutputAccountId` / `roundingAccountId` /
  `postingEnabled`,
  and passes `scope: { tenantId, organizationId }` on every read and write so
  the row's metadata matches its key.
- Every read and write requires a resolved `organizationId`; a posting or a
  settings save without one is rejected with 422 `ORGANIZATION_REQUIRED`.
  There is no tenant-wide fallback value, by design — a fallback is exactly
  how one organization's accounts would leak into another's posting.
- An account id that does not resolve to a live `LedgerAccount` inside the
  posting's `tenantId`/`organizationId` scope is rejected (422
  `ACCOUNT_OUT_OF_SCOPE`), never silently used.
- Provisioning (`setup.ts` defaults) does not seed values: an organization's
  chart of accounts differs, so both required account keys start unset, and
  `postingEnabled` reads as `false`, for every organization until an admin
  saves them (Migration & Deployment).

**Atomic settings read and save.** The module-owned `lib/moduleConfig.ts`
reads the four qualified rows in **one scoped database query** for GET and
for posting. This gives each reader one committed configuration snapshot.
The generic `ModuleConfigService` reads keys individually, supports an
instance fallback, and its `setValue` flushes one row and updates its cache
immediately. It offers no atomic batch or compare-and-set.

For PUT, open one database transaction and acquire a PostgreSQL
transaction-scoped advisory lock keyed by this module, tenant and
organization **before reading the version**. Use that transaction's
`EntityManager` throughout. The lock exists even on the first save when
there are no rows to lock. Read all four qualified rows directly from the
database, compare their newest `updatedAt` to the request (null requires
zero rows), and return 409 `CONFLICT` on mismatch. Validate the selected
accounts and write all four values, including a null rounding account and
`postingEnabled`, through the same transaction. Assign all four a common millisecond
timestamp strictly greater than the previous version, including consecutive
saves in the same millisecond. Set this timestamp explicitly in all four
row updates so ORM timestamp hooks cannot collapse successive versions.
Return that version only upon commit. Any
failure rolls back the complete write. These private keys use the aggregate
accessor for GET, PUT and invoice posting. Invalidate the four qualified
keys through the existing service after commit for any other config-service
readers. No cache operation publishes uncommitted values.

## API Contracts

- `POST /api/ledger_invoices/postings/:salesInvoiceId/post`
  — the invoice posting route. A custom write route, mapped to `update`
  in the mutation guard registry per `packages/core/AGENTS.md` → API
  Routes (this isn't a field edit, so it doesn't go through
  `makeCrudRoute`) — the same construction Accounts Payable's own
  `POST /api/accounts_payable/invoices/:id/post` uses. Dispatches
  `postSalesInvoiceToLedger` via `commandBus.execute`; never called
  directly from the browser. **Body**:
  `{ lineAccounts: { salesInvoiceLineId, accountId }[], contractorId?: string, operationDate?: string }`,
  where `operationDate` is a calendar day `YYYY-MM-DD` that becomes both the
  operation date and the document date of the entry (Edge Cases & Failure
  Scenarios, "Operation date of an issue date with a time of day"); a value
  that is not a real calendar day answers 400.
  The route file exports `metadata` with `POST: { requireAuth: true,
  requireFeatures: ['ledger_invoices.invoices.post'] }` (no
  top-level `export const requireAuth`), and is `openApi`-documented
  per File Manifest and Implementation Plan step 5. **Response 200**:
  `{ salesInvoiceId, journalEntryId, postedAt, operationDate }`. **Response 404**
  `INVOICE_NOT_FOUND`: no live invoice with that id in the selected
  organization. **Response 503**: another request holds the invoice's posting
  lock. **Response 409**
  `ALREADY_POSTED`: a `SalesInvoiceGlPosting` already exists for this
  invoice (idempotency, Invariant 1) — whether found by the pre-check or
  raised by the unique index under a concurrent duplicate (Commands). **Response 422**: the balance-identity
  check fails (`INVOICE_TOTALS_MISMATCH`), any line's `kind` is `'discount'`/`'adjustment'`
  (`UNSUPPORTED_LINE_KIND`),
  `issueDate` is null (`ISSUE_DATE_MISSING`), no `operationDate` was sent while the
  issue date is not exactly midnight UTC (`OPERATION_DATE_REQUIRED`), `lineAccounts` does not assign each invoice line exactly
  once (`INVALID_LINE_ACCOUNTS`), the invoice amounts cannot produce a
  supported journal (`UNPOSTABLE_INVOICE_AMOUNTS`), `receivableAccountId`/
  `vatOutputAccountId` are not configured (`ACCOUNTS_NOT_CONFIGURED`), the
  invoice currency is not configured (`CURRENCY_UNRESOLVED`), no live base
  currency exists (`BASE_CURRENCY_UNRESOLVED`), the ledger refuses the entry
  (for example a locked fiscal period; passed through without a code),
  a foreign-currency invoice lacks a shipped, positive stored rate (`EXCHANGE_RATE_MISSING`),
  an explicit contractor ID cannot be verified in scope (`CONTRACTOR_OUT_OF_SCOPE`),
  a rounding difference exists without `roundingAccountId`
  (`ROUNDING_ACCOUNT_UNSET`) or exceeds the tolerance
  (`ROUNDING_DIFFERENCE_TOO_LARGE`), an account id is outside the posting's
  organization (`ACCOUNT_OUT_OF_SCOPE`), posting is not enabled for the active
  organization (`POSTING_DISABLED`), or the request has no resolved
  organization (`ORGANIZATION_REQUIRED`) (see Design decisions, Commands,
  Module Config) — one discriminated error code per cause, the same typed-error
  precedent Accounts Payable sets with `FISCAL_PERIOD_LOCKED`. In Phase 1 it is called
  by API clients only (Backend Pages); the Phase 2 widget will call it via
  `useGuardedMutation(...).runMutation(...)`, never raw `fetch`.
- `GET /api/ledger_invoices/postings/:salesInvoiceId` — thin
  read route returning `{ salesInvoiceId, journalEntryId, contractorId, postedAt }`
  from the `SalesInvoiceGlPosting` row (or 404 `POSTING_NOT_FOUND`) for a
  given invoice, so a caller can show "posted on {postedAt}" and link the journal entry
  by `journalEntryId` without a second command. The route file exports
  `metadata` with `GET: { requireAuth: true, requireFeatures:
  ['ledger_invoices.invoices.post'] }` (no top-level `export
  const requireAuth`), per `packages/core/AGENTS.md` — the same feature
  the command itself requires (reading whether an invoice a user is
  allowed to post has already been posted is not a separate privilege
  in Phase 1). Called by API clients in Phase 1 (Backend Pages); the Phase 2 widget
  will use `apiCall`, never raw `fetch`.
- `GET /api/ledger_invoices/settings` — the settings read route.
  A module-owned custom route, the exact shape
  `catalog/api/settings/route.ts` establishes: `metadata` with
  `GET: { requireAuth: true, requireFeatures: ['ledger_invoices.settings.manage'] }`
  (no top-level `export const requireAuth`) — the same feature as the PUT, so
  the settings surface is one permission and an admin cannot write a
  configuration they are not allowed to read back. Returns
  `{ receivableAccountId: string | null, vatOutputAccountId: string | null,
  roundingAccountId: string | null, updatedAt: string | null }`, plus
  `postingEnabled: boolean` (`false` when unset), for the
  active organization, read through `lib/moduleConfig.ts`; `updatedAt` is the
  newest `ModuleConfig.updatedAt` among the four rows (`null` when none is
  set) and is the version the PUT compares against.
- `GET /api/ledger_invoices/settings/accounts` — the account
  options of the settings pickers. `metadata` with `GET: { requireAuth: true,
  requireFeatures: ['ledger_invoices.settings.manage'] }`, the same
  feature as the settings page and routes, so a settings manager needs no
  `ledger.accounts.view`. **Query**: optional `search` (matches the account
  number or description). **Response 200**: `{ items: [{ id, number,
  description }] }`, at most 50, ordered by number: the active (not deleted)
  `LedgerAccount`s of exactly the selected organization and tenant, the rule
  the save enforces with `ACCOUNT_OUT_OF_SCOPE`. It resolves the organization
  like the settings routes (`resolveOrganizationScopeForRequest().selectedId`,
  403 outside the caller's filter, 422 `ORGANIZATION_REQUIRED`). The ledger's
  own list (`GET /api/ledger/accounts`) searches every organization in the
  caller's scope and requires `ledger.accounts.view`, so it does not fit.
- `PUT /api/ledger_invoices/settings` — the settings write route.
  `metadata` with `PUT: { requireAuth: true, requireFeatures:
  ['ledger_invoices.settings.manage'] }`. **Body** (zod,
  `data/validators.ts`): `{ receivableAccountId: uuid, vatOutputAccountId:
  uuid, roundingAccountId: uuid | null, updatedAt: string | null }`, plus
  `postingEnabled: boolean`. It
  resolves the route context (`createRequestContainer` +
  `getAuthFromRequest`, `tenantId`, `organizationId`, actor id — the
  `catalog/api/settings/route.ts` precedent), rejects 422
  `ORGANIZATION_REQUIRED` without an active organization, validates every
  supplied account id is a live `LedgerAccount` in the same
  tenant/organization scope (422 `ACCOUNT_OUT_OF_SCOPE`), and runs
  the route mutation guards (`runRouteMutationGuards`, which runs the
  registered guards and the bridged legacy service) with
  `resourceKind: 'ledger_invoices.settings'`,
  `resourceId: '<organizationId>'`, `operation: 'update'`. Writes go through
  `lib/moduleConfig.ts` so the organization-qualified keys stay in one place.
  **Optimistic locking:** apply the Module Config transaction and lock before
  checking the required `updatedAt` value. A non-null version must equal the
  current version, else 409 `CONFLICT` (surfaced by `CrudForm`'s standard
  conflict bar; the page must send `initialValues.updatedAt`); when it is
  `null` the write is only accepted while no row exists yet, so two admins
  cannot both create the initial configuration unnoticed. **Response 200**:
  the same shape as the GET.
- **Settings, not `ModuleConfigService`'s own endpoint.** There is no generic
  HTTP endpoint for arbitrary module config (`configs/api/` exposes cache,
  module-telemetry, system-status and upgrade-actions only) —
  `ModuleConfigService` is a server-side DI service, so the page can only save
  through a module-owned route like the one above. The integration coverage
  for both settings routes is part of the Testing Strategy and ships with the
  implementation.

**Caching:** neither Phase 1 read route requires caching. The posting status route is a point lookup
keyed by the same unique index (`organization_id, tenant_id,
sales_invoice_id`) that backs the idempotency check in the command.
The settings route reads one organization's four keys in one query.

## Migration & Deployment

Two new tables (`sales_invoice_gl_postings`, `sales_invoice_line_revenue_accounts`; plural per root AGENTS.md → Conventions),
zero changes to any `sales` or `ledger` table. No seed data (see
Module Setup) — `receivableAccountId`/`vatOutputAccountId` must be
configured by an admin **for each organization** before its first
`postSalesInvoiceToLedger` call; the command rejects with a readable error
until both are set for the posting's organization, the same UX Accounts
Payable already provides for its own unset configuration. An admin must
also turn on `postingEnabled` for that organization; until then the command
rejects with 422 `POSTING_DISABLED`. An organization whose invoices are
imported from an external ledger leaves it off (Edge Cases & Failure
Scenarios). No backfill: invoices created before this module is
enabled are never automatically posted — an operator posts them
individually (or a future bulk-posting tool, out of scope here) once
configuration is in place.

## Migration & Backward Compatibility

This spec ships inside `@open-mercato/ledger` as module `ledger_invoices` (renamed from `sales_invoices_gl_posting` by `2026-12-16-module-id-rename.md`). The posting slice adds surface only; nothing existing is removed or renamed.

| Surface (BACKWARD_COMPATIBILITY.md) | Change | Compatibility |
|---|---|---|
| Module id, ACL feature ids | None. `ledger_invoices.invoices.post` already exists; the legacy `sales_invoices_gl_posting.*` ids keep resolving through `RENAMED_MODULES` | Unchanged |
| API routes | Additive: `GET /api/ledger_invoices/postings/:salesInvoiceId`, `POST /api/ledger_invoices/postings/:salesInvoiceId/post`. No legacy `/api/sales_invoices_gl_posting/postings/*` alias: the routes never shipped under the old id | Additive |
| Settings routes | Response shapes unchanged; `GET /api/ledger_invoices/settings/accounts` keeps the upstream `id` query parameter | Unchanged |
| Import paths | `lib/settingsContext.ts` keeps `resolveSettingsContext`, `SettingsContext` and `settingsErrorResponse` as `@deprecated` aliases of `lib/routeContext.ts`, so the core compatibility shim keeps working. New files (`commands/*`, `lib/routeContext.ts`, `lib/accounts.ts`, `lib/posting*.ts`, `lib/invoiceReadModel.ts`, `lib/guardedInvoiceSnapshot.ts`) get no shim: they never existed under `@open-mercato/core` | Additive |
| Command ids | Additive: `ledger_invoices.postSalesInvoiceToLedger` (not undoable) | Additive |
| Command interceptors | Additive: an interceptor on `sales.invoices.*` refuses changes to a posted invoice. Invoices without a `sales_invoice_gl_postings` row are not affected | Behaviour change for posted invoices only |
| Database | No migration. Uses the existing `sales_invoice_gl_postings` and `sales_invoice_line_revenue_accounts` tables | Unchanged |
| Advisory lock key | `ledger_invoices:invoice:<salesInvoiceId>` (the pre-rename draft used `sales_invoices_gl_posting:invoice:<id>`; that key never shipped) | New |
| i18n | Additive keys under `ledger_invoices.*` in en, pl, de, es, ko | Additive |

Rollback: disable the `ledger_invoices.invoices.post` feature for every role; posted invoices stay protected by the interceptor while the module is enabled. Disabling the module removes both the posting routes and the interceptor; existing postings and journal entries stay in the ledger.

## Implementation Plan

1. `SalesInvoiceGlPosting`/`SalesInvoiceLineRevenueAccount` entities +
   migration.
2. `data/validators.ts` for `postSalesInvoiceToLedger`'s input.
3. Implement the transaction-scoped settings accessor for `receivableAccountId`/
   `vatOutputAccountId`/`roundingAccountId`/`postingEnabled` through `lib/moduleConfig.ts`'s
   organization-qualified keys, plus the `GET`/`PUT`
   `/api/ledger_invoices/settings` routes and the settings page
   (API Contracts, Backend Pages).
4. `postSalesInvoiceToLedger` command (inside `em.transactional`,
   passing `ctx.transactionalEm`; unique-violation mapped to `409`; the FX
   conversion and rounding step from Design decisions activated only after
   Sales ships the invoice-rate column) +
   `acl.ts` + `setup.ts`.
5. `GET /api/ledger_invoices/postings/:salesInvoiceId` route
   and `POST /api/ledger_invoices/postings/:salesInvoiceId/post`
   route (dispatches `postSalesInvoiceToLedger` via `commandBus`,
   mapped to `update` in the mutation guard registry) — both with
   `openApi`, per `packages/core/AGENTS.md`, plus the settings routes
   from step 3.
6. Command interceptor in `commands/interceptors.ts` on `sales.invoices.*`
   that refuses changes to a posted invoice (Edge Cases & Failure Scenarios,
   "Changes to a posted invoice"), shipped no later than the first release
   that can post an invoice.
7. *(Phase 2, not part of the first implementation PR.)* Posting widget,
   once `sales` provides an invoice surface to host it (Backend Pages).
8. Integration test: post a real `SalesInvoice` fixture, assert the
   `JournalEntry`, `SalesInvoiceGlPosting`, and
   `SalesInvoiceLineRevenueAccount` rows all exist and balance.

## File Manifest

All paths below are relative to
`packages/core/src/modules/ledger_invoices/` — this module
lands under `packages/core`, not `apps/mercato/src/modules/`, per root
AGENTS.md → Where to Put Code, which forbids new module code there.

| File | Change | Notes |
|------|--------|-------|
| `data/entities.ts` | Create | `SalesInvoiceGlPosting`, `SalesInvoiceLineRevenueAccount` |
| `data/validators.ts` | Create | Zod schema for `postSalesInvoiceToLedger` |
| `commands/postSalesInvoiceToLedger.ts` | Create | The only mutating command |
| `commands/interceptors.ts` | Create | Command interceptor on `sales.invoices.*` refusing changes to a posted invoice (`beforeExecute`, `beforeUndo`) |
| `lib/moduleConfig.ts` | Create | Reads one settings snapshot and atomically saves the four organization-scoped values (three account IDs and `postingEnabled`) |
| `lib/accounts.ts` | Create | Shared check that account ids are live `LedgerAccount`s of the organization (422 `ACCOUNT_OUT_OF_SCOPE`), used by settings and posting |
| `lib/routeContext.ts` | Create | Shared route context (tenant, selected organization, 401/403/422) and error mapping (CrudHttpError, 400, interceptor rejection, 503, 500 reported to telemetry under a stable code) |
| `lib/settingsContext.ts` | Keep | Deprecated alias of `lib/routeContext.ts` (`resolveSettingsContext`, `SettingsContext`, `settingsErrorResponse`), kept because the `@open-mercato/core/modules/sales_invoices_gl_posting/lib/settingsContext` compatibility shim re-exports it |
| `lib/postingAmounts.ts` | Create | Pure functions: balance identity, ledger scale check and journal lines built from the exact decimal strings |
| `lib/postingDates.ts` | Create | Pure, time-zone-independent resolution of the posting day (explicit `operationDate`, UTC-midnight issue date, else `OPERATION_DATE_REQUIRED`) |
| `acl.ts` | Create | Invoice posting and settings management features |
| `setup.ts` | Create | `defaultRoleFeatures`, no seed data |
| `index.ts` | Create | `requires: ['ledger', 'sales', 'currencies']` |
| `api/postings/[salesInvoiceId]/route.ts` | Create | `openApi`-documented read route, served at `/api/ledger_invoices/postings/:salesInvoiceId` |
| `api/postings/[salesInvoiceId]/post/route.ts` | Create | Custom write route (served at `/api/ledger_invoices/postings/:salesInvoiceId/post`), dispatches `postSalesInvoiceToLedger` via `commandBus`, mapped to `update` |
| `api/settings/route.ts` | Create | `GET`/`PUT` module settings (served at `/api/ledger_invoices/settings`), organization-qualified keys via `lib/moduleConfig.ts`, mutation guard on `PUT`, `openApi`-documented |
| `api/settings/accounts/route.ts` | Create | `GET` account options of the settings pickers (served at `/api/ledger_invoices/settings/accounts`), active accounts of the selected organization only, `settings.manage`, `openApi`-documented |
| `lib/settingsAccounts.ts` | Create | Account options query for the settings pickers |
| `lib/routeRequest.ts` | Create | JSON body reading (400 `INVALID_JSON`) and reporting of unexpected route failures to telemetry |
| `backend/ledger_invoices/settings/page.tsx` | Create | Minimal `receivableAccountId`/`vatOutputAccountId`/`roundingAccountId`/`postingEnabled` config UI, served at `/backend/ledger_invoices/settings` |
| `i18n/{en,pl,de,es,ko}.json` | Create | Settings page labels, settings and posting error messages, the journal entry description and the audit label |
| `__integration__/TC-SIGP-004-posting.spec.ts`, `__integration__/TC-SIGP-005-posted-invoice-guard.spec.ts` | Create | Posting route and posted-invoice guard integration coverage |

## Testing Strategy

- Assert `postSalesInvoiceToLedger` against a stub `SalesInvoice` (one
  line, one tax rate) produces a `JournalEntry` with a debit to
  `receivableAccountId` for the gross total, a credit to the line's
  assigned `accountId` for the net amount, and a credit to
  `vatOutputAccountId` for the tax amount — and that the three amounts
  balance.
- Assert a second `postSalesInvoiceToLedger` call for the same
  `salesInvoiceId` is rejected (idempotency, Invariant 1).
- Assert the command rejects when `lineAccounts` omits a real invoice
  line, or references a line id that doesn't belong to the invoice.
- Assert the command rejects with a readable configuration error when
  `receivableAccountId` or `vatOutputAccountId` is unset.
- Assert a locked `FiscalPeriod` rejects the posting (delegated
  entirely to `ledger.postJournalEntry` — Invariant 4).
- Post without a contractor ID while the peer is absent. Verify the null
  link and absent snapshot. With a registered peer and a live, active
  contractor in scope, verify the ID and the receivable-line name/NIP.
  Repeat with another tenant, another organization, and missing, inactive
  and soft-deleted records. Also submit an explicit ID with no provider.
  Each invalid case returns the identical 422 `CONTRACTOR_OUT_OF_SCOPE`,
  exposes no name/NIP and creates no posting, journal entry or event.
- Tenant/org-isolation: `SalesInvoiceGlPosting`/
  `SalesInvoiceLineRevenueAccount` reads and writes never cross
  tenant/organization boundaries.
- Assert `sales`'s own invoice commands/events are fully unaffected
  (no behavior change, no new validation) when
  `ledger_invoices` is not installed for a tenant.
- Assert the command rejects with a readable error when
  `grandTotalGrossAmount !== Σ(line.totalNetAmount) + Σ(line.taxAmount)`
  (before attempting to post) — covering both a header discount and a
  header left at its `'0'` default with real line data, since `sales`
  enforces neither case (see Design decisions) — and that a multi-line
  invoice with a nonzero `taxTotalAmount` but a header that correctly
  sums its lines still balances (a second, deliberately multi-line
  case beyond the one-line-one-rate example above).
- Post a VAT-exempt invoice with positive revenue and a free invoice line.
  Assert that the journal contains the receivable debit and positive revenue
  credit, and that the posting stores both revenue account assignments.
  Submit an all-zero invoice and assert 422 `UNPOSTABLE_INVOICE_AMOUNTS`
  with no posting, journal entry or event.
- Submit all required assignments plus a duplicate line ID. Assert 422
  `INVALID_LINE_ACCOUNTS` with no posting, journal entry or event.
- Assert the command rejects with a readable error when any posted
  line's `kind` is `'discount'` or `'adjustment'` (Design decisions,
  "Line-kind scope") — and that an otherwise-identical invoice with
  only `product`/`service`/`shipping` lines posts normally.
- Assert a soft-deleted `SalesInvoice` (or one with a soft-deleted
  line) is treated as not found, not posted (Design decisions,
  Commands).
- Assert the command rejects with a readable error when `issueDate` is
  null, and separately when `currencies.Currency` has no row matching
  `{ code: invoice.currencyCode, organizationId, tenantId }`.
- Assert the receivable account's running balance, after posting N
  invoices (including one created without an explicit
  `outstandingAmount`), equals the sum of their `grandTotalGrossAmount`
  values (Invariant 2, restated).
- Assert atomicity: when `postJournalEntry` fails (e.g. locked period),
  no `SalesInvoiceGlPosting` or `SalesInvoiceLineRevenueAccount` row is
  left behind, and when the posting rows fail to insert, no
  `JournalEntry` is left behind (`ctx.transactionalEm` is passed).
- Capture a committed posting's persistent ledger emission and compare its
  header and serialized lines with the ledger contract, including line IDs,
  currencies, rates and decimal amounts. Assert no publication before commit
  or after a forced rollback. In a duplicate race only the winner publishes.
  Simulate a rejected enqueue after commit and check diagnostics and the
  single durable journal entry.
- Use numerically equal amounts with different trailing zeroes and a
  mismatch of `'0.0001'` to verify exact header/line comparison.
- Assert double-click protection under concurrency: two simultaneous
  `POST`s for the same invoice produce exactly one `JournalEntry`, one
  `200` and one `409 ALREADY_POSTED` (the unique index, not the
  pre-check), never a `500`.
- Assert editing or deactivating a `Contractor` after a posting exists
  does not change that posting's already-written `contractorSnapshot`
  (Invariant 5 — point-in-time, not live-linked).
- Assert `GET /api/ledger_invoices/postings/:salesInvoiceId`
  returns the posting record for a posted invoice, 404 for an unposted
  one, and 403 for a caller without
  `ledger_invoices.invoices.post`.
- Assert `POST /api/ledger_invoices/postings/:salesInvoiceId/post`
  returns 200 with `{ salesInvoiceId, journalEntryId, postedAt, operationDate }` on a
  valid first call, 409 on a second call against the same invoice
  (Invariant 1), and 422 with a discriminated error code for each of
  the rejection causes above (balance mismatch, null `issueDate`,
  incomplete `lineAccounts`, unresolved config/currency).
- Assert the command rejects with 422 `POSTING_DISABLED` while
  `postingEnabled` is unset or `false` for the organization, even with both
  accounts configured, and creates no posting, journal entry or event; the
  same invoice posts once the setting is `true`.

- Assert `GET /api/ledger_invoices/settings` returns the active
  organization's three account ids, `postingEnabled` (`false` when unset) and
  `updatedAt`, `403` without
  `ledger_invoices.settings.manage`, and never another organization's
  values in a two-organization tenant.
- Assert `PUT /api/ledger_invoices/settings` requires
  `ledger_invoices.settings.manage` (403 without it), validates the
  body with zod (400), rejects an account id outside the active
  tenant/organization (422 `ACCOUNT_OUT_OF_SCOPE`), rejects a missing
  organization (422 `ORGANIZATION_REQUIRED`), and rejects a stale `updatedAt`
  with 409 without partial writes. Saving organization A's accounts must not
  change organization B's, and a posting in each organization must use its
  own accounts. Race two initial writes with null versions, then repeat with
  two writers holding the same existing version and different complete account
  sets. Each race yields exactly one 200 and one 409. GET and posting must
  see a complete committed set. Force an error on the second or third write,
  verify all prior values and the version survive, then save concurrently
  for a different organization to confirm independent configuration.
- Run against the current Sales schema without an invoice-rate column. A
  base-currency invoice posts with unchanged amounts and no rounding line.
  Assert the ledger result and event carry rate `'1'` and the resolved
  `amountCurrency`. A foreign-currency invoice returns 422
  `EXCHANGE_RATE_MISSING` before any journal/AR writes or emission.
- With the Sales invoice-rate column deployed, assert a foreign-currency
  invoice with a positive stored `exchangeRate` posts every
  line with `amountCurrency` in the invoice currency and `debit`/`credit`
  converted to the base currency (half-up), balances exactly, and — when its
  converted lines leave a remainder — adds exactly one rounding line on
  `roundingAccountId` with rate `1`, leaving the VAT line untouched.
- Assert `EXCHANGE_RATE_MISSING` for a non-base-currency invoice with a null
  rate, `ROUNDING_ACCOUNT_UNSET` when a remainder exists and no rounding
  account is configured, and `ROUNDING_DIFFERENCE_TOO_LARGE` beyond the
  half-smallest-unit × converted-line tolerance — each before any
  `JournalEntry` row exists.
- Assert the restated Invariant 2: after posting a mix of base- and
  foreign-currency invoices, the receivable account's summed `debit` equals
  the sum of the booked base-currency receivable debits, not a raw sum of
  invoice-currency `grandTotalGrossAmount`.

## Edge Cases & Failure Scenarios

### Invoices imported from an external ledger

[PR 9641](https://github.com/open-mercato/open-mercato/pull/9641) (open; it
implements `.ai/specs/2026-11-06-sales-invoice-import-write-path.md`) lets an
accounting integration, first `@open-mercato/sync-xero`, store invoices that
another system issued and has already booked in its own ledger. The cases
below were checked against that PR at head `ab7f5320c8`.

- **Double posting.** An imported invoice mirrors an entry that already exists
  in the source ledger. Posting it here books the same revenue, VAT and
  receivable a second time. Nothing in `sales` marks an invoice as imported.
  That spec defers a provenance column, and an invoice without an order is
  already accepted.
- **Negative lines.** PR 9641 allows negative amounts on five line fields of
  any `kind`, and on `taxTotalAmount`, `subtotalNetAmount` and
  `grandTotalNetAmount`. The gross totals stay at or above zero. This command
  refuses such an invoice before any write:
  - `discount` and `adjustment` lines are rejected (Design decisions,
    "Line-kind scope");
  - a negative line total on any other `kind` is negative revenue, rejected
    with 422 `UNPOSTABLE_INVOICE_AMOUNTS` (Commands);
  - the ledger itself accepts only nonnegative amounts, with exactly one
    positive side per line.
- **Header totals not derived from the lines.** Invoices already store the
  header totals the caller sends. An import sends the source system's totals,
  which can differ from the sum of the lines when the source rounds at another
  level. The balance-identity check (Design decisions, "Header-level discounts
  are out of scope") rejects any difference with 422 and posts nothing. Phase 1
  books no rounding difference in the base currency: the rounding line exists
  only for a foreign-currency conversion.
- **Lines replaced after posting.** `PUT /api/sales/invoices` with
  `replaceLines: true` deletes every line and inserts new lines with new ids,
  also on an invoice that has payment allocations. Undo restores the old ids.
  After a posting, the journal entry keeps the old amounts, and the
  `SalesInvoiceLineRevenueAccount` rows keep line ids that no longer exist
  (they hold FK-ids only, by design).
- **Invoice removed after posting.** Undo of `sales.invoices.create` deletes
  the invoice row when no payment allocation, credit memo or note references
  it. A posting from this module does not count as a reference, because
  `sales` cannot depend on this module.
- **No re-validation or reversal.** Neither of the two cases above re-validates
  or reverses the entry. This is the gap named in Risks & Impact Review ("`sales`
  can edit a `SalesInvoice`'s lines/amounts…"), now reachable through a
  documented API. The import spec states that nothing computes from invoice
  lines today. Once this module ships, the posting does. This module closes the
  gap by refusing those writes on a posted invoice ("Changes to a posted
  invoice" below).
- **Foreign-currency imports.** They are rejected with 422
  `EXCHANGE_RATE_MISSING` until Sales stores the invoice rate (Design
  decisions, "Foreign-currency invoice delivery"). In Phase 1 the cases above
  therefore concern base-currency imports only.

**Phase 1 rule: invoices that mirror an external ledger are not posted.**

Resolved by the sales maintainers on 2026-11-30 in
[PR 9641, comment 7273347693](https://github.com/open-mercato/open-mercato/pull/9641#issuecomment-7273347693),
in answer to the general-ledger note
[7139757213](https://github.com/open-mercato/open-mercato/pull/9641#issuecomment-7139757213):
an invoice that mirrors an external ledger does not reach the Open Mercato
ledger, and no `sales` field is required to mark it.

- **One system of record per instance.** One Open Mercato instance keeps its
  books in one system. A tenant on Xero keeps its books in Xero and does not
  enable sales invoice posting; a tenant whose invoices Open Mercato issues
  keeps its books in Open Mercato. Several systems of record in one instance
  are out of scope.
- **The organization setting enforces it.** `postingEnabled` (Module Config) is
  `false` by default and independent of the account settings. While it is off,
  the command rejects with 422 `POSTING_DISABLED` before any write. An admin
  turns it on only where Open Mercato issues the invoices. The module is
  enabled per application in `modules.ts`, not per organization, so this
  setting is the per-organization switch.
- **A provenance column is an optional follow-up, not a condition.** `sales`
  already stores `SalesAmountsMode` (`computed` / `external`) on orders
  (`totals_mode`) and order lines (`amounts_mode`). An `amounts_mode` column on
  `SalesInvoice` would follow the same pattern and belongs to `sales`. If it is
  added, the command can also reject an `external` invoice with 422 before any
  write, without relying on configuration; until then the setting alone is the
  gate.
- **Not used as the predicate:** a `SyncExternalIdMapping` row. The entity has
  no field that records which system issued a record. The Xero App Spec treats
  a `sync_xero` row on `sales.invoice` as the signal of a Xero-sourced invoice,
  but that is one integration's convention, and the import spec writes the row
  only after the invoice commits.
- **Not chosen:** posting imported invoices as a second copy of the source
  ledger. That counts revenue and VAT twice whenever both ledgers feed the same
  reports.

### Operation date of an issue date with a time of day

`sales_invoices.issue_date` is a `timestamptz`. The sales API takes
`issueDate` through `z.coerce.date()`: a date-only value (`'2034-01-20'`) is
stored as midnight UTC, a value with an offset keeps its moment, a value with
a time and no offset is read in the server's time zone, and a missing value
becomes the current moment. OM has no tenant or organization time zone (the
`timezone` columns that exist belong to customers, planner, staff, warehouses,
sync schedules and sales delivery windows). The ledger stores
`operation_date`/`document_date` as `date` and compares fiscal periods on the
UTC day of the instant it receives.

Rule (resolved in `lib/postingDates.ts`, a pure function that uses UTC
accessors only, so its result does not depend on the server's time zone):

- **An explicit `operationDate`** (`YYYY-MM-DD`, a real calendar day) is the
  posting day. It is sent to the ledger as UTC midnight of that day and used
  as both the operation date and the document date.
- **Without one, an issue date that is exactly midnight UTC** posts on that
  UTC day (date-only values from the sales API keep working unchanged).
- **Any other issue moment** answers 422 `OPERATION_DATE_REQUIRED` before any
  write: its calendar day depends on a time zone this module does not know, so
  it is never derived silently.

The posting day is returned by the command and the route as
`operationDate` and published in `ledger.journal_entry.posted`.

> ⚠ NEEDS HUMAN CONFIRMATION (domain): whether the operation date
> (art. 20 UoR) is the invoice issue date or the date of sale or delivery,
> and whether one explicit day may serve as both the operation date and the
> document date. Working decision: the issue date's day, or the explicit day,
> fills both.

### Changes to a posted invoice

The same comment settles who stops a change to a posted invoice. The case
arises only where Open Mercato both issues and posts invoices.

- **This module blocks the change, and `sales` adds no code for it.** A
  correction of a posted invoice is a separate credit memo
  (`sales.SalesCreditMemo`), not an edit. Posting credit memos stays out of
  scope in Phase 1 (Out of scope).
- **Mechanism: a command interceptor** in this module's
  `commands/interceptors.ts`. `sales` writes invoices through the commands
  `sales.invoices.create`, `sales.invoices.update` and `sales.invoices.delete`,
  and `PUT /api/sales/invoices` dispatches them. The command bus runs every
  matching interceptor's `beforeExecute` before a command and `beforeUndo`
  before an undo; either hook can refuse. The interceptor declares no
  `features`, because an interceptor with `features` runs only for callers
  holding them.
- **Payment allocations stay with `sales`.** The 409 that PR 9641 returns for
  `replaceLines: true` while a payment allocation references the invoice
  (`invoice_lines_held_by_payment`), and for the undo of such a replacement, is
  a `sales` rule that holds until
  [#7202](https://github.com/open-mercato/open-mercato/issues/7202) sets how
  allocations maintain paid and outstanding amounts. This module neither
  depends on it nor replaces it.
- **With posting disabled there is nothing to block.** On an instance whose
  books are in Xero, `postingEnabled` stays off and nothing is posted. How Xero
  corrections arrive (line edits or credit notes) is decided by the `sync_xero`
  mapping, not by this module.

**What the interceptor refuses** (checked against `sales` on main,
2026-11-30). `sales.invoices.update` takes a partial body: its schema accepts
`lines`, but the command applies only the header (`invoiceNumber`, status,
`issueDate`, `dueDate`, `currencyCode`, the eight header amounts through their
`<field>Exact` values, `metadata`) and ignores `lines`; changing only the due
date sends `{ id, dueDate }`. `replaceLines` exists only with PR 9641. The
undo of an update restores the whole header from its `before` snapshot. The
interceptor therefore refuses real changes, not the presence of a field. On an
invoice that has a `SalesInvoiceGlPosting` row it answers 409 `INVOICE_POSTED`
(with the changed `fields`) for:

- `replaceLines: true`, always: it gives every line a new id, and the posting
  rows point at the old ones;
- a value that differs from the stored one in `invoiceNumber`, `currencyCode`,
  `issueDate`, `orderId`, or one of the amounts the entry is built from
  (`subtotalNetAmount`, `subtotalGrossAmount`, `discountTotalAmount`,
  `taxTotalAmount`, `grandTotalNetAmount`, `grandTotalGrossAmount`, compared as
  exact decimals);
- `sales.invoices.delete`;
- the undo of `sales.invoices.create`, and the undo of an update whose
  restored values differ in the fields above.

It lets through `dueDate`, status, `metadata`, custom fields, `lines` without
`replaceLines` (no effect on main), and `paidTotalAmount`/`outstandingAmount`,
which are settlement amounts the entry does not use and payment maintenance
changes (#7202).

> ⚠ NEEDS HUMAN CONFIRMATION (domain): which fields of a posted sales
> invoice may change without a correcting document. UoR art. 22 ust. 1 forbids
> alterations of accounting documents and art. 22 ust. 2 requires a correcting
> document sent to the counterparty for errors in an external own document, but
> the Act does not say whether the due date, status or metadata of the system
> record are part of the document. Working decision: as listed above.

- Unknown: whether any write path changes invoices outside the command bus
  (for example a direct ORM write from an integration). Such a path would not
  pass the interceptor.

## Risks & Impact Review

- **Delivery dependencies.** Posting depends on the ledger contract in #5663
  (merged 2026-12-01) and the implementation in #9860 (merged
  2026-11-27). #5962 is a
  precedent. The registry proposal #5955 closed unmerged on 2026-11-15 and
  main has no `contractors` module. No Phase 1 deployment depends on the
  registry. Without it, omit the optional contractor ID.

- **Data integrity.** The main risk mirrors Accounts Payable's own
  named one: a wrong `accountId` in `lineAccounts` posts revenue to
  the wrong place — silently wrong numbers, not a crash. Mitigated by
  validating every `accountId` resolves to a real `LedgerAccount`
  before posting, and by `ledger.postJournalEntry`'s own balance
  check catching any amount mismatch.
- **Cascading failures.** None distinct from any other single,
  synchronous `postJournalEntry` caller. Failure to enqueue its post-commit
  notification requires reconciliation (Events).
- **Tenant & data isolation.** Same profile as every other module in
  this family — both new entities are tenant/org-scoped, and the
  command never crosses tenant/organization boundaries.
- **Migration & deployment.** Low — two new, empty-by-default tables,
  no change to `sales` or `ledger` schema.
- **The `customers` ↔ `contractors` gap (see Design decisions) is
  real and unresolved.** For most invoices (no `contractorId`
  supplied),
  `contractorSnapshot` will simply be absent — a real audit-trail gap
  on the sell side that Accounts Payable does not have on the buy
  side. Not fixed here; named explicitly so it isn't rediscovered
  later as a surprise.
- **No bulk-posting tool in Phase 1.** A tenant enabling this module
  after already having a backlog of finalized invoices must post them
  one at a time — an operational limitation, not a data-integrity one
  (see Migration & Deployment).
- **`sales` can edit a `SalesInvoice`'s lines/amounts after this
  module has posted it, silently desynchronizing the two — and the
  same is true of a soft-delete.** This
  module never writes to `sales`, and `sales`'s own `sales.invoice.updated`
  event (confirmed in that module's generated docs) implies an edit
  path exists after creation. Mitigation (2026-11-30): this module
  refuses changes to a posted invoice through a command interceptor on
  `sales.invoices.*` (Edge Cases & Failure Scenarios, "Changes to a
  posted invoice"), and a correction is a separate credit memo. Until
  that interceptor ships, and for any write that bypasses the command
  bus, nothing here checks for a later edit or re-validates the posting
  once made — the
  `JournalEntry` reflects the invoice's state at posting time only,
  with no re-sync mechanism if `sales` amounts change afterward.
  Reads exclude `deletedAt` rows going forward (see Commands), but an
  invoice soft-deleted in `sales` *after* this module has already
  posted it leaves the `JournalEntry` standing with no corresponding
  live invoice — whether that should trigger a reversal is a real,
  unresolved question, named here rather than designed around. A
  real, unresolved audit-integrity gap this document does not fix,
  named rather than silently assumed away.
- **The posted-invoice interceptor can race a posting.** The interceptor
  checks for a posting record in `beforeExecute`, outside the `sales`
  transaction. A `sales.invoices.update` that passes the check just before a
  posting commits, and writes just after it, changes an invoice that is
  already posted. The guard takes the posting lock (`postingLockKey`) before
  it checks, so an edit that arrives while a posting is in flight waits for it
  and is then refused, and an edit that cannot get the lock in time answers
  503 instead of passing (TC-SIGP-006, first two cases). The posting reads the
  invoice through the query engine without a row lock, so the remaining window
  is an edit checked before the posting starts and written after it commits
  (TC-SIGP-006, third case, kept as `test.fail`). Severity: medium (the
  ledger and the invoice disagree); likelihood: low (two actions on the same
  invoice within milliseconds). Residual risk: the posted amounts stay intact
  in the journal entry and in the append-only posting rows, so the disagreement
  is detectable by comparing the invoice with its entry.
  > ⚠ NEEDS HUMAN CONFIRMATION (architecture): working decision for the
  > first implementation: accepted risk, documented here and pinned by the
  > `test.fail` case, so a fix shows up as a test that starts passing. Target:
  > an extension point in `sales` called inside the `sales` write transaction.
  > Other options considered: a
  > check inside the `sales` transaction (needs a `sales` hook, which the sales
  > maintainers declined to require), a re-read of the invoice after posting,
  > or a lock that the interceptor cannot hold past `beforeExecute`.
- **A composed posting call is refused.** `postSalesInvoiceToLedger` always
  owns its transaction: the per-invoice advisory lock opens a transaction of its
  own and `ledger.journal_entry.posted` is published after that commit. A call
  that passes a caller transaction (`ctx.transactionalEm`) is refused with an
  internal error before any read or write, instead of running outside the
  caller's transaction and publishing the event before the caller commits. No
  module composes this command today.
  > ⚠ NEEDS HUMAN CONFIRMATION (architecture): revisit when a module needs to
  > post a sales invoice inside its own transaction (the advisory lock would
  > then have to be taken on the caller's transaction).
- **The posting day of an invoice issued with a time of day.**
  `sales_invoices.issue_date` is a `timestamptz`, while the ledger stores the
  operation and document dates as `date` and takes the UTC day of the instant
  it receives. Deriving the day silently would shift invoices whose issue
  moment is not UTC midnight (local midnight in Warsaw, `2034-01-15 00:00+01`,
  is `2034-01-14T23:00Z`; sales also defaults a missing `issueDate` to the
  current moment), and near a month end that picks the wrong, possibly locked,
  fiscal period. Mitigation: the posting never derives a day from such a
  moment; it requires an explicit `operationDate` (422
  `OPERATION_DATE_REQUIRED`) and posts a UTC-midnight issue date on its own day
  (Edge Cases & Failure Scenarios, "Operation date of an issue date with a time
  of day"). Residual risk: a caller can send a wrong explicit day; the entry
  then carries that day as both operation and document date, as entered. OM
  has no organization time zone, so the module cannot check the day itself.
  > ⚠ NEEDS HUMAN CONFIRMATION (architecture): whether an
  > organization time zone should later replace the explicit day for
  > ambiguous issue moments. Working decision: explicit day, no time zone.
- **An invoice imported from an external ledger can be booked twice:
  once at its source and once here.** The write path in
  [PR 9641](https://github.com/open-mercato/open-mercato/pull/9641) makes
  imported invoices a supported `sales` use, and nothing on the invoice
  marks them. The mitigation, confirmed by the sales maintainers on
  2026-11-30, is one system of record per instance, enforced by the
  organization setting `postingEnabled`, off by default and turned on
  only where Open Mercato issues the invoices (Edge Cases & Failure
  Scenarios, "Invoices imported from an external ledger"). If `sales`
  adds the optional `amounts_mode` column, the command also rejects an
  `external` invoice with 422. Negative lines, and header totals that differ from the lines,
  are refused before any write. Lines replaced after posting, or an
  invoice removed by create undo, are refused by this module's command
  interceptor, as in the previous item.
- **Output VAT loses its per-rate breakdown at the GL-posting level**
  (see Design decisions, "Aggregating every line's tax") — any
  process needing a JPK_V7-style rate breakdown (23%/8%/5%/0%/zw.)
  must read `sales.SalesInvoiceLine` directly, not this module's
  posting.

- **The receivable only grows until #6055 is deployed.** This module credits
  revenue and VAT and debits the receivable on invoice recognition; receipts
  are credited by Cash & Bank Management (#6055), not here. A tenant running
  this module without #6055 sees an ever-growing receivable account. Even
  with #6055, an invoice's balances in `sales` stay stale until the Phase 2
  payment bridge and the `sales` invoice-balance change land (Design
  decisions, "Contract with Cash & Bank Management"). Acceptable as a staged
  delivery; per-customer reconciliation and aging need both.
- **API-only in Phase 1.** There is no UI button to post an invoice until
  `sales` has an invoice surface (Backend Pages). Posting is done through
  the route by an integration or an operator script.

- **FX conversion depends on a `sales` column this module does not own.**
  A foreign-currency invoice can only post once
  `SalesInvoice.exchangeRate` exists and is filled (Multi-Currency #6190's
  column and backfill). Until then the command rejects it with
  `EXCHANGE_RATE_MISSING` rather than inventing a rate — a named delivery
  dependency, not silent breakage. The rounding tolerance and the single
  booking-day rate are the team's 2026-10-23 decision and are not yet
  controller- or maintainer-reviewed.
- **Organization-scoped configuration is a correctness requirement, not a
  nicety.** Because the configured accounts are organization-scoped while
  `ModuleConfigService` keys only by tenant, storing one value set per tenant
  would post organization B's revenue into organization A's accounts. The
  organization-qualified keys (Module Config) plus the `ACCOUNT_OUT_OF_SCOPE`
  guard are the mitigation; a posting with no active organization is refused
  outright.

## Out of scope


- A full Accounts Receivable subledger (customer statements, aging,
  dunning, collections) — needs two prerequisites that do not exist:
  `sales` maintaining invoice `outstandingAmount`/`paidTotalAmount` from
  payment allocations (today payments update orders only), and the receipt posting into `ledger`, which #6055 specifies (see Design
  decisions, "No subsidiary ledger in Phase 1"). Both are named dependencies
  of any future receivable reconciliation, not designed here.
- **Receipt posting** (debit bank/cash, credit the receivable when a
  customer pays) — specified in Cash & Bank Management (#6055); not designed
  here. The `sales`-side payment bridge is Phase 2 of this module, and
  invoice-balance maintenance is a `sales` change (Design decisions,
  "Contract with Cash & Bank Management").
- **The posting widget** — Phase 2, blocked on an invoice surface in
  `sales` (Backend Pages).
- Reversing or voiding a posted invoice's journal entry — a future
  `reverseSalesInvoicePosting` command would call
  `ledger.reverseJournalEntry`, symmetrically with Accounts Payable's
  own (undesigned) reversal story; not needed until a real caller asks
  for it.
- Automatic per-line revenue-account mapping — Phase 1 is manual,
  matching Accounts Payable's own explicit Phase 1 stance (see Design
  decisions); a future automation belongs to Posting Rules Engine or
  its own document, not here.
- Bridging `customers.CustomerEntity` to `contractors.Contractor` —
  genuinely unresolved (see Design decisions, Risks); no confirmed
  need for automatic resolution exists anywhere in this codebase yet.
- Credit memos (`sales.SalesCreditMemo`) — a future, separate posting
  path (the natural mirror of a vendor credit note, itself undesigned
  in Accounts Payable); Phase 1 covers invoices only. A credit memo is
  also how a posted invoice is corrected (Edge Cases & Failure
  Scenarios, "Changes to a posted invoice"), so until this path exists
  a correction reaches `sales` but not the ledger.
- Cost of goods sold / inventory reduction on a sale — a WMS/inventory
  concern, not a revenue-recognition one; this document posts only the
  revenue/receivable/VAT side of a sale.
- Bulk-posting a backlog of pre-existing invoices — an operational
  tool, not a schema or design concern (see Risks).
- Header-level discount apportionment — Phase 1 rejects any invoice
  whose header total doesn't match Σ(lines) (which a header discount
  is one, but not the only, way to cause) rather than designing an
  apportionment method or a contra-revenue account nobody has asked
  for yet (see Design decisions).
- Per-line `discount`/`adjustment` posting — Phase 1 rejects any
  invoice containing such a line rather than guessing which of three
  distinct accounting treatments (trade discount, settlement
  discount, invoice-time allowance) a generic `kind` value represents
  (see Design decisions, "Line-kind scope").
- FX gain/loss, revaluation and rate sourcing — after Sales deploys the
  invoice-rate column, the Phase 1 algorithm posts a foreign-currency invoice, converting each line at the invoice's single
  stored booking-day `SalesInvoice.exchangeRate` (Design decisions,
  "Foreign-currency invoice"). What stays out of scope: computing or
  backfilling that rate (Multi-Currency #6190 owns the column, its backfill
  and re-resolution), revaluation/`fx_revaluation`, FX gain/loss accounts,
  per-line or multiple rates per invoice, and rate sourcing. The required
  `currencyCode` → `currencyId` lookup remains part of this module.
- A per-tax-rate output-VAT account structure — the aggregation gap
  named in Risks is real but not solved here; no confirmed consumer
  for a rate-level breakdown has been named.
- Detecting or reacting to a `sales`-side edit to an already-posted
  invoice — named in Risks, not designed around.

## Final Compliance Report — 2026-09-10 (rev. 2 — structured Compliance Matrix)

The initial draft's Final Compliance Report (see Changelog, "Initial
full first draft" and "Independent review pass, eleven issues fixed")
documented one independent, fresh-context adversarial review pass
against real `sales` source code (entities, commands, generated docs),
`2026-08-18-general-ledger-core-engine.md`,
`2026-09-06-accounts-payable.md`, and
`2026-09-06-contractor-registry.md`, and fixed eleven issues there
(mis-cited `contractorBankWhitelistCheck` ownership, a real
double-entry balance bug from an unhandled header discount, an
undesigned currency-resolution gap, and eight others — full list in
the Changelog entries below). That pass verified every specific claim
about `sales`'s real schema directly against
`packages/core/src/modules/sales/data/entities.ts`,
`commands/documents.ts`, and the module's own generated docs — not
recalled from memory — and confirmed the Contractor Registry citation
against that document's current, correct committed text.

That report was narrative only; it did not follow this skill's own
[Final Compliance Review](../skills/om-spec-writing/references/compliance-review.md)
gate in its required form (an AGENTS.md-by-AGENTS.md Compliance
Matrix, an Internal Consistency Check, and an explicit Verdict) — the
gap Fixed Assets' own Final Compliance Report correctly fills and
this revision now closes. A separate,
fresh-context scope-cohesion check (checklist §1.2, delegated per the
skill's own requirement — "the author cannot adversarially re-read its
own spec") returned **COHESIVE — one capability, ship as one module**:
every piece (the command, the two entities, the settings page, the
read route, the contractor-snapshot handling) exists solely to support
the one integration seam named in the TLDR, and no text in the
document ever admits a part functions independently of the others.

This revision also added, rather than retroactively claimed, the
concrete spec content the matrix below cites: the settings page's and
widget-injection action's actual construction (`<CrudForm>`,
`<StatusBadge>`, `useGuardedMutation`, `apiCall`, `useT()` — Backend
Pages), the `GET` route's `metadata`/`requireFeatures` export and its
explicit no-caching rationale (API Contracts), and the command's
zod-validation step (Commands) — none of that UI/route detail existed
in the draft this matrix would otherwise have to mark non-compliant.

One workflow step this document did not follow: the skill's Step
3–4 Skeleton Spec + Open Questions gate. The full draft was written
directly, per the maintainer's explicit go-ahead, on the strength of
Accounts Payable's already-proven, directly-analogous pattern (same
posting shape, same Phase-1 manual-mapping stance) — not because the
gate was overlooked. Writing a skeleton retroactively, after a
reviewed full draft already exists, would not surface anything the
review above hasn't already covered.

### AGENTS.md Files Reviewed

- `AGENTS.md` (root)
- `packages/core/AGENTS.md`
- `packages/ui/AGENTS.md`
- `packages/ui/src/backend/AGENTS.md`
- `packages/cache/AGENTS.md`
- `packages/events/AGENTS.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | No direct ORM relationships between modules | Compliant | `SalesInvoiceGlPosting.salesInvoiceId`/`journalEntryId`/`contractorId` and `SalesInvoiceLineRevenueAccount.salesInvoiceLineId`/`accountId` are all plain FK-ids, explicitly "no ORM relation" (Architecture → Entities) |
| root AGENTS.md | Filter by `organization_id` | Compliant | Both new entities are tenant/org-scoped (Data Models); the command scopes every `sales`/`ledger`/`currencies` read by `tenantId`/`organizationId`, and the module config uses organization-qualified keys so one organization's accounts never configure another's (Module Config, Commands) |
| packages/core/AGENTS.md → API Routes | API routes MUST export `openApi` | Compliant | All routes — `GET`/`POST /api/ledger_invoices/postings/:salesInvoiceId[/post]`, `GET`/`PUT /api/ledger_invoices/settings` and `GET /api/ledger_invoices/settings/accounts` — are `openApi`-documented per File Manifest and Implementation Plan step 5 |
| packages/core/AGENTS.md → API Routes | `metadata` export with per-method `requireAuth`/`requireFeatures` | Compliant | Each route exports `metadata` with `requireAuth: true` and a feature on its method: `invoices.post` for the two posting routes, `settings.manage` for both settings routes; no top-level `export const requireAuth` |
| packages/core/AGENTS.md → CRUD Factory | CRUD APIs use `makeCrudRoute` | N/A | No CRUD collection in Phase 1 — the mutation is a custom write route (`POST .../post`, mapped to `update` in the mutation guard registry, mirroring Accounts Payable's own `.../post` route) dispatching `postSalesInvoiceToLedger` via `commandBus`, not a `makeCrudRoute` list/detail surface; the other route is a bespoke single-record GET |
| packages/core/AGENTS.md | All user input validated with zod before persistence | Compliant | `postSalesInvoiceToLedger`'s input shape and the settings `PUT` body are validated via `data/validators.ts` before any business-rule check or write (Commands, API Contracts) |
| packages/core/AGENTS.md → Encryption | Encryption maps for PII/GDPR columns | N/A | Neither new entity carries a free-text or PII field (FK-ids + timestamps only); the one PII value in this flow (`contractorSnapshot`: name, NIP) is written onto `ledger.JournalEntryLine.contractorSnapshot` — that module's own column and encryption surface, not this module's, mirroring Accounts Payable's established precedent exactly |
| packages/core/AGENTS.md | Optimistic locking (`updatedAt`) on user-editable entities | N/A for the two entities; Compliant for the settings write | Both new posting entities are write-once/append-only — no `updatedAt`, matching `JournalEntry`'s immutable-posting precedent. The one user-editable surface is the module configuration, and the settings `PUT` compares the supplied `ModuleConfig.updatedAt` and returns 409 `CONFLICT` on a stale save (API Contracts, Backend Pages), which `CrudForm` surfaces as the standard conflict bar |
| packages/core/AGENTS.md | Cross-module touchpoints name mechanism, owner, and module-absent behavior | Compliant | `sales`/`ledger` (hard `requires`, direct-entity-read / `commandBus`) and `contractors` (optional peer, `tryResolve`, omitted ID works without a registry, explicit ID requires a scoped live match) are all named explicitly in Cross-module integration |
| packages/events/AGENTS.md | No direct cross-module calls; events for side effects | Compliant | No direct cross-module *service* calls; writes into `ledger` go through `commandBus.execute('ledger.postJournalEntry', ...)`; reads of `sales.SalesInvoice`/`SalesInvoiceLine` and `ledger.LedgerAccount` are the sanctioned hard-dependency direct-entity-read pattern (see Cross-module integration), not a rule violation; Phase 1 declares no AR event and publishes the existing persistent ledger event after commit |
| packages/cache/AGENTS.md | Cache resolved via DI; tenant-scoped tags; invalidation declared per write path | N/A | Both GETs read the database. The status route uses the unique posting index and the settings route fetches four qualified keys in one snapshot. |
| packages/ui/AGENTS.md | Backend forms use `<CrudForm>`; non-`CrudForm` writes use `useGuardedMutation` | Compliant | Backend Pages: the settings page uses `<CrudForm>`/`<FormField>`; the posting widget (`useGuardedMutation(...).runMutation(...)`) is Phase 2, so Phase 1 has no non-`CrudForm` UI write |
| packages/ui/src/backend/AGENTS.md | All HTTP goes through `apiCall`/`apiCallOrThrow` (never raw `fetch`) | Compliant | The settings page is a `<CrudForm>` loading `GET /api/ledger_invoices/settings` and saving through the `PUT`, with its submit path on `apiCall` (the Phase 2 widget's reads and trigger will too) — no raw `fetch` |
| root AGENTS.md (Design System Rules) | Semantic status tokens, Tailwind text scale, shared primitives, `aria-label` on icon-only buttons | N/A in Phase 1 (applies to the Phase 2 widget) | `<StatusBadge>` for posted/not-posted status (semantic tokens only, e.g. `bg-status-success-bg`, never `bg-green-*`); neither new control is icon-only, so no `aria-label` gap applies |
| checklist §5 | i18n keys planned for all user-facing strings | Compliant | Settings-page labels/errors (and the Phase 2 widget's status text) go through `useT()` (client) / `resolveTranslations()` (server) — no hard-coded strings |
| checklist §1.2 | Spec covers ONE independently deployable capability (fresh-context subagent check) | Compliant | **COHESIVE** verdict from an isolated, fresh-context review given only this spec file — no text in the document admits any part functions independently of the others (see narrative above) |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | Every field the `GET` route returns traces to a `SalesInvoiceGlPosting` column; no field appears in one section and not the other |
| API contracts match UI/UX section | Pass (corrected 2026-10-09, 2026-11-19) | Phase 1 has no posting UI: the `POST`/`GET` posting routes are called by API clients, and the widget that would call them is Phase 2 (Backend Pages); the settings page maps 1:1 to the three Module Config values and to the settings `GET`/`PUT` routes. The earlier "Pass" assumed an invoice detail page that `sales` does not have; the earlier settings-save endpoint did not exist |
| Risks cover all write operations | Pass | The sole mutating command (`postSalesInvoiceToLedger`) has named Risk entries covering wrong-account misposting, the discount rejection, post-posting `sales`-side edits desyncing the entry, and the VAT per-rate aggregation gap |
| Commands defined for all mutations | Pass | The posting command writes both new entities in one transaction. The settings PUT uses the separate compare-and-write transaction defined in Module Config. |
| Cache strategy covers all read APIs | N/A | No caching declared (see Compliance Matrix) |

### Non-Compliant Items

None outstanding. This revision's additions (the `metadata`/
`requireFeatures` wording, the zod-validation sentence, the settings-
page and widget UI construction, the i18n plan, and the explicit
no-caching rationale) closed every gap the prior narrative-only report
had left implicit rather than explicitly answered or marked N/A. See
the Changelog entry below for the full list of what changed this
revision.

### Verdict

- **Compliant with the repository rules; re-run 2026-10-09.** The second-round review corrected two design claims (Invariant 2 and the "subsidiary ledger" decision; the widget host) and several mechanical items; the 2026-09-10 "Fully compliant" wording is superseded. API-only Phase 1 and the #6055 ownership split are decided (Backend Pages, Design decisions). Not yet approved by a maintainer. The `customers` ↔ `contractors` identity
  bridge remains a flagged, unresolved gap by design (see Design
  decisions, Risks, Out of scope) — a named gap, not a compliance
  failure.

## Changelog

### 2026-09-10 — Initial full first draft

Written from scratch — nothing existed under this filename before
today, despite being named as a future dependency by #5663 (2026-08-18),
#5962 (2026-09-08), and Contractor Registry (2026-09-06) for the past
several days. Grounded directly in `sales`'s real, shipped code
(entities, commands, events, generated docs) rather than assumption.
Key decisions: an explicit command (not an event subscriber),
mirroring Accounts Payable's posting mechanics with debits/credits
reversed, two new thin additive entities (no duplication of `sales`'s
own invoice data), and an honest, named gap on the `customers` ↔
`contractors` bridge rather than a speculative one.

### 2026-09-10 (cont.) — Independent review pass, eleven issues fixed

Went through one independent, fresh-context adversarial review pass,
grounded against the real `sales` module source (entities, the actual
`createInvoiceCommand`, generated docs) and against Accounts Payable's
and Contractor Registry's own committed specs, rather than trusting
citations at face value. Found and fixed eleven issues: a fabricated
citation attributing `contractorBankWhitelistCheck`/`tryResolve` to
`accounts_payable` when it actually lives exclusively in the sibling
`accounts_payable_payments` module (fixed in three places, with an
honest fail-open-vs-fail-closed policy contrast added instead); a false
claim that this module is the first to use widget injection, when both
Accounts Payable and Contractor Registry already do (fixed to cite
them); a real double-entry balance bug where header-level
`discountTotalAmount` was silently dropped, which would make
`ledger.postJournalEntry`'s balance check correctly reject every
discounted invoice (fixed with an explicit Phase-1 precondition —
reject non-zero discounts rather than attempting apportionment); an
unaddressed `sales.SalesInvoice.currencyCode` (string) → `ledger`'s
required `currencyId` (FK) resolution gap (fixed by adding a
`currencies.Currency` lookup step and `currencies` as a third hard
dependency); an unaddressed nullable `issueDate` → non-nullable
`operationDate` mapping (fixed by rejecting a null `issueDate`
explicitly); an unnamed multi-VAT-rate aggregation gap relevant to
JPK_V7 rate breakdowns (fixed by naming it explicitly in Design
Decisions, Risks, and Out of Scope); an unnamed risk that `sales` can
still edit invoice lines after this module has posted them, desyncing
the `JournalEntry` (fixed by adding a named Risk and Out of Scope
entry); an internal contradiction between "no feature gates reading"
and the GET route's own feature requirement (fixed the wording to "no
*separate* feature"); a mischaracterization of Accounts Payable's VAT
design as something this module simplifies away from, when it actually
mirrors it (fixed the paragraph); an inexact "verbatim" quote claim
(fixed to "closely mirrors" with the corrected exact quote); and six
Testing Strategy gaps corresponding to the fixes above (added). Full
trail in the Final Compliance Report above.

Not yet reviewed by a human/maintainer. The `customers` ↔ `contractors`
identity bridge remains a flagged, unresolved gap by design — this
document names it rather than speculatively solving it, matching this
project's "don't design ahead of a confirmed need" discipline.

### 2026-09-10 (cont., again) — Structured Compliance Matrix, UI/route detail, scope-cohesion check

The prior "eleven issues fixed" pass verified every technical claim
directly but never actually ran this project's own
`om-spec-writing`/`compliance-review.md` gate in its required
structured form — a real process gap, not just a documentation one,
caught by comparing this document against Fixed Assets' own Final
Compliance Report. This pass closes it:

- Ran an isolated, fresh-context scope-cohesion check (checklist §1.2)
  against this spec file alone. Verdict: **COHESIVE** — no text in the
  document admits any part (command, settings page, read route,
  contractor snapshot) functions independently of the others.
- Added concrete spec content that had been silently absent rather
  than marked N/A: the settings page's and widget-injection action's
  actual UI construction (`<CrudForm>`, `<FormField>`, `<StatusBadge>`
  with semantic tokens, `useGuardedMutation`, `apiCall`, `useT()`/
  `resolveTranslations()` for i18n — Backend Pages), the `GET` route's
  `metadata`/`requireFeatures` export (API Contracts), an explicit
  no-caching rationale for that same route (API Contracts), and the
  command's zod-validation step (Commands).
- Replaced the narrative-only Final Compliance Report with the
  skill's actual required structure: an AGENTS.md Files Reviewed list,
  a rule-by-rule Compliance Matrix (16 rows, all Compliant or N/A with
  justification, zero silently-skipped items), an Internal Consistency
  Check, a Non-Compliant Items section (none outstanding), and an
  explicit Verdict (fully compliant).
- Named, rather than silently skipped, the one workflow step not
  followed: the Skeleton Spec + Open Questions gate (Steps 3–4) — the
  full draft was written directly on Accounts Payable's already-proven
  pattern, per the maintainer's explicit go-ahead, not by oversight.

Not yet reviewed by a human/maintainer.

### 2026-09-12 — Literature & Prior Art applied

Per the financial-spec-writing-process: re-verified three of this
document's own citations (AP's input-VAT-own-account quote, AP's
no-precedent-for-mapping quote, #5663's `documentType` enum) directly
against source — all exact, no corrections. Closed a real gap: this
document uses "receivable control account" four times with no citation
anywhere — added Kieso Ch.7 "Cash and Receivables," p.7-12, footnote 5
(more directly on-point than the general Ch.3 definition, since it
names accounts *receivable* specifically) and Ustawa o rachunkowości
art. 13/16/17, both already verified in the financial-module knowledge base ([#6016](https://github.com/open-mercato/open-mercato/pull/6016)).
Compared against ERPNext (docs.frappe.io — GL posting happens
automatically on Sales Invoice submission, not a separate command;
`SalesInvoiceGlPosting` here substitutes for the idempotency guarantee
Frappe's own `docstatus` gives ERPNext for free). Odoo not
independently re-verified this pass. Findings recorded in full in
the financial-module knowledge base ([#6016](https://github.com/open-mercato/open-mercato/pull/6016)) §3.

### 2026-09-14 — External review (PR #6046) addressed: two blockers, one major, four minors, four nits

`om-auto-review-pr` (@pkarw) found 2 blockers, 2 majors, 4 minors, 4
nits and returned the PR for a next pass. Deliberately did not
autofix the blockers or M1 on a carry-forward branch (the review's
own carve-out for architecture decisions) — worked through them with
the maintainer first, then applied:

- **B1 (blocker) — fixed.** "The debit and credit sides balance by
  construction" was false: independently re-verified directly against
  `createInvoiceCommand` in `sales/commands/documents.ts` and
  the invoice create/update schemas in `sales/data/validators.ts` that `sales.invoices.create`/
  `.update` write every header total straight from caller input, with
  no `calculateDocumentTotals` call and no `.superRefine` tying totals
  to line sums — so `grandTotalGrossAmount` can silently disagree with
  Σ(lines) for reasons far more common than a header discount alone.
  Replaced the narrower `discountTotalAmount === 0` guard with an
  explicit `grandTotalGrossAmount === Σ(line.totalNetAmount) +
  Σ(line.taxAmount)` precondition (decimal-safe comparison, not a bare
  `===` — folds in m1), the same invariant Accounts Payable enforces
  at invoice-creation time, checked here at posting time instead since
  this module doesn't own invoice creation. Updated: Design decisions,
  Commands, Testing Strategy, Out of scope.
- **B2 (blocker) — fixed.** The design had no reachable entry point
  for the module's only mutation — Backend Pages described a
  `useGuardedMutation` HTTP call that API Contracts said didn't exist.
  Added `POST /api/sales-invoices-gl-posting/postings/:salesInvoiceId/post`,
  a custom write route mapped to `update`, mirroring Accounts
  Payable's own `.../invoices/:id/post`. Updated: API Contracts,
  Backend Pages, File Manifest, Implementation Plan, Compliance
  Matrix, Internal Consistency Check.
- **M1 (major) — not fixed, deliberately.** `SalesLineKind` includes
  `discount`/`shipping`/`adjustment`, and a `discount` line's positive
  `totalNetAmount` would be credited to a revenue account exactly like
  a product line, inflating revenue. B1's balance-identity check does
  not catch this (a mis-categorized line can still sum correctly) —
  it needs its own architecture decision (a contra-revenue account,
  or a Phase-1 rejection of non-product/service lines) that this pass
  does not make. Left for a separate, dedicated decision.
- **M2 (major) — separately tracked.** Every `Related:` link and the
  `requires` array name modules/documents genuinely unmerged
  (`#5663`, `#5962`, `#5955`) — a real merge-ordering question for the
  maintainer, out of scope for this pass.
- **m1 — folded into B1** (decimal-safe comparison, not bare `===`,
  on the new balance-identity check).
- **m2 — fixed.** Added `deletedAt: null` to the Commands read of
  `SalesInvoice`/`SalesInvoiceLine`; named the remaining open question
  (a soft-delete *after* posting) explicitly in Risks rather than
  silently resolving it.
- **m3 — fixed.** Both unique indexes (Data Models) now include
  `tenant_id` alongside `organization_id`, matching
  `currencies_code_scope_unique` and every other comparable
  scoped-uniqueness constraint in the repo.
- **m4 — fixed.** Reworded the `packages/events/AGENTS.md` Compliance
  Matrix row: "no direct cross-module *service* calls", with the
  sanctioned hard-dependency direct-entity-read pattern named
  explicitly rather than left to read as a contradiction.
- **n1 — fixed.** Module id renamed `sales_invoice_gl_posting` →
  `sales_invoices_gl_posting` (plural, per root AGENTS.md →
  Conventions), cascaded through the permission scope, both API route
  paths, module metadata, `setup.ts`, and every citing sentence. The
  entity/table name `sales_invoice_gl_posting` (singular — one row per
  posting) is intentionally unchanged; it names a table, not the
  module.
- **n2 — fixed.** File Manifest now states its base path explicitly
  (`packages/core/src/modules/sales_invoices_gl_posting/`).
- **n3 — fixed.** Cross-module integration now cites the real
  mechanism (`packages/core/AGENTS.md` → Cross-Module Coupling's
  per-module local `tryResolve` helper, precedent
  `inbox_ops/subscribers/extractionWorker.ts`) instead of a
  non-existent `ctx.container.tryResolve(...)` call.
- **n4 — fixed.** Removed both dangling `(`docs/fixed-assets`)`
  pseudo-paths (Final Compliance Report intro, Changelog) — the
  branch is real but isn't a resolvable path in this document's own
  tree, and the sentence needs no path to make its point.

Not yet re-reviewed by `om-auto-review-pr`.

### 2026-09-14 (cont.) — M1 resolved: literature-grounded
line-kind scope

Revisited M1 the same day after checking it against real literature
instead of leaving it as an open architecture question. Kieso's
*Intermediate Accounting* (Ch.7, "Cash and Receivables,"
pp.7-9–7-11, verified directly against the PDF) distinguishes three
genuinely different things a `discount` line could mean — a trade
discount (never a separate line at all), a settlement discount
(booked only at payment, not at invoice posting), or an invoice-time
allowance (the one case Kieso explicitly calls a contra revenue
account) — and `sales`'s own `SalesLineKind` doesn't distinguish
which. Fowler's *Analysis Patterns* (§6.4, "Memo Account," p.104)
confirmed the contra-account pattern itself is legitimate but
doesn't resolve which of the three applies here. Hay's *Data Model
Patterns* has nothing on this in the pages available (our copy is
partial). Since two of the three meanings would be
wrong to post in this module at all, **M1 (major) — fixed**:
`postSalesInvoiceToLedger` now rejects any invoice containing a
`discount` or `adjustment` line (same undefined-semantics problem)
rather than guessing, matching this document's existing "rejects
rather than guesses" stance from B1. `shipping` is unaffected —
unambiguous revenue, posted as before. Updated: Design decisions
(new "Line-kind scope" decision), Commands, API Contracts (new 422
cause), Testing Strategy, Out of Scope.

### 2026-09-25 — M2 resolved: unmerged dependencies linked by PR, not left as dead filenames

Revisited M2 ("separately tracked" since 2026-09-14) with the
maintainer. Confirmed with Mikołaj this document should not wait on
#5663/#5962/#5955 to merge first — matching how the rest of this
spec family cross-references its own still-open siblings. Fix: the
header's **Related:** links now point at each sibling's PR
(`https://github.com/open-mercato/open-mercato/pull/<n>`) instead of
a same-repo relative filename that doesn't exist on `develop` yet,
plus a new explicit "Depends on unmerged PRs" paragraph naming the
real constraint (`ledger`/#5663 is a hard dependency; #5955/#5962 are
needed for the `contractors` peer and the posting-mechanics
precedent to hold as designed). Added a matching Risks & Impact
Review entry so the header's own forward-reference resolves to real
content, not another dangling pointer. Once #5663/#5962/#5955 land on
`develop`, these three links should be swapped back to relative
filenames — noted here for whoever does that pass, not fixed
preemptively since the files don't exist yet to link to.

### 2026-10-09 — second-round review (@adeptofvoltron, PR #6046, head `40badbe9`)

One blocker, one major, two minors, four nits; every finding from the
first round was confirmed fixed.

- **B1 (blocker) — fixed.** Verified against the code on `develop`:
  `sales/commands/payments.ts` recalculates *order* totals only, and
  `sales.invoices.create`/`update` take `outstandingAmount` from caller
  input (default `0`). So `Σ outstandingAmount` could not reconcile with
  the receivable, and nothing ever credits it. Invariant 2 is restated as
  `Σ grandTotalGrossAmount` of posted invoices (less receipts, once a
  receipt-posting path exists); the "`SalesInvoice` already is the
  subsidiary ledger" decision is withdrawn and the Kieso/UoR citations
  now ground the prerequisite instead of claiming satisfaction. The
  reconciliation test is rewritten. Receipt posting and invoice-balance
  maintenance are named prerequisites (Out of scope, Risks). Option 1 of
  the review's two was chosen because it describes what the code does
  today without making this PR depend on a `sales` change.
- **M1 (major) — fixed.** `sales` has no invoice detail page; Phase 1 is
  API-only and the widget is Phase 2, blocked on an invoice surface in
  `sales` (Backend Pages, Implementation Plan step 6, Compliance rows).
  Decided: API-only Phase 1 (Backend Pages).
- **m1 — fixed.** Routes live under the module id: files are
  `api/postings/[salesInvoiceId]/route.ts` and `…/post/route.ts`, served at
  `/api/sales_invoices_gl_posting/postings/:salesInvoiceId[/post]`; every
  URL in the document was updated.
- **m2 — fixed.** The command runs in `em.transactional`, passes
  `ctx.transactionalEm` to `ledger.postJournalEntry`, emits the posted event
  after commit, and maps a unique-index violation from a concurrent
  duplicate to `409 ALREADY_POSTED`. Atomicity and concurrency tests added.
- **n1** dangling references now link PRs (#6193, #6190, #6016).
  **n2** table names are plural (`sales_invoice_gl_postings`,
  `sales_invoice_line_revenue_accounts`). **n3** Invariant 3 no longer
  claims no own check, the `GET` description no longer promises a
  `sequenceNumber`, the cache row carries `tenant_id`. **n4** `sales` line
  citations replaced with function/schema names.
- **Follow-up, same day — receipt posting and the payment subscriber.** The
  M1/B1 edits above said no sibling spec covers receipt posting; that was
  wrong: #6055 specifies it. Corrected throughout (Overview, Design
  decisions, Invariant 2, Risks, Out of scope). Added "Contract with Cash &
  Bank Management": #6055 owns the ledger receipt posting and the
  `statement_line.matched` event; this module owns the Phase 2 `sales`
  payment bridge (the only financial module allowed to depend on `sales`);
  `sales` owns invoice-balance maintenance. #6055 expects this module to
  carry the subscriber, which this document had not said; its text still
  needs aligning. Both the ownership split and API-only Phase 1 are decided
  by the author as the final design.
  #6055 was also corrected on its side: it no longer reads
  `SalesInvoice.outstandingAmount`, requires the invoice to be posted by this
  module, and takes `settledAmount` as an explicit input.

### 2026-10-12 — UoR citations checked against the consolidated text

The per-counterparty subsidiary-ledger basis is art. 17 ust. 1 pkt 2 (and pkt 4
for sales operations), not art. 13 ust. 1 pkt 3 and art. 16 alone: art. 13 only
lists księgi pomocnicze and art. 16 ust. 1 says they detail and are reconciled
with the general ledger. Citations updated; design unchanged. Also noted: the
`documentType` enum this spec relies on lacks the "rozliczeniowe" category of art.
20 ust. 3 pkt 4, which is a gap in #5663, not in this spec. Not yet reviewed by
a maintainer.

### 2026-10-15 (Multi-Currency alignment)

Revised the "Update (2026-09-17)" note in Design Decisions (currency
resolution): it now lists what the Multi-Currency spec (#6190, Design
decision 15) asks of `sales` — the owner-side exchange-rate backfill command,
draft re-resolution in `sales.invoices.update`, and the freeze after posting —
and states that this module only consumes the stored `currencyId`. No change
to this module's behaviour. Not yet reviewed by a maintainer.

### 2026-10-19 (precision of the line/header check)

The "Header-level discounts are out of scope" decision said the
`grandTotalGrossAmount` check is compared with "the repo's decimal/`toNumber`
helper". No such shared helper exists: `toNumber` is declared separately in
several `sales` files and returns a JS `number`. The decision and the posting
precondition now say the comparison is exact, in integer minor units (scale 4,
`BigInt`, as `ledger`'s `toMinorUnits`), and name #7324 as a shared decimal
library that is not merged and not depended on. No change to the module's
behaviour. Not yet reviewed by a maintainer.

### 2026-10-23 — Foreign-currency invoice and the line currency in GL

#5663 stores a currency, a rate and an original-currency amount on every
journal entry line. The posting section now says that, for a foreign-currency
invoice, `postSalesInvoiceToLedger` passes the invoice's rate and gives every
line `amountCurrency` next to the base-currency `debit`/`credit`, and that an
invoice with a `null` rate cannot post in a foreign currency until the
backfill has run.

### 2026-10-23 (cont.) — Rounding line, booking-day rate, settlement accounts

Decided by the team: the rounding remainder is one ordinary base-currency line
on the new module-config account `roundingAccountId` (no wider tolerance, no
exemption); the rate is the booking-day rate (Multi-Currency Design decisions
9f/9g); the VAT rate of art. 31a belongs to `financial_pl`; `receivableAccountId`
carries no `currencyId`. Not yet reviewed by a maintainer.

### 2026-11-19 — Maintainer re-review (@pkarw, PR #6046): settings route, organization-scoped config, one FX scope

One blocker and two majors, all fixed in the specification (no
implementation is added by this document):

- **Blocker — the settings page depended on an HTTP endpoint that does not
  exist.** `ModuleConfigService` is a server-side DI service; `configs/api/`
  exposes no arbitrary module-config route. Added a module-owned
  `GET`/`PUT /api/sales_invoices_gl_posting/settings` route (the
  `catalog/api/settings/route.ts` precedent) with per-method
  `metadata`/features, a zod body, `LedgerAccount` scope validation, the
  mutation guard, `ModuleConfig.updatedAt` optimistic locking, `openApi`, File
  Manifest/Implementation Plan entries, a new
  `sales_invoices_gl_posting.settings.manage` feature granted to `admin`, and
  route/integration coverage. The page now loads `initialValues` (including
  `updatedAt`) and saves through that route.
- **Major — one tenant-wide account set could not configure two organization
  charts.** The shared service keys a row by `(moduleId, name, tenantId)`;
  `organizationId` is metadata only. Configuration now uses
  organization-qualified names through `lib/moduleConfig.ts` (the shared
  service's contract is unchanged), an unresolved organization is rejected
  (422 `ORGANIZATION_REQUIRED`), and an account from another organization is
  rejected (422 `ACCOUNT_OUT_OF_SCOPE`). A two-organization post/save
  regression is in Testing Strategy.
- **Major — the foreign-currency addition contradicted Commands, Invariant 2
  and Out of scope.** Chose to keep FX in Phase 1 (preserving the team's
  2026-10-23 rounding decision) and propagate it consistently instead of
  deleting it: Design decisions now holds one authoritative algorithm
  (base-currency resolution, rate source, per-line conversion with
  `amountCurrency`, rounding line and tolerance); Commands implements it and
  validates every account's scope; Invariant 2 is restated on booked
  base-currency receivable debits and Invariant 3 includes the signed
  rounding line; the 422 contract names `BASE_CURRENCY_UNRESOLVED`,
  `EXCHANGE_RATE_MISSING`, `ROUNDING_ACCOUNT_UNSET` and
  `ROUNDING_DIFFERENCE_TOO_LARGE`; Out of scope now lists FX gain/loss,
  revaluation and rate sourcing instead of claiming base-currency-only; and
  Testing Strategy covers the base-currency no-op, a foreign-currency
  posting, the rounding line and every rejection.

Not yet re-reviewed after these edits.


### 2026-11-23 — Ledger-owner review of #9903

- Distinguished the module's amount-free tables and HTTP responses from
  ledger's decimal-string command and event contracts, and adopted the
  merged shared decimal toolkit (#7324).
- Kept manual contractor attribution optional, with a scoped live lookup
  and uniform rejection of unverified IDs. Corrected the status of #5955.
- Specified a transaction and organization-scoped lock for the settings
  version check and three writes, including concurrent first saves.
- Documented base-currency initial delivery and activation of the planned FX
  path only after Sales ships its invoice-rate column.
- Matched the existing persistent post-commit ledger event to #9860's
  public command result and covered rollback, duplicates and enqueue errors.

### 2026-11-23 — Follow-up review of #9903

- Defined one revenue account assignment per invoice line and a typed error
  for invalid assignments.
- Aligned journal line construction with ledger's positive-side rule and added
  coverage for VAT-exempt, free-line and all-zero invoices.

### 2026-11-24 — Invoices imported from an external ledger (PR 9641)

- Added Edge Cases & Failure Scenarios for invoices stored through the import
  write path of PR 9641: double posting, negative lines, header totals that
  differ from the lines, and line replacement or create undo after posting.
  States that a negative line total counts as negative revenue.
- Added the Phase 1 rule that invoices mirroring an external ledger are not
  posted, enforced by a new organization setting `postingEnabled` (default
  `false`; 422 `POSTING_DISABLED`), and after `sales` records provenance also
  by a 422 for an imported invoice. The open question for OM Core carries a
  working decision.
- Module Config, the settings `GET`/`PUT`, the settings page, Migration &
  Deployment, Implementation Plan step 3 and Testing Strategy carry the new
  setting.
- Alternatives Considered: any later automatic trigger on `sales.invoice.*`
  must skip invoices that mirror an external ledger.
- Added a Risks entry. No change to the data model; the command and the
  settings API gain the `postingEnabled` check and field.

### 2026-11-28 — Settings implemented (AR-2); ledger status aligned

- Module Config: the key builder is `organizationConfigKey(name, organizationId)`, because it also covers the non-account key `postingEnabled`. The stored key format `"<name>:<organizationId>"` is unchanged.
- Settings API: `PUT` runs the route mutation guards (`runRouteMutationGuards`) instead of the deprecated `validateCrudMutationGuard`/`runCrudMutationGuardAfterSuccess`.
- File Manifest: the settings page lives at `backend/sales_invoices_gl_posting/settings/page.tsx` (served at `/backend/sales_invoices_gl_posting/settings`; `backend/settings/page.tsx` would map to the shared `/backend/settings` route), `lib/moduleConfig.ts` saves four values, and the module gains `i18n/`.
- Ledger alignment: the ledger implementation (#9860) merged on 2026-11-27 and the ledger spec (#5663) merged on 2026-12-01; Multi-Currency (#6190) merged on 2026-11-27. The merged ledger stores `documentType` as free text of at most 100 characters, so `external_own` is a convention this module must send, not an enum the ledger validates. A posting into a locked fiscal period answers 422 without an error code, so the command cannot rely on a ledger code for that case.

### 2026-11-30 — Sales maintainers' answer on imported and posted invoices (PR 9641)

- Source: [PR 9641, comment 7273347693](https://github.com/open-mercato/open-mercato/pull/9641#issuecomment-7273347693) (2026-11-30), answering [7139757213](https://github.com/open-mercato/open-mercato/pull/9641#issuecomment-7139757213).
- Edge Cases: the OM Core question on invoices that mirror an external ledger is resolved and its ⚠ NEEDS HUMAN CONFIRMATION marker removed. One system of record per instance; several systems in one instance are out of scope; the organization setting `postingEnabled` enforces it. An `amounts_mode` column on `SalesInvoice` (the `SalesAmountsMode` pattern of orders) is an optional `sales` follow-up, not a condition.
- Edge Cases: new subsection "Changes to a posted invoice". This module refuses changes to a posted invoice through a command interceptor on `sales.invoices.*`; a correction is a separate credit memo. The 409 for line replacement on invoices with payment allocations stays in `sales` until #7202. With posting disabled (Xero) the ledger blocks nothing. The set of refused writes and the status code are an open question with a working decision.
- Design decisions: precision rule. The command reads the exact decimal strings (`<field>Exact` in the `sales` API, the entity's `numeric` values), never the double copies; `Money` (#9978) is not required.
- Implementation Plan and File Manifest gain `commands/interceptors.ts`. Risks and Out of scope (credit memos) updated to match.

### 2026-11-30 — Posting command and posted-invoice guard implemented (AR-3)

- Commands: the command is registered as `sales_invoices_gl_posting.postSalesInvoiceToLedger` and is not undoable. It runs under a per-invoice advisory lock (503 when unavailable) next to the unique index. Invoice lines have no `deleted_at` column, so only the invoice is filtered on `deletedAt`. The ledger input now names `documentNumber` (invoice number), `documentDate` (issue date) and the required `description` ("Sales invoice {number}"). Amounts beyond four decimal places answer 422 `UNPOSTABLE_INVOICE_AMOUNTS` instead of being rounded. A ledger rejection is passed through unchanged. An explicit `contractorId` answers 422 `CONTRACTOR_OUT_OF_SCOPE` until a contractor registry exists; posting without one works.
- API Contracts: error codes `ACCOUNTS_NOT_CONFIGURED`, `ISSUE_DATE_MISSING`, `INVOICE_TOTALS_MISMATCH`, `UNSUPPORTED_LINE_KIND`, `CURRENCY_UNRESOLVED`, 404 `INVOICE_NOT_FOUND`, 503, and `POSTING_NOT_FOUND` on the read route.
- Edge Cases ("Changes to a posted invoice"): the interceptor refuses real changes checked against `sales` on main (line replacement always; number, currency, issue date, order and posting amounts when they differ; delete; undo of create and of updates restoring other values) and lets settlement amounts, due date, status, metadata and custom fields through. The field list stays ⚠ NEEDS HUMAN CONFIRMATION for the domain expert.
- Risks: the interceptor/posting race, accepted for the first implementation and marked ⚠ NEEDS HUMAN CONFIRMATION for architecture.
- File Manifest: `lib/accounts.ts`, `lib/routeContext.ts`, `lib/postingAmounts.ts` and the two integration tests.
- Risks: the operation date is the UTC day of the issue instant (found on a real database); time-zone handling marked ⚠ NEEDS HUMAN CONFIRMATION.

### 2026-11-30 — Explicit operation date for ambiguous issue dates (AR-3)

- Commands and API Contracts: the posting input and body take an optional `operationDate` (`YYYY-MM-DD`, a real calendar day, else 400). It becomes both the operation date and the document date of the entry. Without it, an issue date that is exactly midnight UTC posts on that day and any other issue moment answers 422 `OPERATION_DATE_REQUIRED` before any write. The command, the route response and `ledger.journal_entry.posted` carry the posting day.
- Edge Cases: new subsection "Operation date of an issue date with a time of day" with the sales, ledger and time-zone facts and the rule; the art. 20 UoR question (issue date or date of sale, one day for both dates) is ⚠ NEEDS HUMAN CONFIRMATION for the domain expert.
- Risks: the UTC-day risk is replaced by the explicit-day mitigation; whether an organization time zone should replace it later stays ⚠ NEEDS HUMAN CONFIRMATION for architecture.
- File Manifest: `lib/postingDates.ts`.

### 2026-12-01 — PR 11389 review fixes (settings)

- Settings pickers: a new route `GET /api/sales_invoices_gl_posting/settings/accounts` (feature `sales_invoices_gl_posting.settings.manage`) lists only the active accounts of the selected organization. The pickers no longer use `GET /api/ledger/accounts`, which searches every organization in the caller's scope and requires `ledger.accounts.view`. The route context and error mapping come from `lib/routeContext.ts`.
- Settings `PUT`: a body that is not JSON answers a translated 400 `INVALID_JSON` (`errors.invalidJson`) before the schema runs.
- Settings routes: an unexpected failure is reported to telemetry with the stable code `sales_invoices_gl_posting.settings_route_failed` before the translated 500.
- Module Config: the four settings rows are written by one `insert … on conflict` statement through the lock transaction, on the partial unique index `module_configs_scoped_unique`; the version check, the common version and the error codes are unchanged.

### 2026-12-01 — PR 11389 review fixes carried into the posting routes (AR-3)

- The settings routes and the account options route share `lib/routeContext.ts` (`resolveScopedRouteContext`, `routeErrorResponse`) with the posting routes; the AR-2 `lib/settingsContext.ts` is removed.
- `routeErrorResponse` takes a stable `failureCode` and reports an unexpected failure to telemetry before the translated 500: `sales_invoices_gl_posting.settings_route_failed` for the settings and account options routes, `sales_invoices_gl_posting.posting_route_failed` for the posting routes.
- `POST /api/sales_invoices_gl_posting/postings/:salesInvoiceId/post` reads its body with `readJsonBody`: a body that is not JSON answers a translated 400 `INVALID_JSON` before the schema and the mutation guards run.

### 2026-12-08 — `configs` declared as a hard dependency (PR 11389)

- Module Dependency: `requires` gains `configs`. `lib/moduleConfig.ts` reads and writes the settings through the `configs` entity `ModuleConfig`, which `check:module-coupling` reported as `R1:sales_invoices_gl_posting:configs`. The dependency is hard: without the settings rows the module cannot post. Cross-module integration lists `configs`.

### 2026-12-10 — `configs` is an optional dependency (PR 11389)

- Module Dependency: `configs` moves from `requires` to `optionalRequires`. A hard `requires: ['configs']` fails `yarn generate` with the `configs` module omitted ("Module dependency check failed"), which the CI step "Verify Entities settings with Configs omitted" exercises. `assertConfigsEnabled` guards the settings `GET`/`PUT`, which answer a translated 503 `SETTINGS_STORAGE_UNAVAILABLE` when `configs` is disabled; the guard satisfies `check:module-coupling` rule R2. Cross-module integration lists `configs` as an optional peer.

### 2026-12-12 — Read path, lock key, composed calls

- Commands: the invoice and its lines are read through the query engine by entity id while the per-invoice lock is held, without a row lock; the lock key is `sales_invoices_gl_posting:invoice:<salesInvoiceId>`, shared with the posted-invoice guard.
- Risks: the interceptor/posting race now names the remaining check-before, write-after window as the accepted first-implementation risk (TC-SIGP-006 third case, `test.fail`), with an extension point in `sales` as the target.
- Risks: new entry, a composed posting call (`ctx.transactionalEm`) is refused before any read or write.
- Confirmation flags name the area (domain, architecture) only.

### 2026-12-16 — Module id renamed to `ledger_invoices`

- Module id `sales_invoices_gl_posting` → `ledger_invoices`: folder, `metadata.name`, ACL features (`ledger_invoices.invoices.post`, `ledger_invoices.settings.manage`), API routes `/api/ledger_invoices/settings` and `/settings/accounts`, backend page `/backend/ledger_invoices/settings`, `module_configs` module id. Bridges until 0.13.0: legacy API paths answer with `Deprecation` and `Link: rel="successor-version"` headers, the legacy backend page redirects, legacy feature ids map to the new ones in RBAC, the legacy activation entry is redirected with a warning, and `db migrate` moves the migration table, `module_configs` rows and stored grants. Migration files, migration class names and data tables are unchanged. See `.ai/specs/2026-12-16-module-id-rename.md`.

### 2026-12-22 — Posting moved onto `@open-mercato/ledger`

- The posting slice (command, interceptor, posting routes, read model, TC-SIGP-004..008) is ported from the closed draft onto `packages/ledger/src/modules/ledger_invoices`: module id, ACL feature, i18n keys, API paths and the advisory lock key use `ledger_invoices`.
- `lib/routeContext.ts` replaces `lib/settingsContext.ts` for every route; `lib/settingsContext.ts` stays as a deprecated alias for the core compatibility shim. The route context keeps the upstream tenant switch (`organizationScope.tenantId`) and `selectionRejected` handling.
- The posting and posted-invoice guard integration tests are renumbered TC-SIGP-004 and TC-SIGP-005 (TC-SIGP-003 is the settings UI test); TC-SIGP-006..008 keep their numbers.
- New section Migration & Backward Compatibility.
