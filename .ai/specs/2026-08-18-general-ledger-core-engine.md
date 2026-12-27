# General Ledger core engine — Chart of Accounts, double-entry posting, fiscal periods

## TLDR

Adds the missing accounting foundation for Open Mercato: a double-entry
General Ledger (Chart of Accounts + Journal Entries) with fiscal-period
locking. No module in core or in any published
official module currently books financial transactions — `sales`
tracks invoices as documents, `financial-pl` adds Polish VAT/KSeF
compliance on top of those documents, but neither maintains a ledger
of accounts and balanced debit/credit entries. This spec covers that
gap in isolation: a standalone posting engine with no dependency on
`sales`, invoicing, or country-specific tax logic. The first concrete
consumer of the engine — posting Accounts Receivable entries from
`sales` invoices — ships as its own dependent spec (not yet drafted;
planned path `.ai/specs/2026-08-18-sales-invoice-gl-posting.md`), once
this one is implemented; see Out of scope.

## Overview

Module id: `ledger`.

A General Ledger is the record every other financial capability writes
to. Accounts Payable, Accounts Receivable, and Cash Management don't
exist without somewhere to post their entries; a country tax plugin
can't report VAT without ledger data to report on. This spec builds
that write target first, deliberately narrow: accounts, journal
entries, and fiscal periods — nothing that depends on a document type
from another module.

The engine follows standard double-entry bookkeeping: every posted
transaction is a set of debit and credit lines that must sum to zero
on the base currency. Accounts are typed (Asset, Liability, Equity,
Revenue, Expense) and each type carries a normal balance side, which
is what the accounting equation is built on — this isn't a design
choice, it's how double-entry accounting works.

**Not yet "księgi rachunkowe" in the art. 13 ust. 1 sense.** This spec
covers the dziennik, konta księgi głównej, and konta ksiąg pomocniczych
mechanics, but not `zestawienie obrotów i sald` (art. 18 UoR) — that
read-model is `2026-09-09-general-ledger-account-balances.md` (#6013),
sequenced as this engine's own Phase 2. Until #6013 ships, this module
alone does not constitute a complete set of statutory books; it is the
write-side foundation they're built on.

**Relationship to the July 2026 scoping decision (#2585).** #2585
closed with two decisions: build the financial module in core, and keep
KSeF integration as a separate official module, delivered in phases.
This spec and its seven siblings (#5955, #5962, #5972, #6013, #6014,
#6015, #6016 — see `2026-09-08-financial-module-knowledge-base.md`,
§1, for the current module map against SPEC-024) are the execution of
the first half: a family of core modules, not one monolith, each
independently reviewable. The second half is honored the same way —
see Out of scope, "Country-specific tax/compliance plugins" (the
generic exclusion this module already carries, which KSeF falls under
as one such plugin, even though the bullet doesn't spell out "KSeF" by
name). Recorded here explicitly so a reader doesn't have to infer
whether #2585 was superseded or overlooked: it wasn't either — this is
what it asked for, just never cross-referenced until now.

## Problem Statement

- No entity, table, or command anywhere in `packages/core` represents
  a ledger account, a chart of accounts, or a journal entry.
  **Corrected 2026-09-18** (an independent review found this overstated):
  searching `packages/core/src` for `ledger`, `journal`, and
  `accounting` is not literally zero matches — `sales` has
  `ORDER_PAYMENT_LEDGER_FIELDS` (a payment-ledger deprecation shim) and
  `query_index` has `batch-write-accounting.test.ts` (an unrelated
  write-accounting/bookkeeping metaphor for index writes) — but neither
  is a chart of accounts, a journal entry, or double-entry bookkeeping;
  the substantive point (no accounting ledger exists) still holds.
- `sales` invoices are documents with amounts and statuses; they are
  not accounting entries and don't touch any notion of a chart of
  accounts.
- Without a ledger, no downstream capability (AP, AR, Cash Management,
  country tax plugins) has anywhere to post to, and no financial
  report (trial balance, balance sheet, P&L) can be produced.

## Proposed Solution

A new module (`ledger`) providing:

1. A **Chart of Accounts**: account groups, account types with a normal
   balance side, and concrete accounts scoped to tenant/organization, as a
   flat list (no parent type or parent account in this phase; see Design
   decisions).
2. A **posting engine**: `JournalEntry` (header) +
   `JournalEntryLine[]` (debit/credit lines), enforced balanced both
   in application code and at the database level.
3. **Fiscal periods** with a lock flag, checked before any posting.
   Closing a year is represented as an ordinary `JournalEntry` with
   `type: 'CLOSING'`, posted by a script or an integration through `postJournalEntry` (Phase 1 has no entry-creation UI) — there is no
   automated closing-entry generator (that stays in Out of scope).
   Opening a year's balances is the same mechanism run in reverse,
   `type: 'OPENING'` — see Design decisions.
4. **Reversal**, not undo — correcting a posted entry means posting a
   new, opposite entry that references the original. The original is
   never mutated or deleted.

### Design decisions

**Normal balance lives on the account type, not the account.**
Whether an account's balance normally increases on the debit or credit
side is a property of its category (Asset/Expense: debit; Liability/
Equity/Revenue: credit), not of the individual account. Storing it on
the type avoids every account needing to independently get this right,
and makes the accounting equation enforceable in one place.

**Account types are flat (revised 2026-10-12, PR #5663/#6340 review).**
An earlier draft added a self-referencing `parentAccountTypeId` on the
grounds that retrofitting a hierarchy is harder than shipping it. The
review pointed out that nothing reads it in this spec, so the column
was dropped. Grouped reporting is carried by `LedgerAccountGroup` (the
zespół) and by the number prefix described below; a real type
hierarchy returns together with the first report that needs it.

**`LedgerAccountType` classifies additionally through a new reference
entity, `LedgerAccountGroup`, seeded per tenant/organization — not a
global table, not a hardcoded enum.** Driven by the platform brief:
Phase 1 targets Poland, USA later, further markets as plugins.
Poland's own "zespół" numbering (0–8) doesn't generalize — German
SKR03/SKR04, French PCG, and US GAAP each use different classification
schemes — so the mechanism needs to be identical everywhere while the
dictionary of values varies per country. `LedgerAccountGroup`
(`jurisdiction`, `code`, `name`) is tenant/org scoped like every other
entity in this module: core `AGENTS.md` § Never states "Never expose
cross-tenant data or omit tenant/organization scoping" — no entity may
be a single table shared across tenants, reference data included.
Seeded through `setup.ts`'s `seedDefaults` hook, the same mechanism
`currencies` already uses for its own reference data
(`currencies/setup.ts` → `seedDefaults` → `seedExampleCurrencies(ctx.em,
{ tenantId, organizationId })`; `Currency` itself is tenant/org scoped,
not global — corrects an earlier draft of this decision that
mischaracterized it as unscoped). `LedgerAccountType` gets a nullable
`accountGroupId` FK to it.

**Phase 1 hardcodes `jurisdiction: 'PL'` — choosing a jurisdiction per
tenant/organization is explicitly out of scope, deferred.**
`seedDefaults` always seeds the Polish dictionary (zespoły 0–8) for
every organization, with no selection logic. Picking the right
jurisdiction per organization (not per tenant — `directory.Organization`
already models a tree, so a single tenant's organizations could in
principle span countries) has no existing mechanism anywhere in the
system: `directory.Tenant`/`Organization` carry no country/locale
field today, and the `country`/`countryCode` fields found elsewhere
(`customers`, `sales`, `staff`, `wms`) describe addresses of
counterparties, warehouses, and tax rates — not the accounting
jurisdiction of the organization itself. Solving this would mean
adding a field (e.g. `accountingJurisdiction`) to `directory.
Organization`, a shared core entity `ledger` doesn't own — genuinely
out of scope for Phase 1 (Poland-only), to be designed when USA/other-
jurisdiction support is actually built. See Module Setup below for the
resulting `seedDefaults` hook.

**Checked the module's fiscal-year and chart-of-accounts shape against
a real "polityka rachunkowości" (accounting policy) template, per
@lchrusciel's second review link (PR #5663, 2026-09-01) — flagged as
unaddressed by an independent review on 2026-09-17, resolved
2026-09-23.** The specific gofin.pl document linked in review wasn't
reachable programmatically (blocked); checked instead against an
equivalent, current example covering the same statutory provisions a
Polish company's accounting-policy resolution must state
("Przykładowe zapisy w polityce rachunkowości", pit.pl). Two points
check out: (1) *rok obrotowy* (fiscal year) is defined there as either
the calendar year or any 12 consecutive full calendar months, with
shorter *okresy sprawozdawcze* (reporting periods) nested inside it —
`FiscalPeriod.startDate`/`endDate` are plain, tenant-defined dates with
no calendar-year or calendar-month assumption baked in, so both an
arbitrary fiscal year and sub-year reporting periods are already
representable with no schema change. (2) the *zakładowy plan kont*
(company chart of accounts) it describes uses three-digit synthetic
account numbers organized by *zespoły* (account groups) — e.g. zespół
4 for costs by type, zespół 5 for costs by function — which is exactly
`LedgerAccountGroup`'s own PL seed data (zespoły 0–8, see above) and
the zespół 4/5 distinction this document already relies on elsewhere
(see Posting Rules Engine's reclassification need, Out of scope). The
source doesn't cover journal-entry recording or period-closing
mechanics at all, so there was nothing further to check there.

**`accountGroupId` is immutable once any account of that type has
posted entries — same guard as `normalBalance`.** Enforced by
`updateLedgerAccountType`, same check as the `normalBalance` guard
above. Changing a type's statutory group mid-year would break the
consistency of historical ZSiO/balance-sheet reports.

**`LedgerAccount` has no parent column (revised 2026-10-12).** The
earlier `parentAccountId` was structural only: nothing read it. It was
removed from this spec and from the implementation (PR #6340 review);
the synthetic → analytic tree (`130` → `130-1`) is expressed by the
number convention below, and the explicit parent column returns with
the account-balances rollup (#6013), the first consumer that aggregates
over it. Multi-dimensional analytics (kontrahent, MPK, rachunek
bankowy, środek trwały, waluta) are a separate mechanism
(`journal_entry_line_dimensions`, see Out of scope) and were never
meant to be modelled by a parent column.

**Account numbers follow the Polish chart (revised 2026-10-12).** The
business key of `LedgerAccountType` and `LedgerAccount` is `number`
(formerly `slug`; the display name of an account is its
`description`). Where the type's group has `jurisdiction: 'PL'`, the
rule is enforced in the commands, so every client gets the same answer
and the forms only make it convenient:

- a type number is exactly three digits and its first digit is the
  group's code (type `402` in group `4`); anything else is rejected
  with 400;
- an account number starts with its type's number (`402-01` under
  `402`; the bare type number is allowed too); anything else is
  rejected with 400;
- types without a group, or in a non-PL group, are not constrained
  beyond uniqueness (Phase 1 seeds PL only).

**Numbers are frozen once there are postings (revised 2026-10-12).** An
account's `number` cannot change once the account has posted lines, and
a type's `number` cannot change once any account of that type has
posted lines (409 in both cases), for the same reason as `normalBalance`
and `accountGroupId`: historical entries and the JPK_KR_PD output must
not be silently reinterpreted. Names (`description`, type `name`) stay
editable. Renumbering a type that has no postings carries its accounts
along in the same write (`402-01` → `412-01` when type `402` becomes
`412`), so the type and its accounts never disagree; an account that
starts with neither number, or a clash with an existing account number,
answers 409.

**`LedgerAccount.accountTypeId` is immutable once the account has
posted entries — same class of guard as `normalBalance`/
`accountGroupId` on `LedgerAccountType`.** `normalBalance` and
`accountGroupId` live on the type, not on the account or on
`JournalEntryLine`, so reassigning an account to a different type
after it has posted history would silently reinterpret every one of
its past entries (e.g. a DEBIT-normal account retroactively becoming
CREDIT-normal). `updateLedgerAccount` rejects an `accountTypeId`
change once the account has any posted `JournalEntryLine`, mirroring
the existing `updateLedgerAccountType` guard one level up.

**`JournalEntryLine` gets a nullable `contractorSnapshot` (`json`)
column.** Resolved while designing `.ai/specs/2026-09-06-contractor-
registry.md`: Accounts Payable needs a point-in-time copy of the
counterparty's name, NIP, bank account and Biała Lista verification
status at posting time, so a later correction to the contractor's
current data never silently rewrites what a historical journal entry
was posted against. This is a different mechanism from the future
`journal_entry_line_dimensions` table (see Out of scope) — a denormalized
audit snapshot, not a queryable reporting dimension — and exists to
avoid an audit gap between Accounts Payable shipping and the
posting-rules/dimension engine being built later. Precedent for the
column shape: `messages.MessageObject.entity_snapshot` (`json`, nullable)
already does the same point-in-time-copy job elsewhere in the
codebase. Added now on the same empty-table logic as the two decisions
above; nothing in this phase populates or reads it.

**`contractorSnapshot` keys are defined here, explicitly (2026-10-20).**
Until now the snapshot was described only in prose ("name, NIP, bank
account and Biała Lista verification status"), which left open which
account and which status, and its writers in Accounts Payable did not
list it. `ledger` stores the value as given and never interprets it;
the shape below is the contract its writers follow:

```ts
type ContractorSnapshot =
  | {
      source: 'vendor_invoice'
      contractorId: string | null
      name: string | null
      taxId: string | null
    }
  | {
      source: 'payment'
      contractorId: string | null
      name: string | null
      taxId: string | null
      bankAccountMasked: string
      whitelistCheck: {
        status: 'WHITELISTED' | 'NOT_APPLICABLE'
        checkedAt: string | null
        requestId: string | null
      }
    }
```

- **`source: 'vendor_invoice'`** — written by `accounts_payable`'s
  `postVendorInvoice` on the liability (CR) line: the vendor's name and
  tax id as on the invoice, no bank account (nothing is paid yet).
- **`source: 'payment'`** — written by `accounts_payable_payments`'
  `markPaymentBatchSent` on each liability (DR) line.
  - **The bank account is the one paid to**: the batch line's
    `contractorBankAccountId`, stored masked as `bankAccountMasked`
    (`'****'` + its last four digits), never the full number.
  - **`whitelistCheck` is the check result as of posting**: the live
    Biała Lista check the payment module holds when it posts (taken at
    `confirmPaymentBatch`, or at `markPaymentBatchSent` when it repeats
    the check because the stored one is from an earlier day, and stored
    on the batch line), with the
    Ministry's `requestId` and `requestDateTime` as `checkedAt`. It is
    not the contractor's GUS/VIES `verificationStatus`, and not the
    registry's UX cache (`lastVerificationStatus`). `NOT_APPLICABLE`
    marks a vendor without a Polish NIP, which the Ministry's list
    cannot contain.
- **`taxId`, not `nip`**, in both variants: the value is the tax id
  from the invoice, which for a Polish vendor is its NIP and for a
  foreign one is the printed VAT-UE or local id. One key avoids two
  fields of which one is always empty.
- **`contractorId`** is the registry's id (`VendorInvoice.vendorId`),
  so an auditor can find today's record, while the rest stays as it was.
- Lines that do not concern a counterparty carry `null`.

**`JournalEntryLine` gets its own `organizationId`/`tenantId` columns,
not just inherited scope through `journalEntryId`.** An earlier draft
of this spec left `JournalEntryLine` without its own tenant/org
columns, relying on a join through `journalEntryId` to `JournalEntry`
for scoping. Checked against precedent: `sales.SalesInvoiceLine` — the
same shape, a line under a parent document — carries its own
`organization_id`/`tenant_id` despite also having a parent FK
(`invoice_id`). The established convention in this codebase is that
line/detail tables get their own scope columns, not just a derivable
one through the parent; `JournalEntryLine` now matches it.

**`contractorSnapshot` carries PII and MUST be declared in `ledger`'s
own `encryption.ts`.** It duplicates the same tax id/name/bank-account
data that `.ai/specs/2026-09-06-contractor-registry.md` already
requires encrypting in that module — the name and NIP on `Contractor`,
the account number on `ContractorBankAccount` (corrected 2026-10-20: an
earlier wording put all of it on `Contractor`; the snapshot itself holds
only the masked account) — denormalizing it onto
`JournalEntryLine` doesn't reduce the sensitivity, so it needs its own
`defaultEncryptionMaps` entry: `{ entityId: 'ledger:journal_entry_line',
fields: [{ field: 'contractor_snapshot' }] }` (the `ModuleEncryptionMap` shape #6340 uses). How this column meets the append-only trigger is decided in OQ-1 (Decisions on the review of 2026-10-26). Whole-`json`-column encryption is
already a precedented pattern in this codebase, not something new
being invented here — `messages:message.action_data`/`action_result`
(also `type: 'json'` columns) are declared exactly this way in
`messages/encryption.ts`. Reads go through `findWithDecryption` /
`findOneWithDecryption` like any other encrypted field.

**`debit` and `credit` are separate columns on the line, not one
`direction` enum plus an amount.** A single enum+amount column is
marginally simpler to write, but every balance query then needs a
`CASE WHEN direction = 'DEBIT' THEN amount ELSE 0 END` instead of a
plain `SUM(debit)`/`SUM(credit)`. Reporting is the primary consumer of
this data, so the schema optimizes for it. A check constraint
(`(debit = 0 OR credit = 0) AND (debit > 0 OR credit > 0)`) plus an
application-level guard keeps a line from ever having both or neither
side populated.

**Fiscal period closing is a lock flag plus an entry type, not a
separate "closing" subsystem.** `FiscalPeriod.isLocked` is checked in
the `postJournalEntry` command handler before any write and blocks new
postings into a closed period. Actually closing a period (moving
Revenue/Expense balances to Retained Earnings) is represented as a
normal `JournalEntry` with `type: 'CLOSING'` — posted by a script or an integration through `postJournalEntry` — rather than a bespoke voucher-generation subsystem. This
keeps Phase 1 scoped to the posting engine itself; an automated
closing-entry generator is a natural, separate follow-up that this
schema doesn't block (it stays in Out of scope). It also means a
closed period's effects are always visible as ordinary ledger entries,
not a flag with no traceable cause — required for audit, not just
convenient.

**Opening balances are the same mechanism as closing, run in
reverse — an ordinary `JournalEntry` with `type: 'OPENING'`, not a
first-entry special case.** Establishing an account's beginning-of-year
balance (or, for a brand-new ledger, its balance at go-live) is a
normal, balanced journal entry that debits/credits each permanent
(balance-sheet: Asset/Liability/Equity) account for its carried-forward
figure — posted by a script or an integration through `postJournalEntry`, the same posture already
taken for `CLOSING` above, not a bespoke initialization subsystem.
Nominal (Revenue/Expense) accounts are not usually opened this way:
`CLOSING` already zeroes them at the prior year-end (Design decisions
above), so they start the new year at zero by construction, with no
opening entry needed for them. `postJournalEntry` does not special-case
`type: 'OPENING'` at all — it validates and persists it exactly like
any other entry: balanced, subject to the covering `FiscalPeriod`'s
lock check, atomically numbered by the same per-organization
`sequenceNumber` counter. The one operational expectation worth naming
explicitly, so it isn't left to be discovered later: an `OPENING`
entry for fiscal year N+1 must be dated within — and therefore posted
before locking — the first `FiscalPeriod` of year N+1, the same rule
that governs every other entry. An automated opening-balance generator
(deriving each account's carried-forward figures from the prior year's
post-closing trial balance and emitting the entry automatically) is
out of scope here, for the identical reason the equivalent
`CLOSING`-generator is excluded below: computing "the prior year's
closing figures" needs a real balance/trial-balance read side, which
this phase does not build (see Out of scope, Balance calculation) —
`2026-09-09-general-ledger-account-balances.md`'s Phase 2 is what makes
that generator buildable later, not this one.

**`referenceType`/`referenceId` are added now even though no integration populates them in this phase.** With no integration into `sales` or any other document type in scope here, every journal entry in this phase is posted directly, not generated from another module. The one writer is `reverseJournalEntry`, which points a `REVERSAL` at the entry it reverses (`referenceType: 'journal_entry'`, `referenceId: <original id>`). The fields exist for every other consumer anyway: adding a nullable column to an empty table costs
nothing; adding one to a ledger table that already has production rows
is a real migration. The dependent `sales-invoice-gl-posting` spec
(planned, not yet drafted) is the first real consumer, and it needs no
schema change to use them.

**`JournalEntry` gains four statutory entry-content fields, added now
for the identical empty-table reason as `referenceType`/`referenceId`
above — art. 23 ust. 2 Ustawy o rachunkowości.** Read against the
primary text directly (not recalled): a zapis księgowy must carry at
least the date of the business operation; the source document's type
and identifying number, plus its own date when that differs from the
operation date; a comprehensible description; and the amount/date of
the entry itself, and the designation of the accounts concerned — five
elements (pkt 1–5), of which the description (pkt 3), the amount and date of
the entry (pkt 4, `postedAt`) and the accounts (pkt 5, the lines) this entity
already had. Added:
`operationDate` (`date`, not nullable — every entry has a business
operation date) — distinct from `postedAt`, which records when the
entry was recorded, not when the underlying event happened;
`documentType` (`string`, nullable in Phase 1), the dowód category
from art. 20 ust. 2–3 (`external_foreign`/`external_own`/`internal`/
`collective`/`corrective`/`substitute`/`settlement`, the last being the
"rozliczeniowe" of art. 20 ust. 3 pkt 4, entries that restate already booked
entries under new classification criteria, e.g. the Posting Rules Engine's
reclassification entries; the column stays free text, so the list is
documentation, not a database constraint); `documentNumber` (`string`,
nullable in Phase 1), the source document's own identifying number as
an auditor would read it (e.g. `FV/2026/09/00123`) — legible business
data, not a surrogate key; `documentDate` (`date`, nullable), populated
only when it differs from `operationDate`, per the Act's own "jeżeli
różni się ona od daty dokonania operacji" qualifier. `documentType`/
`documentNumber` stay nullable in this phase rather than required,
because this engine's own Phase 1 has no document-producing caller
(see User Stories) — the fields exist so `postJournalEntry`'s first
real callers (Accounts Payable's `postVendorInvoice` — spec'd in PR
#5962, changes requested, not yet merged or running; and the planned
`sales-invoice-gl-posting` spec) populate them from day one instead of
leaving a statutory gap for a downstream module to discover later.
**Added 2026-10-13** (PR #5663 review): the fields become required —
non-optional in `postJournalEntrySchema`, and not nullable in the
entity — when the first document-producing caller lands, because art.
23 ust. 2 requires the document's type and number on every entry, not
only manual ones; nullable is only the state while no caller exists.
**Corrected 2026-09-18**: an earlier draft described #5962 as "already
posting today," describing an unmerged spec as running code. **Not the same field as `referenceType`/`referenceId`
above.** Those answer "which record in this system caused this entry"
(an internal FK, meaningful only inside this database); these answer
"what source document does the Act require this entry to point at" (an
auditor-legible identifier, meaningful outside it). A `VendorInvoice`
posting populates both: `referenceType`/`referenceId` point at the
`VendorInvoice` row, `documentType`/`documentNumber`/`operationDate`
carry the invoice's own type/number/date as a human would read them —
neither substitutes for the other.

**`JournalEntry.postedBy` — the person responsible for the entry (art. 14 ust.
4 Ustawy o rachunkowości, added 2026-10-12).** For books kept by computer the Act
requires an entry to carry an automatically assigned journal position number
(`sequenceNumber`) **and** data that allow the person responsible for the
entry's content to be identified. The command audit log records the acting user
too, but only as a separate record linked by `resourceId`; an entry read on its
own, or exported for an auditor, would not say who is responsible. So the entry
carries it: `postedBy` (`text`, nullable), the authenticated subject
(`auth.sub`) of the session that executed `postJournalEntry` or
`reverseJournalEntry`. It is set by the command from the session and is not part
of the input schema, so a caller cannot supply or forge it. It is null when the
entry was posted without an authenticated caller (a system-posted entry); the
caller's own `referenceType`/`referenceId` still say what caused it. The column
is nullable so the migration is a plain `ADD COLUMN` (the append-only trigger
blocks UPDATE/DELETE, not DDL). Text rather than a uuid because an API key's
subject is not a user id.

**Currency is reused from the existing `currencies` module, not
reinvented.** `packages/core/src/modules/currencies` already owns
tenant/org-scoped `Currency` (code, symbol, decimal precision,
base-currency flag) and `ExchangeRate`. This spec originally proposed
a second `Currency` entity inside the ledger module; that was a
mistake — it would have created two disagreeing sources of truth for
currency master data and silently ignored the currencies module's own
rules (4-decimal precision, date-based rate resolution, realized
gain/loss formula). `JournalEntry.currencyId` is a plain FK-id
(`uuid`, no ORM relation) to `currencies.Currency.id`, fetched
separately when needed — the same "FK-id, no cross-module ORM
relation" pattern this spec already uses for `LedgerAccount`/
`LedgerAccountType` references. No `Currency` entity ships with this
module.

**ACL features are scoped per capability, not one blanket
`ledger.manage`.** Following the `customers` module's `acl.ts`
convention (`<module>.<resource>.view` / `<module>.<resource>.manage`,
with `manage` depending on `view`), this module declares six features
across three resources — accounts/types, entries, periods — so a role
can, for example, view the chart of accounts without being able to
post entries or lock a period. See Architecture → Access Control for
the full list.

**User-editable entities get `updated_at` and go through
`CrudForm`/optimistic locking, matching every other module.**
`LedgerAccount`, `LedgerAccountType`, and `FiscalPeriod` are all
user-editable (created, and updated after creation), so per core
`AGENTS.md` § Database Entities they get an `updated_at` column and
participate in the default-ON optimistic lock: `CrudForm`-based edit
pages auto-derive the lock header from `initialValues.updatedAt`; the
non-`CrudForm` `lockFiscalPeriod`/`unlockFiscalPeriod` actions call
`enforceCommandOptimisticLock` with the client-supplied
`x-om-ext-optimistic-lock-expected-updated-at` header. `JournalEntry`/
`JournalEntryLine` stay exempt — they're append-only and immutable by
design (see "Corrections are reversals, not undo" below), matching the
exemption already carved out for append-only logs.

**Phase 1 ships basic API + backend pages for accounts, account
types, and fiscal periods — not command-only.** The User Stories below
describe an accountant managing the chart of accounts and locking a
fiscal period; a command with no caller isn't a shipped capability.
Rather than invent a new UI pattern, this reuses the canonical one:
`makeCrudRoute` + `CrudForm`/`DataTable` for `LedgerAccount` and
`LedgerAccountType` (standard create/edit/list), and a small
non-`CrudForm` list page with lock/unlock row actions for
`FiscalPeriod` (locking isn't a field edit, so it goes through
`useGuardedMutation` instead of `CrudForm`, per `AGENTS.md` → UI &
HTTP). `JournalEntry` stays read-only in the UI in this phase
(`listJournalEntries` only) — nothing in the User Stories asks an
accountant to post entries by hand through a form; every posting in
Phase 1 comes from `postJournalEntry` called programmatically by a
downstream integration (see Out of scope). The same holds for `reverseJournalEntry`: no route, row action or form calls it in this phase (the journal-entries route is list-only, see API Contracts), so reversal is in-process only as well. An accountant-facing reverse action and a manual entry form (including for `OPENING`/`CLOSING` entries) are deferred to Phase 2, the phase that adds an entry-creation workflow (see Out of scope, "Entry approval / manual-entry workflow"; **phase named 2026-10-13**, PR #5663 review); until then they are not a shipped capability, and no acceptance criterion in this spec relies on them.

**Balance integrity is enforced twice: application and database.**
The command layer validates that debits equal credits before
attempting a write. A deferred constraint trigger on
`journal_entry_lines`, checked at transaction commit rather than after
each row insert, additionally makes an unbalanced entry impossible to
persist regardless of what wrote it — including a bug in a command
handler, or code generated by an AI agent that missed the validation
path. Belt-and-suspenders here is deliberate: this is the one table in
the system where "the database quietly went out of balance" is not a
recoverable failure mode.

**`JournalEntry.sequenceNumber` numbers entries consecutively per
organization, allocated atomically — not derived from the UUID
primary key.** Art. 14 ust. 2 Ustawy o rachunkowości requires
journal-book entries to be "kolejno numerowane" (consecutively
numbered) with sums calculated on a continuous basis ("sumy liczone w
sposób ciągły"); a UUID satisfies neither — it isn't sequential, and
offers no way to answer "which entry number is this." `sequenceNumber`
(`bigint`, unique per `(tenant_id, organization_id)`) is allocated
inside the same transaction as `postJournalEntry` via a per-organization
counter row (`JournalEntrySequence` entity, one row per `(tenant_id,
organization_id)` — **corrected 2026-09-18**, modeled as an ORM entity
rather than a hand-written table, see Entities — incremented with an
atomic `INSERT ... ON CONFLICT DO UPDATE ... RETURNING`, the same
allocation shape `sales/services/salesDocumentNumberGenerator.ts`
already uses for `SalesDocumentSequence`), functionally equivalent to
a Postgres `SEQUENCE` per organization without the operational
overhead of provisioning one `SEQUENCE` object per organization as
organizations are created. This also beats a native
`SEQUENCE`/`nextval()` on correctness: `nextval()` doesn't roll back on
transaction abort, so a failed post would still burn a number and
leave a gap; the counter-row update, being an ordinary row in the same
transaction as the entry insert, rolls back together with a failed
post — no gaps from failed attempts, which honors "sumy liczone w
sposób ciągły" more faithfully than a native sequence would.

**Scoped per organization, not per tenant.** An earlier draft scoped
the counter per `tenant_id` alone, pooling every organization under a
tenant into one shared sequence. That's wrong for this repo's data
model: per the same tenant/organization convention other modules
follow (e.g. `customers`), an `Organization` is where independent
business data actually lives, not a mere subdivision — the safer
assumption is that an `Organization` is a distinct unit under the
Accounting Act, each with its own obligation to keep a continuously
numbered journal, rather than risk pooling numbering across what could
be separate legal entities. Scoping per `(tenant_id, organization_id)`
costs nothing extra (the counter table already needs a composite key
either way) and avoids that risk entirely.

**Numbering stays scoped per organization, not per fiscal year — even
though `FiscalPeriod` is in scope this phase.** Extending the sequence
to reset or partition per fiscal year is a separate scope change that
nobody has asked for now. Per-organization numbering already satisfies
art. 14 ust. 2 (continuous, consecutive numbering); scoping it more
narrowly per period can be added later as a reversible change that
does not invalidate or renumber entries already posted under the
per-organization scheme.

**Corrections are reversals, not undo.** The module deliberately does
not use the generic command undo/redo mechanism to reverse a posted
entry. Undo semantics (restoring prior state, potentially removing a
record) are wrong for accounting data — a posted entry is immutable.
Reversing one means posting a new `JournalEntry` with `type:
'REVERSAL'`, linked to the original via `referenceType`/`referenceId`. The original stays exactly as posted. A reversal cannot itself be reversed; if one was posted by mistake, the original's effect is restored by posting a fresh `NORMAL` entry carrying the same lines (with its own `operationDate`), which is what the rule against reversing a reversal means in practice.

*Art. 25 Ustawy o rachunkowości — decided (corrected 2026-10-12 against the
consolidated text):* art. 25 ust. 1 allows two ways to correct an error: pkt 1,
strike out and write the new content, keeping the wrong entry legible, which
cannot be done after the month is closed; and pkt 2, a document that corrects
the wrong entries, made only with positive or only with negative entries.
Ust. 2 then says that when errors are found after the month is closed **or
when the books are kept by computer**, only the pkt 2 method is allowed. This
module keeps books by computer, so the Act itself allows only a correcting
entry, at all times, regardless of the covering period's lock state: **always a
reversal, never a direct edit.** This is a legal requirement, not a stricter
policy of ours. It also gives us the invariant "`JournalEntry` is always
immutable". A reversal (`type: 'REVERSAL'`, sides swapped, positive amounts)
is the positive-entries variant of pkt 2; a correction must not mix the two
signs. (An earlier version of this note said a direct correction was permitted
before the period is closed and that our policy was stricter than the Act; that
was wrong for computer-kept books.) Art. 23 ust. 1 adds that books kept by
computer must use procedures that protect an entry against destruction,
modification or hiding. The append-only triggers on `journal_entries` and
`journal_entry_lines` (see Migration) are that protection, so the statutory
rule and the database enforce the same thing. The one exception is an
`UPDATE` of a line that changes only `contractor_snapshot` (key rotation,
turning encryption on, clearing after the retention period); see OQ-1,
Decisions on the review of 2026-10-26.

**Multi-currency: every line carries its own currency, rate and original-currency amount; the entry balances in the base currency.** *(Changed 2026-10-23. The earlier text fixed one currency per entry through the header.)* A `JournalEntryLine` has `currencyId`, `exchangeRate` and `amountCurrency` next to the base-currency `debit`/`credit`, so one entry can mix currencies, for example an EUR invoice paid from a USD bank account in a PLN-based tenant. Balance validation runs only in the base-currency `debit`/`credit` columns (`SUM(debit) = SUM(credit)`), unchanged. The header's `currencyId`/`exchangeRate` stay as the currency and rate of the source document and are the default for a line that omits its own. `postJournalEntry` resolves that default **when it writes**, so a stored line never has a null currency or rate. A read-time "null means the header" rule would be wrong for a line left unset inside an entry that mixes currencies: it would be silently read as the header's currency. A base-currency line stores the base currency, rate `1` and an `amountCurrency` equal to its `debit` or `credit`. `exchangeRate` is base-currency units per one unit of the line's currency, the same direction as on the header, and is stored as given: a rate with more than 8 decimal places is rejected on posting, not rounded. This precision is a deliberate exception to the Money spec (#7795) until #7324 merges: the caller rounds the rate to 8 dp half-up and derives the base amount from the stored rate (OQ-3, Decisions on the review of 2026-10-26). `amountCurrency` stays an unsigned magnitude; the side is the `debit`/`credit` column.

**How a line's currency, rate and original amount are resolved when posting (2026-10-26, as implemented in #6340, `lib/lineCurrency.ts` `resolveLineCurrency` and `commands/postJournalEntry.ts`).** The base currency is the organization's `currencies.Currency` row with `isBase = true` (not deleted); a post for an organization without one is rejected with 422 (`ledger.errors.baseCurrencyNotConfigured`) before anything is written. For each line: the currency is the line's own `currencyId`, else the header's. The rate is the line's own `exchangeRate` when given; otherwise `1` when the line's currency is the base currency; otherwise the header's `exchangeRate`, but only when the line's currency equals the header's and the header rate is not null. Every other case is rejected with 422 (`ledger.errors.lineExchangeRateMissing`): a line that sets a currency other than the header's without its own rate (no rate of another currency is ever borrowed), and a line in a foreign header currency whose header rate is null. A rate of zero or less is rejected (`lineExchangeRateNotPositive`), and so is a base-currency line with a rate other than `1` (`lineBaseCurrencyRateNotOne`). The original amount is the line's `amountCurrency` when given; for a base-currency line it defaults to its `debit` or `credit`; a foreign-currency line without one is rejected (`lineAmountCurrencyMissing`).

Two consistency rules apply to every line. First, a base-currency line must match its debit or credit exactly. For a foreign-currency line, `amountCurrency × exchangeRate` matches that base amount within the conversion tolerance. A foreign-currency line with `amountCurrency = 0` is exempt, because an exchange-difference line changes the base value of an open item without changing its foreign amount. Second, a line on an account that has a currency (below) carries that currency. Settlement accounts (receivables and payables) are kept in the base currency in the books but carry no `currencyId`, so lines in any currency can post to them; setting the base currency on one would reject every foreign line (design decision of 2026-10-23, taken after consulting a controller; see the 2026-10-23 changelog entry). **Tolerance (decided by the team 2026-10-23; not yet reviewed by a controller
or maintainer):** half the smallest unit of the base currency, that is one
rounding of one conversion (art. 106e ust. 11 ustawy o VAT rounds to the full
grosz, half up). Precisely: a line passes when
`|amountCurrency × exchangeRate − base amount| ≤ 0.5 × 10^−d`, where `d` is the
base `Currency`'s decimal places capped at 4 (the `numeric(19,4)` scale); a
difference of exactly half a unit passes (`isLineConsistent` in #6340). A caller that converts the net, VAT and gross amounts of a
foreign-currency invoice line by line gets base amounts that need not add up.
It does not widen the tolerance and does not let one line absorb the
remainder: it adds an ordinary base-currency line for the difference on a
rounding account it is configured with (`roundingAccountId` in Accounts Payable
and Sales Invoice GL Posting). The exemption for `amountCurrency = 0` stays for
exchange-difference lines only.

**Account currency.** `LedgerAccount.currencyId` is nullable. It is set on bank accounts: each bank account is its own ledger account whatever its currency (two EUR accounts in two banks are two ledger accounts), and the balance in the account's currency must agree with the bank statement. Settlement accounts (rozrachunki) stay in the base currency, one per contractor, so they have no account currency and each line carries the document's currency. The account currency is immutable once the account has posted lines, like `accountTypeId`.

**Where this comes from.** The design decision of 2026-10-23, taken after consulting a controller: each bank account is a separate ledger account; settlement accounts are kept in the base currency, and every entry carries a currency, an amount in that currency and a rate; a foreign-currency statement is booked in the account's currency with conversion to the base currency, so each line has a currency amount, a currency, a rate and a base amount; an EUR invoice paid from a USD account may be one entry with lines in different currencies, provided currency and rate are line attributes and the entry balances in the base currency; the exchange difference from converting both currencies goes into the same entry as a line, while the difference between the invoice rate and the payment rate is usually booked as a separate entry at settlement. Prior art: ERPNext (debit or credit entered in each row's own account currency, documentation), GnuCash (per split, an amount in the account's commodity and a value in the transaction currency), Odoo (a currency per journal item, from a third-party description, because the Odoo documentation page could not be read). Art. 23 ust. 3 UoR (the amount in Polish currency and the amount in the foreign currency can both be determined) is met line by line. Kieso (17th ed.) has no mechanics for this; Fowler's Quantity and Conversion Ratio patterns (§3.1 and §3.2) say a monetary amount carries its currency and that rates vary over time, which does not decide whether an entry may mix currencies. FX revaluation and multi-currency reporting stay out of scope here; when that work starts it reads from data that already exists rather than requiring a backfill.

**`FiscalPeriod`/`LedgerAccount`/`LedgerAccountType` get a nullable
`deletedAt`, even though no delete route ships for `FiscalPeriod` in
Phase 1.** `packages/core/AGENTS.md`'s standard column contract lists
`deleted_at` for soft delete on user-editable entities.
`LedgerAccount`/`LedgerAccountType`'s `makeCrudRoute` delete operation
is a soft delete (sets `deletedAt`), not a real `DELETE`, blocked once
the account/type has posted entries (see Queries / API) — this makes
the existing "no hard delete once posted" language literal (there was
no column to back any delete at all before this fix) rather than
ambiguous about which kind of delete is even possible. `FiscalPeriod`
gets the column for the same empty-table-costs-nothing reason as
`JournalEntry.referenceType`/`referenceId` above: no delete route is
planned for it in Phase 1, but adding the column to an already-
populated production table later is a real migration, while adding it
to an empty one is free.

**`FiscalPeriod` (fiscal-period locking) stays in this document — not
split into its own dependent spec (resolved 2026-09-07).** An
independent, fresh-context re-run of the checklist's scope-cohesion
check (item 1.2) returned SPLIT, not COHESIVE, for the current scope,
arguing the coupling between posting and period-locking is a single
integration seam (one `isLocked` check inside `postJournalEntry`) and
pointing at this document's own 2026-09-01 (removed, "not a technical
obstacle") → 2026-09-03 (restored on stakeholder correction, not
technical necessity) history as evidence the two are separable — the
same grounds the AR/`sales` integration was already split out on.
Decided anyway to keep both in one document: unlike AR/`sales`,
fiscal-period locking is a core, load-bearing accounting control for
this exact module — Poland's Ustawa o rachunkowości ties period-
closing directly to posting/correction behavior (see the art. 25
ust. 2 discussion below) — not an optional integration with a separate
module. Splitting it would ship a posting engine with no way to lock a
period against further posting: a materially weaker MVP than what's
already been reviewed and stakeholder-approved twice. The SPLIT
finding is accurate as a scope-cohesion observation; it just doesn't
outweigh shipping a complete accounting control in one reviewable unit.

**The lock check and the `periodId` filter key on `operationDate`, not
`postedAt` — corrected 2026-09-18, an independent review's M1
finding.** An earlier draft checked and filtered on `postedAt` (when
the entry was recorded) rather than `operationDate` (the business
event date, added 2026-09-10 — see "`JournalEntry` gains four
statutory entry-content fields" above). Art. 20 ust. 1 UoR assigns an
entry to the reporting period the *event* occurred in, not the period
it happened to be typed into the system: keying the lock on `postedAt`
let an entry with `operationDate` in a closed year and `postedAt` =
today pass the lock check and land in closed books — exactly the case
the lock exists to prevent — while the lock could then only ever block
posting into the *current* period, never a genuinely late-arriving one.
Four follow-on gaps close with the same fix: (1) `postedAt` is
server-set, never caller-supplied — it is a record of *when the system
recorded this*, not a business input; (2) `postJournalEntry` rejects
outright when no `FiscalPeriod` covers the entry's `operationDate` —
silently allowing an uncovered date would let entries exist with no
period to ever lock them; (3) `FiscalPeriod` rows for one organization
must not overlap — enforced by an app-layer check in
`createFiscalPeriod` (an exclusion constraint is Phase 2, see Out of
scope) — otherwise "the covering period" for a date is ambiguous, and
an unlocked period could shadow a locked one covering the same range;
(4) a `REVERSAL` entry takes its own `operationDate` (see Commands,
`reverseJournalEntry`), not the original's — a reversal exists to move
a correction into an open period, so tying it to the original's
(possibly closed) `operationDate` would defeat the mechanism.

**A fiscal period is any non-overlapping date range; "generate 12
months" is a convenience, not a second model (added 2026-10-13, PR
#5663 review).** The module imposes no length and does not assume
calendar months or a calendar year: a period is an inclusive
`startDate`–`endDate` pair, and the only rule is that it does not
overlap another period of the same organization. Defining twelve of
them by hand is tedious for the usual case, so the UI offers
**Generate 12 months**: the user picks the first day of a month and
`generateFiscalPeriods` creates twelve consecutive calendar-month
periods from it, unlocked, in one write. It is all or nothing — if the
span overlaps any existing period nothing is created and the answer is
the same 409 as `createFiscalPeriod` — and it takes the same
per-organization advisory lock, so a generate and a create queue
instead of interleaving. Nothing is stored that marks a period as
generated. Scenarios in #6340: a period of any length is accepted; an
overlapping period is rejected; generating 12 months creates twelve
consecutive periods, is rejected when it overlaps, and must start on
the first day of a month.

### Alternatives considered

- **Single `direction` enum + `amount` per line** instead of separate
  `debit`/`credit` columns — rejected for the reporting-ergonomics
  reason above; the extra column is a one-time schema cost against a
  recurring query-complexity cost.
- **`reportType` (balance sheet vs. P&L) stored on the account type** —
  rejected. The mapping from account category to financial statement
  is fixed by accounting rules, not configurable per deployment;
  storing a value that's a deterministic function of another column is
  redundant state that can drift. Derived in code instead
  (`mapAccountTypeToStatement`).
- **A conditional pre-closure direct-edit path for journal entries** —
  rejected. It was first thought to be allowed by art. 25 ust. 2 before the
  covering period is locked, but for books kept by computer the Act allows only
  corrections by a correcting entry (art. 25 ust. 1 pkt 2 and ust. 2), so this
  path would be unlawful, besides making `JournalEntry` mutability depend on the
  covering `FiscalPeriod`'s lock state. See the Art. 25 note above.
- **A ledger-owned `Currency` entity** instead of reusing
  `currencies.Currency` — rejected; see "Currency is reused..." above.
- **Building the `sales` invoice integration in this spec** instead of
  a dependent follow-up — rejected on scope-cohesion grounds: the
  posting engine is independently useful and testable without any
  document-producing module wired to it (that's the whole point of
  User Story 1), so bundling an integration in would mix two
  independently-deployable capabilities into one spec and one PR. See
  Out of scope.

**Divergences from `SPEC-024-2026-02-11-financial-module.md`'s GL sketch
— named explicitly, since a reviewer comparing the two otherwise has no
way to tell a deliberate rejection from an oversight:**

- **A three-state `PeriodStatus` (`open`/`soft_closed`/`hard_closed`)**
  instead of a boolean `isLocked` — rejected for Phase 1. This spec's
  own "Fiscal period closing is a lock flag... not a separate
  subsystem" decision (above) is the rationale: a `soft_closed` state
  (open for adjusting entries only, e.g. `ADJUSTING`/`CLOSING` types,
  closed to `NORMAL` postings) is a real SPEC-024 capability this
  engine doesn't build, not a rejected idea — tracked as a Phase 2
  extension of `FiscalPeriod.isLocked` into a richer status, not a
  closed question.
- **`entryNumber` sequential within the fiscal period** instead of
  per-organization — rejected; see "Numbering stays scoped per
  organization, not per fiscal year" above. Per-organization numbering
  already satisfies art. 14 ust. 2; scoping it more narrowly per period
  remains a reversible future change.
- **Cost centre as a column on the journal line** instead of a separate
  dimension table — rejected; see `2026-09-06-journal-entry-line-
  dimension.md`, whose whole rationale is that cost centre, bank
  account, fixed asset, and currency can each apply independently and
  sometimes simultaneously to one line, which a single column (or one
  column per dimension) can't express without an account-explosion
  problem a dimension table avoids.
- **`entryDate` separate from `postingDate`** — not rejected, already
  the design once art. 23 ust. 2's fields land: `operationDate` (added
  above) is SPEC-024's `entryDate`; `postedAt` is its `postingDate`.
  Naming the mapping explicitly here so it isn't read as a sixth
  unaddressed divergence.
- **Attachments on the journal entry** — genuinely not addressed
  anywhere in this document; no rationale exists for cutting it, unlike
  the four above. Recorded honestly as an open gap rather than an
  implied rejection — see Out of scope, "Entry-level attachments."

## User Stories

- An implementer of a downstream financial capability (AP, AR, Cash
  Management, a country tax plugin) can post a balanced journal entry
  against the ledger without knowing anything about `sales` or any
  other document-producing module.
- An accountant manages the chart of accounts (account types,
  accounts) through the backend UI.
- An accountant locks a fiscal period so that no further postings land
  in it (and unlocks it again if a correction is needed before final
  closure), seeing exactly which entry closed the year if a `CLOSING`
  entry was posted.
- A script or integration correcting a mistake calls `reverseJournalEntry`, and an accountant reading the journal-entries list still sees the original, unmodified entry next to its reversal — nothing about a posted entry's history is ever hidden or overwritten. No UI action posts the reversal in Phase 1.
- A future integrator (an invoice-posting flow, a legacy-data import)
  can trace a journal entry back to the record that caused it via
  `referenceType`/`referenceId`, without a schema change.

## Invariants

The User Stories above describe what an actor can do; these describe
what must always hold, regardless of actor — the properties a test
suite asserts against, not a workflow it walks through.

- A posted `JournalEntry`'s lines always sum to zero in the base
  currency — enforced in application code before the write, and again
  by a deferred DB constraint trigger at commit, so no code path
  (including a bug in a command handler) can persist an unbalanced
  entry.
- Every posted `JournalEntryLine` has its own currency, rate and
  original-currency amount, never null. The base amount matches exactly
  for base-currency lines. Foreign-currency lines use the conversion tolerance
  except for zero-foreign-amount exchange differences. A line on an account that has a
  currency carries that currency (see Design decisions, Multi-currency).
- A posted `JournalEntry`/`JournalEntryLine` is never modified or
  deleted. Correcting one always means posting a new `REVERSAL` entry
  that references the original — never a direct edit, regardless of
  the covering `FiscalPeriod`'s lock state (see Design decisions, Art.
  25 ust. 2).
- `JournalEntry.sequenceNumber` has no gaps and never mixes across
  organizations — allocated atomically inside the same transaction as
  the posting, per `(tenant_id, organization_id)`, and rolled back
  together with a failed post (see Design decisions).
- A locked `FiscalPeriod` rejects a post before any write —
  `postJournalEntry` checks the `FiscalPeriod` covering the entry's
  `operationDate` (not `postedAt` — **corrected 2026-09-18**, see
  Design decisions) for `isLocked` ahead of every other side effect,
  not after, and rejects outright if no `FiscalPeriod` covers that
  date at all.
- A `REVERSAL` entry always references the original via
  `referenceType`/`referenceId`, and the original stays visible,
  unmodified, in every query — reversal, not undo.
- **Added 2026-09-23** (PR #6340 review, M3): a `REVERSAL` entry can
  only ever point at a `NORMAL` (or `OPENING`/`CLOSING`) entry, never
  at another `REVERSAL` — reversing a reversal is rejected, as is
  reversing the same entry a second time, both checked via an existing
  `REVERSAL` row with `referenceType='journal_entry'`/
  `referenceId=<the entry being reversed>` before `reverseJournalEntry`
  posts anything.
- **Added 2026-10-13** (PR #5663 review): a `REVERSAL` entry is never
  dated before the entry it reverses — `reverseJournalEntry` rejects an
  `operationDate` earlier than the original's, before any write; the
  same day or later is accepted. A reversal exists to move a
  correction forward, never back.
- `LedgerAccountType.normalBalance`/`accountGroupId` and
  `LedgerAccount.accountTypeId` are immutable once any account of that
  type has posted entries — reassigning them would silently
  reinterpret already-posted history (see Design decisions).
- Every posted entry carries its business-operation date —
  `operationDate` is required on every `JournalEntry`, per art. 23 ust.
  2 Ustawy o rachunkowości, and is never left to be reconstructed after
  the fact. `documentType`/`documentNumber`/`documentDate` (the source
  document's own type, number, and date) are captured whenever the
  poster has one to report, but stay nullable in this phase — Phase 1
  has no document-producing caller yet (see Design decisions,
  "Statutory entry-content fields") — so this is not yet a hard
  invariant for those three, only for `operationDate`. **Added
  2026-10-13** (PR #5663 review): art. 23 ust. 2 asks for the source
  document's type and number on every entry, not only manual ones, so
  `documentType` and `documentNumber` become required — a hard
  invariant — in the same change that lands the first
  document-producing caller (Accounts Payable's `postVendorInvoice` or
  the sales-invoice posting), by making them non-optional in
  `postJournalEntrySchema`. Until then they are accepted, stored and
  tested (BDD: the given type and number are kept on the entry; an
  entry without them is accepted while no caller requires one — the
  scenario that flips when they become required).
- A `JournalEntryLine`'s `debit` and `credit` never both hold a non-zero value, and never both hold zero — enforced by a check constraint plus an application-level guard (see Design decisions).
- **Added 2026-10-09** (PR #5663 review, m1): the three check-then-act rules are serialized in the database, not left to a read-before-write that two concurrent requests can both pass under `READ COMMITTED`.
  - *Lock vs. post.* `postJournalEntry` reads the covering `FiscalPeriod` with `for share` inside the posting transaction, and `lockFiscalPeriod`/`unlockFiscalPeriod` take `for update` on the same row. A post that read `isLocked = false` therefore holds the period row until it commits, a concurrent lock waits for it, and a post that starts after the lock commits sees `isLocked = true`. This is what makes "a locked `FiscalPeriod` rejects a post" true under concurrency.
  - *Overlapping periods.* `createFiscalPeriod` takes a transaction-scoped Postgres advisory lock (`pg_advisory_xact_lock`) keyed on the tenant and organization before it runs the overlap check, so two concurrent creates for one organization serialize. The `btree_gist` exclusion constraint stays a Phase 2 backstop (Out of scope).
  - *Double reversal.* A partial unique index on the reversal link (see Migration) makes "one reversal per entry" a database rule. The read-before-write check remains as the friendly error path; a concurrent second reversal fails at the index and the command translates it into the same readable error.
  - *Account change or delete vs. post* (added 2026-10-26). `postJournalEntry` takes `for share` on every account it posts to, in id order, and holds it until it commits. `updateLedgerAccount` and `deleteLedgerAccount` take `for update` on the account row, and `updateLedgerAccountType` on the type row and, when it changes `number`, `normalBalance` or `accountGroupId`, on its accounts in id order, before they check for posted entries, so the check sees only committed lines and the change waits for an in-flight post. Covered on a real database for the update half by integration test `TC-GL-006`; delete vs. post is tracked in [#7207](https://github.com/open-mercato/open-mercato/issues/7207).

## Architecture

### Entities (`data/entities.ts`)

- `FiscalPeriod` — `startDate`, `endDate`, `isLocked`, `updatedAt`,
  `deletedAt` (nullable — see Design decisions), tenant/org scoped.
  User-editable, so it carries `updated_at` and participates in the
  default-ON optimistic lock like `LedgerAccount`/`LedgerAccountType`
  (see Design decisions). No `Currency` entity — see Design decisions.
- `LedgerAccountGroup` — `jurisdiction`, `code`, `name`, tenant/org
  scoped like every other entity here (see Design decisions). Seeded
  via `setup.ts`'s `seedDefaults` (Phase 1: `jurisdiction: 'PL'` only,
  hardcoded — no jurisdiction-selection mechanism exists yet), not
  user-editable through any command. No `updatedAt` — immutable,
  system-seeded rows.
- `LedgerAccountType` — `number` (PL: three digits, first digit = the
  group's code; frozen once any account of the type has posted lines —
  see Design decisions), `name`, `normalBalance` (`DEBIT`/`CREDIT`),
  `accountGroupId` (nullable FK to `LedgerAccountGroup`, immutable
  once any account of that type has posted entries — see Design
  decisions), `updatedAt`, `deletedAt` (nullable, soft delete — see
  Design decisions).
- `LedgerAccount` — `number` (PL: starts with its type's number;
  frozen once the account has posted lines), `accountTypeId`
  (immutable once the account has posted entries — see Design
  decisions), tenant/org scoped, `description` (the account's display
  name), `currencyId` (FK-id, `uuid`, nullable — set on bank accounts,
  immutable once the account has posted lines; see Design decisions,
  Multi-currency), `updatedAt`, `deletedAt` (nullable, soft delete — see Design
  decisions).
- `JournalEntry` — `sequenceNumber` (`bigint`, unique per
  `(tenant_id, organization_id)`, allocated atomically — see Design
  decisions), `postedAt`, `operationDate` (`date`, not nullable — art.
  23 ust. 2, see Design decisions), `documentType` (`string`, nullable
  in Phase 1), `documentNumber` (`string`, nullable in Phase 1),
  `documentDate` (`date`, nullable), `postedBy` (`text`, nullable — art. 14
  ust. 4, see Design decisions), `description`, `type`
  (`NORMAL`/`OPENING`/`CLOSING`/`REVERSAL`), `currencyId`
  (FK-id, `uuid`, references `currencies.Currency.id` — no ORM
  relation; the source document's currency, the default for lines that omit theirs), `exchangeRate` (`numeric(18,8)`, nullable — at most 8
  decimal places, enforced by validation), `referenceType`,
  `referenceId`, tenant/org scoped. No `updatedAt` — append-only, immutable once
  posted (exempt from optimistic locking, see Design decisions).
- `JournalEntryLine` — `journalEntryId`, `accountId`, `debit`,
  `credit` (`numeric(19,4)`, base currency), `amountCurrency` (`numeric(19,4)`, an
  unsigned magnitude in the line's own currency), `currencyId` (FK-id,
  `uuid`, not null, references `currencies.Currency.id` — the line's
  currency), `exchangeRate` (`numeric(18,8)`, not null — base-currency
  units per one unit of the line's currency, at most 8 decimal places;
  `1` on a base-currency line),
  `contractorSnapshot` (nullable `json` — see Design decisions),
  `organizationId`, `tenantId` (own scope columns, not just inherited
  via `journalEntryId` — see Design decisions). Same exemption as
  `JournalEntry`.
- `JournalEntrySequence` — `tenantId`, `organizationId`, `nextValue`
  (`bigint`, default `1`), primary key on `(tenantId, organizationId)`.
  **Corrected 2026-09-18** (an independent review's m1 finding): an
  earlier draft specified this counter as a hand-written `CREATE TABLE`
  in the migration, outside the ORM. `sales.SalesDocumentSequence` and
  `warranty_claims.WarrantyClaimSequence` are the identical
  `(organization, tenant, kind) → current_value` counter shape,
  modeled as ordinary MikroORM entities and allocated the same way
  (see Design decisions) — there is no reason for this module's
  counter to be the one exception. No `updatedAt`/`deletedAt` — a pure
  counter, never soft-deleted or optimistically locked.

### Access Control (`acl.ts`)

Following the `customers` module convention (`<module>.<resource>.view`
/ `.manage`, `manage` depends on `view`):

```typescript
export const features = [
  { id: 'ledger.accounts.view', title: 'View chart of accounts', module: 'ledger' },
  { id: 'ledger.accounts.manage', title: 'Manage chart of accounts', module: 'ledger', dependsOn: ['ledger.accounts.view'] },
  { id: 'ledger.entries.view', title: 'View journal entries', module: 'ledger' },
  { id: 'ledger.entries.post', title: 'Post and reverse journal entries', module: 'ledger', dependsOn: ['ledger.entries.view'] },
  { id: 'ledger.periods.view', title: 'View fiscal periods', module: 'ledger' },
  { id: 'ledger.periods.manage', title: 'Create, lock and unlock fiscal periods', module: 'ledger', dependsOn: ['ledger.periods.view'] },
]
```

`createLedgerAccount`/`updateLedgerAccount`/`createLedgerAccountType`/
`updateLedgerAccountType` require `ledger.accounts.manage`;
`postJournalEntry`/`reverseJournalEntry` are tied to `ledger.entries.post` (declared for the route a later phase adds; the command bus does not enforce it and Phase 1 has no route to either command — see Commands, "Who authorizes a call");
`createFiscalPeriod`/`lockFiscalPeriod`/`unlockFiscalPeriod` require
`ledger.periods.manage`.

### Module Setup (`setup.ts`)

```typescript
defaultRoleFeatures: {
  admin: ['ledger.*'],
  employee: [
    'ledger.accounts.view',
    'ledger.entries.view',
    'ledger.periods.view',
  ],
},

async seedDefaults({ em, tenantId, organizationId }) {
  // Seeds `LedgerAccountGroup` rows for jurisdiction 'PL' (zespoły
  // 0-8) into this organization's scope. Hardcoded to 'PL' in Phase
  // 1 — no jurisdiction-selection mechanism exists yet (see Design
  // decisions).
  await seedPolishAccountGroups(em, { tenantId, organizationId })
},
```

Employees get read access (viewing the chart of accounts, journal, and
period status); posting, chart-of-accounts edits, and period
locking/unlocking stay admin-only by default, consistent with the
customers module's `admin: ['customers.*']` pattern.
`onTenantCreated` still has no hook in Phase 1 — no default chart of
accounts (`LedgerAccountType`/`LedgerAccount`) is seeded; tenants build
their own. `seedDefaults` is the one exception: it seeds
`LedgerAccountGroup` (system reference data, not the tenant's own
chart of accounts) into every organization's scope, following the same
convention `currencies/setup.ts` already uses for its own reference
data. **Update (2026-09-15)**: this Phase 1 stance is unchanged, but
building the chart of accounts by hand from here now has a faster,
opt-in starting point —
`2026-09-15-default-chart-of-accounts.md` (PR #6137) adds one command,
`ledger.importDefaultChartOfAccounts`, that bulk-creates a hardcoded
Polish starter template on request. Still no automatic seeding; a
tenant must explicitly trigger the import.

### Migration (`migrations/`)

Standard MikroORM-generated tables for the entities above — including
`JournalEntrySequence` (**corrected 2026-09-18**: previously a
hand-written `CREATE TABLE`, now ORM-generated like every other entity
here, see Entities) — plus a hand-written SQL block adding:

```sql
CREATE CONSTRAINT TRIGGER journal_entry_lines_balanced
  AFTER INSERT OR UPDATE OR DELETE ON journal_entry_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE PROCEDURE assert_journal_entry_balanced();
```

**Corrected 2026-09-18** (an independent review's m1 finding): no
migration anywhere in this repo today creates a Postgres function or a
constraint trigger — this is a first for the codebase, not "consistent
with how this repo already mixes generated and raw SQL in migrations"
as an earlier draft claimed (raw SQL exists elsewhere for data
statements, e.g. `salesDocumentNumberGenerator.ts`'s `ON CONFLICT`
allocation, but never for DDL creating a function/trigger). Flagging
this plainly rather than implying precedent that doesn't exist: a
deferred-trigger failure surfaces at commit as a generic Postgres
error, which `postJournalEntry` must catch and translate to a readable
application error rather than letting a raw DB exception reach the
caller.

`assert_journal_entry_balanced()` raises if
`SUM(debit) != SUM(credit)` for the affected `journal_entry_id` at
commit time. Because the trigger also fires on `DELETE`, the function
takes the entry id from `OLD` when `NEW` is null
(`coalesce(new.journal_entry_id, old.journal_entry_id)`, #6340
`Migration20260922093649`). The append-only trigger already rejects
every `DELETE` of a line, so this branch is defence in depth.

`postJournalEntry` allocates the next `JournalEntrySequence` value
inside the posting
transaction via
`INSERT INTO journal_entry_sequences (organization_id, tenant_id, next_value) VALUES ($1, $2, 2)
ON CONFLICT (organization_id, tenant_id) DO UPDATE SET next_value = journal_entry_sequences.next_value + 1
RETURNING next_value - 1` (unique key `journal_entry_sequences_scope_unique`), storing the result on
`journal_entries.sequence_number`, which carries the
`journal_entries_sequence_unique (tenant_id, organization_id, sequence_number)` constraint.

**Added 2026-10-09** (PR #5663 review, m1): a partial unique index makes "one reversal per entry" a database rule, not only a read-before-write check:

```sql
CREATE UNIQUE INDEX journal_entries_single_reversal_idx
  ON journal_entries (reference_type, reference_id)
  WHERE type = 'REVERSAL' AND reference_type = 'journal_entry' AND reference_id IS NOT NULL;
```

`reference_id` is an entry id, unique on its own, so the index does not need `organization_id`. A concurrent second `reverseJournalEntry` for the same entry fails at this index. Table and index names are plural, as in #6340 and the `AGENTS.md` convention (corrected 2026-10-29; earlier text used `journal_entry` and `journal_entry_single_reversal_idx`).

Supporting indexes for the `journal-entries` list filters (see API
Contracts): `(organization_id, operation_date)` on `journal_entries`
(`journal_entries_operation_date_idx`) backs the `periodId` date-range filter (**corrected 2026-09-18** — was
keyed on `posted_at`, see Design decisions); `(organization_id,
posted_at)` (`journal_entries_posted_at_idx`) backs default post-date ordering;
`(organization_id, account_id)` on `journal_entry_lines` (`journal_entry_lines_account_idx`) backs the
`accountId` filter; `(organization_id, reference_type, reference_id)`
on `journal_entries` (`journal_entries_reference_idx`) backs the `referenceType`/`referenceId` pair.

### Commands (Command Pattern, `commands/`)

**Who authorizes a call to `postJournalEntry`/`reverseJournalEntry`.** The command bus does not enforce ACL features per command (`packages/shared/src/lib/commands/command-bus.ts` only resolves the caller's features to hand to interceptors); features are enforced on routes and pages. Phase 1 has no route to either command, so `ledger.entries.post` is not checked anywhere inside `ledger` in this phase — it is declared now so that the route added later, and role setup, have a stable id, not as a guard that exists today. The callers are in-process system callers: a persistent subscriber from another module (the Posting Rules Engine, Accounts Payable) or a script runs with no end user, supplies the tenant and organization scope itself, and is authorized by being code that ships in the repository, not by a feature check. The trust boundary therefore sits at the caller's own entry point: a module that lets a user trigger posting through its own route (an AP invoice-approval route, say) guards that route with its own feature before invoking the command. Whoever adds a `ledger` route that posts or reverses on behalf of a user adds the `ledger.entries.post` check there.

- `postJournalEntry` — validates the `FiscalPeriod` covering
  `operationDate` is not `isLocked` (rejects before any write;
  **corrected 2026-09-18** — was keyed on `postedAt`, see Design
  decisions), rejecting the post outright if no `FiscalPeriod` covers
  `operationDate` at all; validates debit/credit balance in the base currency; resolves each line's
  `currencyId`, `exchangeRate` and `amountCurrency` by the resolution rules
  in Design decisions ("How a line's currency, rate and original amount are
  resolved when posting": the header's rate is borrowed only for a line in
  the header's currency with a non-null header rate, everything else without
  a rate is rejected, and a base-currency line takes rate `1` and an
  `amountCurrency` equal to its `debit`/`credit`), then rejects a line whose
  `amountCurrency × exchangeRate` does not match its `debit`/`credit` within the
  tolerance, or whose currency differs from its account's `currencyId`; requires
  `operationDate` (art. 23 ust. 2 — see Design decisions;
  `documentType`/`documentNumber`/`documentDate` are accepted but
  optional in this phase); server-sets `postedAt` to the current
  timestamp — the caller never supplies it; atomically allocates the
  next per-organization `sequenceNumber`, persists entry + lines in one
  transaction. Emits
  `ledger.journal_entry.posted` after commit (payload and subscriber
  persistence — **corrected 2026-09-18**, see Events below); this is
  the only way other modules (e.g. Posting Rules Engine) may react, per
  `packages/events/AGENTS.md`'s ban on direct cross-module calls.
  Declared permission: `ledger.entries.post` (not enforced in Phase 1, see above).
- `reverseJournalEntry` — posts a new `REVERSAL` entry with inverted
  lines, referencing the original; does not mutate the original.
  **Corrected 2026-09-14:** also emits `ledger.journal_entry.posted`
  after commit, exactly like `postJournalEntry`. An earlier draft
  documented the event only on `postJournalEntry`, but
  `2026-09-06-posting-rules-engine.md`'s own subscriber design
  ("Reversals are mirrored, not duplicated") already assumes a
  `REVERSAL` entry's lines arrive through this same event, to
  detect and mirror a storno of a zespół 4 posting. Without this
  emission that subscriber's contra-side branch is unreachable
  dead code. **Added 2026-09-18:** the `REVERSAL` entry carries its own
  `operationDate` (the date the reversal itself is recorded), never
  the original entry's `operationDate` — otherwise a reversal of a
  closed-period entry could be keyed straight back into the locked
  period it exists to get out of (see Design decisions). **Added
  2026-10-12** (PR #6340 review): that date must not be earlier than
  the original's `operationDate` — a reversal cannot predate the entry
  it reverses (400); the same day or later is accepted. Declared
  permission: `ledger.entries.post` (not enforced in Phase 1, see above).
- `createFiscalPeriod` — creates a period (`startDate`, `endDate`,
  `isLocked: false`); rejects if the given range overlaps any existing
  `FiscalPeriod` for the same organization (**added 2026-09-18** — see
  Design decisions, M1 fix). Requires `ledger.periods.manage`.
- `generateFiscalPeriods` (**added 2026-10-13**) — creates twelve
  consecutive calendar-month periods from a first-of-month `startDate`,
  all unlocked, in one transaction under the same advisory lock as
  `createFiscalPeriod`; rejects the whole request with 409 if the span
  overlaps any existing period, and with 400 if `startDate` is not the
  first day of a month. Requires `ledger.periods.manage`.
- `lockFiscalPeriod` / `unlockFiscalPeriod` — toggles `isLocked`,
  enforces `enforceCommandOptimisticLock` against the caller's
  `x-om-ext-optimistic-lock-expected-updated-at` header. Requires
  `ledger.periods.manage`.
- `createLedgerAccount` / `updateLedgerAccount` — standard CRUD via
  `runCrudCommandWrite`, following the module's existing command
  conventions; `updateLedgerAccount` rejects an `accountTypeId` change
  once the account has posted entries (the invariant the Testing
  Strategy checks); **added 2026-10-12:** `number` is validated
  against the type's number (PL) and cannot change once the account
  has posted lines. Requires `ledger.accounts.manage`.
- `createLedgerAccountType` / `updateLedgerAccountType` — standard
  CRUD; `updateLedgerAccountType` rejects a `normalBalance` or
  `accountGroupId` change when any account of that type has posted
  entries (the invariant the Testing Strategy checks); **added
  2026-10-12:** `number` is validated against the group (PL), cannot
  change once any account of the type has posted lines, and a change
  carries the type's accounts along to the new prefix. Moving a type into a
  PL group without changing its number is refused with 409
  (`ledger.errors.accountTypeGroupAccountsPrefix`) when any live account
  of the type has a number that does not start with the type number. The
  accounts are not renumbered: there is no old prefix to swap, so a
  cascade would mean inventing numbers. The type is frozen once it has
  posted lines, so the blocked accounts never have posted lines. Requires
  `ledger.accounts.manage`.

### Events (`events.ts`)

- `ledger.journal_entry.posted` — emitted by both `postJournalEntry`
  and `reverseJournalEntry` after the entry commits. **Corrected
  2026-09-14:** an earlier draft documented emission only from
  `postJournalEntry`; a `REVERSAL` entry is posted by a distinct
  command but is the same kind of committed `JournalEntry` and must
  fire the same event — a downstream subscriber otherwise cannot
  tell "nothing was reversed today" from "the event for a reversal
  was silently never sent." This module has no subscribers of its own;
  it exists so a downstream module (e.g. Posting Rules Engine) can react
  without `ledger` importing or resolving that module — `ledger` stays
  fully generic and has no knowledge of zespoły, konto 490, or any
  jurisdiction-specific concept.

  **Delivery contract (revised 2026-11-23, review of 2026-11-20 by
  @pkarw on #5663, High; also Major 4 of the 2026-11-22 review on
  #9860).** The 2026-09-18 correction said durability is a property the
  subscriber declares (`metadata.persistent`). That does not match the
  event bus: `packages/events/src/bus.ts` (at `53310bc683`) enqueues an
  event for the persistent worker only when the *emitter* passes
  `{ persistent: true }` (`if (options?.persistent)`, lines 681–696); a
  subscriber's `metadata.persistent` only marks it for inline delivery,
  and a handler that fails there, or a process that stops before
  delivery, loses the event. #9860 at `5a13f37d3c` emits without options
  from both paths (`commands/postJournalEntry.ts`, `emitPostedEvent`;
  `commands/reverseJournalEntry.ts`). The contract is therefore:
  - **Both emitters pass `{ persistent: true }`.** `postJournalEntry`
    and `reverseJournalEntry` emit `ledger.journal_entry.posted` with
    `{ persistent: true }` after their own transaction commits.
  - **Composed calls.** When the command runs inside a caller's
    transaction (`ctx.transactionalEm`), it does not emit; the caller
    emits the same event, built with the exported `emitPostedEvent`
    helper (or the same payload shape for a reversal), with
    `{ persistent: true }`, after its own commit. A caller that rolls
    back emits nothing.
  - **The event is a notification; the ledger is the source of truth.**
    A consumer must not treat the event as the only record that an entry
    exists. The persistent queue retries events it receives. Reconciliation
    recovers entries whose events never reached the queue and may also
    surface entries the consumer already handled.
  - **Consumers are idempotent by `(journalEntryId, kind)`**, where
    `kind` is `post` for `type` `NORMAL`/`OPENING`/`CLOSING` and
    `reversal` for `type` `REVERSAL`. Handling the same pair twice must
    have no further effect.
  - **Reconciliation read.** An event can still be lost between the
    commit and the enqueue (a crash in that window, or an enqueue that
    fails). To close that gap without an outbox, `ledger` exposes a
    read of committed entries after a cursor: per
    `(tenantId, organizationId)`, entries with
    `sequenceNumber > afterSequenceNumber`, ordered by `sequenceNumber`
    ascending, in pages, each entry with its lines in the same shape as
    the event payload and `REVERSAL` entries included. A consumer keeps
    its own durable checkpoint per (tenant, organization) and replays from
    it in sequence order. Advance it only through a contiguous prefix of
    entries whose effects were durably applied or verified as already
    applied. On failure, stop advancing at the last successful entry and
    retry from there, even if an event has already delivered a later entry.
    Use the page cursor only after the entire page has been handled.
    Coordinate concurrent sweeps for the same scope so they cannot move
    the shared checkpoint past an unapplied entry. The cursor is
    safe: `sequenceNumber` is allocated by the counter-row upsert in the
    posting transaction, which holds that row's lock until commit, so
    within one organization entries become visible in `sequenceNumber`
    order and a lower number cannot commit after a higher one. The
    Posting Rules Engine (#6015) is the expected first user of this read.
    The read is not a byte-for-byte copy of the event (added
    2026-11-23, checked against a first implementation on top of #9860
    at `5a13f37d3c`): it carries the event's fields, but amounts
    (`debit`, `credit`, `exchangeRate`, `amountCurrency`) come back at
    the database column scale (`"10.0000"`, `"1.00000000"`) while the
    event carries the strings the command received (`"10"`, `"1"`), so
    consumers compare amounts as decimals, never as strings. Each item
    also carries `kind` (`post`/`reversal`, mapped from `type` as
    above), a helper of the read only and not part of the event
    payload. Lines within an entry are ordered by line `id`, not by
    input order, and consumers must not rely on line order.
  - **Who runs the reconciliation.** Not `ledger`: the ledger only
    offers the read. Each consumer runs its own reconciliation, and for
    the Posting Rules Engine when and how it runs is a decision of #6015,
    not of this spec. #6015 already has the repair path: its sweeper
    `ReconcileCostRingCommand` (Design Decisions, "A repair mechanism:
    `ReconcileCostRingCommand` (a sweeper)"), invoked through the
    `reconcile-cost-ring` CLI with no schedule in Phase 1 and the
    scheduling pattern left as an open question (Implementation Plan,
    step 11). That sweeper selects incomplete lines by its own intent rows
    rather than by this cursor; whether it moves to this read is also
    #6015's choice. What this spec asks of any consumer, #6015 included,
    is that reconciliation runs at three moments: when the consumer
    starts or is enabled for an organization (to catch entries posted
    before it listened), periodically (to catch an event lost between
    commit and enqueue), and after an emission failure is reported (the
    emitters log and report a failed emission instead of only swallowing
    it, so operations can trigger a run). Until #6015 adds a schedule,
    the periodic run is the CLI invoked by operations.
  - **Delivery scope.** #9860 merged on 2026-11-27 with persistent
    emission for posting and reversal and after-commit emission for
    composed callers. The reconciliation read is required before the
    first event consumer ships. Deliver it with #6015's engine PR
    (PR-B) or in an earlier PR.
  - **Outbox: deferred.** A transactional outbox (an outbox row written
    in the posting transaction and relayed by a worker) would remove the
    commit-to-enqueue window entirely. It is not part of Phase 1: the
    event bus has no outbox today, adding one is a cross-module platform
    change, and the reconciliation read already bounds a lost event to
    "handled at the next sweep" for the one consumer this phase has. It
    becomes worth doing when a consumer cannot tolerate that delay or
    cannot keep a cursor.

  **Payload** (added 2026-09-18): `{ journalEntryId: string,
  sequenceNumber: number, type: 'NORMAL' | 'OPENING' | 'CLOSING' |
  'REVERSAL', operationDate: string, organizationId: string,
  tenantId: string, referenceType: string | null, referenceId: string
  | null, lines: { id: string, accountId: string, debit: string,
  credit: string, currencyId: string, exchangeRate: string,
  amountCurrency: string }[] }` — enough for an idempotent subscriber to act
  without a second read back to `ledger` (`debit`, `credit`,
  `exchangeRate` and `amountCurrency` as numeric strings, matching the
  entity's own column types). The three line currency fields were added
  2026-10-29 (OQ-2, Decisions on the review of 2026-10-26); #6340 sends
  them since commit `17f6818d36`.
  `createModuleEvents`'s required `entity`/`category` fields: `entity:
  'journal_entry'`, `category: 'lifecycle'` (checked against the
  category values other modules actually use — `crud` / `custom` /
  `lifecycle` / `system` — `lifecycle` fits a `JournalEntry` moving to
  its posted state better than `crud`, which this event isn't; there
  is no `accounting`-specific category in this repo).

### Queries / API

- Every route file under `api/` exports `openApi` (via
  `buildModuleCrudOpenApi` for the three `makeCrudRoute` resources,
  plus a hand-written schema for the read-only `journal-entries` list
  and the custom lock/unlock routes) per `packages/core/AGENTS.md` →
  API Routes. See File Manifest (`api/openapi.ts`).
- `api/journal-entries/route.ts` — `listJournalEntries`, standard
  `makeCrudRoute` read-only list (no `create`), filterable by account,
  period, type, reference. `accountId` joins through
  `JournalEntryLine.accountId` (no such column on `JournalEntry`
  itself); `periodId` resolves the named `FiscalPeriod`'s
  `startDate`/`endDate` and filters by `operationDate` within that
  range — an application-layer range filter, not a stored FK
  (**corrected 2026-09-18** — was `postedAt`, see Design decisions)
  (see API Contracts, Data Models). Requires `ledger.entries.view`. See
  API Contracts.
- `api/accounts/route.ts`, `api/account-types/route.ts` — standard
  `makeCrudRoute` CRUD (list/create/update/soft-delete via
  `deletedAt`; delete blocked once an account/type has posted
  entries), backing the `CrudForm` pages below. URLs:
  `/api/ledger/accounts`, `/api/ledger/account-types`.
- `api/fiscal-periods/route.ts` — `makeCrudRoute` list/create; lock/
  unlock are separate custom write routes
  (`api/fiscal-periods/[id]/lock/route.ts`, `.../unlock/route.ts`,
  URLs `/api/ledger/fiscal-periods/:id/lock` etc.) wired through the
  mutation guard registry (mapped to the `update` operation) per
  `AGENTS.md` → API Routes, since toggling `isLocked` isn't a
  field-level CRUD edit. No delete route ships for `FiscalPeriod` in
  Phase 1; its `deletedAt` column exists for column-contract
  consistency only (see Design decisions).
- `lib/postedEntriesSince.ts` — `listPostedEntriesSince({ tenantId,
  organizationId, afterSequenceNumber, limit })` (**added 2026-11-23**,
  Events → Delivery contract): the reconciliation read for event
  consumers. In-process only (no HTTP route in Phase 1); returns
  committed entries of that organization with `sequenceNumber >
  afterSequenceNumber`, ascending, at most `limit` (≤ 100) per call,
  each with its lines in the `ledger.journal_entry.posted` payload shape,
  `REVERSAL` entries included. Scoped by the arguments, never by a
  caller's selected organization.
  Returns `{ items, nextAfterSequenceNumber }`: `items` are the entries
  with the event's fields plus the helper `kind` (not part of the event
  payload), and `nextAfterSequenceNumber` is the last returned
  `sequenceNumber`, or the input cursor when the page is empty; `limit`
  defaults to 100. Amounts come at the column scale, so consumers
  compare them as decimals, not as strings; lines are ordered by `id`,
  not by input order, and consumers must not rely on that order (Events
  → Delivery contract). The result shape and the default `limit` are a
  decision of 2026-11-23. Ship the read with #6015's engine PR (PR-B)
  or before it (Events → Delivery contract).

### Backend Pages (`backend/ledger/`)

- `accounts/page.tsx` (+ `create/page.tsx`, `[id]/page.tsx`) —
  `DataTable` + `CrudForm` for `LedgerAccount`. The type picker shows
  `number — name`; the number field shows the type's number as a fixed
  prefix (PL) and the user types only the ending.
- `account-types/page.tsx` (+ create/edit) — same pattern for
  `LedgerAccountType`, with a group column and filter; the number
  field shows the group's code as a fixed prefix.
- `fiscal-periods/page.tsx` (+ `create/page.tsx`, `generate/page.tsx`)
  — `DataTable` with a lock/unlock row action and a **Generate 12
  months** action (**added 2026-10-13**) that opens a one-field form
  for the first day of the first month. Locking isn't a field edit, so the action
  goes through `RowActions` + `useGuardedMutation` (not `CrudForm`),
  passing `retryLastMutation` in the injection context and surfacing
  409s via `surfaceRecordConflict` — the same guarded-row-action
  pattern
  `packages/core/src/modules/resources/backend/resources/resources/page.tsx`
  already uses.
- `journal-entries/page.tsx` — read-only `DataTable` over `listJournalEntries`; no create/edit UI in Phase 1 — the minimal
  manual entry form ships in Phase 2 (see Out of scope, "Entry
  approval / manual-entry workflow").
- `journal-entries/[id]/page.tsx` (**added 2026-10-12**) — read-only
  entry detail: header fields plus the lines (account number and name,
  debit, credit) and totals.

Each page's `page.meta.ts` requires one exact feature, never `ledger.*`: the list pages require the matching `view` feature (`ledger.accounts.view`, `ledger.entries.view`, `ledger.periods.view`) and the create/edit pages require `manage` (`ledger.accounts.manage`, `ledger.periods.manage`). `matchFeature(required, granted)` expands wildcards only on the granted side, so a required `ledger.*` is satisfied only by a `ledger.*` or `*` grant and would lock the `employee` role (which gets only the three `view` features) out of every page.

## API Contracts

### `GET /api/ledger/journal-entries`

Standard `makeCrudRoute` paginated list.

- **Query**: `page?`, `pageSize?` (≤100), `accountId?`, `periodId?`,
  `type?` (`NORMAL|OPENING|CLOSING|REVERSAL`), `referenceType?`,
  `referenceId?`.
- `accountId` filters to entries with at least one matching
  `JournalEntryLine.accountId` (a join through `journal_entry_lines` —
  `JournalEntry` itself carries no `accountId` column; see Data
  Models). `periodId` is resolved server-side to the named
  `FiscalPeriod`'s `startDate`/`endDate` and applied as an
  `operationDate` range filter (**corrected 2026-09-18** — was
  `postedAt`) — `JournalEntry` has no `periodId` column or FK either
  (see Data Models). Both are supported by indexes named in Migration.
- **Response 200**: `{ items: JournalEntryDto[], total: number, page: number, pageSize: number }`
  where `JournalEntryDto` is `{ id, sequenceNumber, postedAt, operationDate, documentType, documentNumber, documentDate, postedBy, description, type, currencyId, exchangeRate, referenceType, referenceId }` (**revised 2026-10-12:** list rows carry no lines; the lines are returned by the detail request below)
  (`operationDate`/`documentType`/`documentNumber`/`documentDate` —
  art. 23 ust. 2, see Design decisions).
- **Detail (`?id=<uuid>`, added 2026-10-12, PR #6340 review)**: the same
  route returns that one entry with `lines: { id, accountId,
  accountNumber, accountName, debit, credit, currencyId, exchangeRate,
  amountCurrency }[]`, debit lines first.
  `accountName` is the account's `description`. Scoped to the selected
  organization like the list.
- **Response 403**: caller lacks `ledger.entries.view`.
- No `POST`/`PUT`/`DELETE` on this route — posting only happens
  through `postJournalEntry`/`reverseJournalEntry`.

### `GET /api/ledger/account-groups`

Read-only list of the `LedgerAccountGroup` rows (the zespoły seeded by `setup.ts`) for the caller's selected organization.

- **Query**: `page` (default 1), `pageSize` (default 50, max 100), `search` (code or name), `jurisdiction`, `sortField` (`code`/`name`/`jurisdiction`/`createdAt`), `sortDir`, `id`/`ids`.
- **Response 200**: `{ items: { id, jurisdiction, code, name, createdAt, organizationId, tenantId }[], total, page, pageSize, totalPages }`.
- **Response 403**: caller lacks `ledger.accounts.view`.
- No `POST`/`PUT`/`DELETE`: group rows are permanent reference data in Phase 1.

### `POST /api/ledger/fiscal-periods` / `GET /api/ledger/fiscal-periods`

Standard `makeCrudRoute` create + paginated list.

- **Create body**: `{ startDate, endDate }` — `isLocked` defaults to
  `false`; not settable on create.
- **List response 200**: `{ items: FiscalPeriodDto[], total, page, pageSize }`
  where `FiscalPeriodDto` is `{ id, startDate, endDate, isLocked, updatedAt }`.
- **Response 403**: caller lacks `ledger.periods.view` (list) or
  `ledger.periods.manage` (create).

### `POST /api/ledger/fiscal-periods/generate` (added 2026-10-13)

Custom write route (one request creates several rows), wired through
the mutation guard registry.

- **Body**: `{ startDate }` — must be the first day of a month.
- **Response 201**: `{ ids: string[] }` — the twelve created periods,
  all `isLocked: false`.
- **Response 400**: `startDate` missing or not the first day of a month.
- **Response 403**: caller lacks `ledger.periods.manage`.
- **Response 409**: the span overlaps an existing period; nothing is
  created.

### `POST /api/ledger/fiscal-periods/:id/lock` / `.../unlock`

Custom write routes wired through the mutation guard registry
(mapped to `update`).

- **Headers**: `x-om-ext-optimistic-lock-expected-updated-at:
  <FiscalPeriod.updatedAt>` (optional; enforced per the repo's
  default-ON optimistic-lock contract).
- **Response 200**: `{ id, isLocked, updatedAt }`.
- **Response 409**: `OptimisticLockConflictBody` — the period was
  edited concurrently; client refetches and retries via
  `retryLastMutation`.
- **Response 403**: caller lacks `ledger.periods.manage`.

`LedgerAccount`/`LedgerAccountType`/`FiscalPeriod` list/create/update
follow the standard `makeCrudRoute` request/response shape (see
`packages/core/AGENTS.md` → CRUD Routes) — not repeated here since
none of it is unique to this module.

## Data Models

### FiscalPeriod

One row per accounting period (`startDate`, `endDate`). `isLocked`
starts `false`; `postJournalEntry` rejects any entry whose `operationDate` falls within a locked period, or in no period at all, before any write. `updatedAt` backs the
optimistic lock on the lock/unlock actions. `deletedAt` exists for
column-contract consistency; no delete route is exposed for
`FiscalPeriod` in Phase 1 (see Design decisions).

### LedgerAccountGroup

Tenant/org scoped (`jurisdiction`, `code`, `name`) — not created or
edited by tenants through any command; populated only by `setup.ts`'s
`seedDefaults` hook. Phase 1 hardcodes `jurisdiction: 'PL'` for every
organization (zespoły 0–8); choosing a jurisdiction per organization is
explicitly deferred (see Design decisions) — adding another
jurisdiction's dictionary later needs only new seed data, not a schema
change.

### LedgerAccountType

Flat. `number` is unique per (tenant, organization) among live types
and follows the PL rule when the type has a PL group (see Design
decisions). `normalBalance` is required and immutable once any account
of that type has posted entries — enforced by `updateLedgerAccountType`,
which checks for posted `JournalEntryLine` rows against accounts of
that type before allowing the change. `accountGroupId` (nullable FK to
`LedgerAccountGroup`) carries the same immutability guard, and so does
`number`, for the same reason (see Design decisions). `deletedAt`
backs a soft delete via `makeCrudRoute`, blocked once the type has
posted entries or while a live account still uses it.

### LedgerAccount

One row per account; `number` is unique per (tenant, organization)
among live accounts and starts with its type's number when the type
has a PL group. `description` is the account's display name. There is
no parent column (see Design decisions). `accountTypeId` and `number`
are immutable once the account has posted entries — enforced by
`updateLedgerAccount`, the same class of guard as
`normalBalance`/`accountGroupId` on `LedgerAccountType` (see Design
decisions). `deletedAt` backs a soft delete via `makeCrudRoute`,
blocked once the account has posted entries. `currencyId` is nullable and
set only on bank accounts (see Design decisions, Multi-currency); it is
immutable once the account has posted lines, and a line posted to an
account that has one must carry that currency.



A `JournalEntry` with zero or one line is invalid — every posted entry
must have at least two lines and must balance. **Corrected 2026-09-18**
(an independent review's m5 finding): the "at least two lines" half is
application-layer only — `journal_entry_lines_balanced` is a
`FOR EACH ROW` trigger on `journal_entry_lines`, so it never fires at
all for a header inserted with zero lines, and a single-line insert
only ever sees that one row's own debit/credit, not a count. Only the
balance half (`SUM(debit) = SUM(credit)`) has a database backstop; the
line-count minimum has none.
`sequenceNumber` is unique per organization and gapless in posting order —
allocated atomically as part of the same transaction that inserts the
entry, so a failed post never consumes a number (see Design
decisions).

`operationDate`, `documentType`, `documentNumber`, `documentDate` are
the art. 23 ust. 2 statutory entry-content fields (see Design
decisions) — `operationDate` is required on every entry;
`documentType`/`documentNumber` stay nullable in this phase since no
Phase 1 caller produces a source document, `documentDate` is nullable
by the Act's own "only when it differs" condition. Distinct from
`referenceType`/`referenceId`, which point at an internal record, not
a source document.

`JournalEntryLine.contractorSnapshot` (nullable `json`) captures a
point-in-time copy of the counterparty's name and tax id and, on a
payment, the masked account paid to and the Biała Lista check result as
of posting — keys defined in Design decisions ("`contractorSnapshot`
keys are defined here, explicitly", 2026-10-20); see also
`.ai/specs/2026-09-06-contractor-registry.md`. Not populated by
anything in this phase; it exists so Accounts Payable can write to it
without a follow-up migration (`postVendorInvoice` and
`markPaymentBatchSent` are its writers, #5962).

`JournalEntryLine` carries its own `organizationId`/`tenantId`
(matching `sales.SalesInvoiceLine`'s precedent — see Design decisions),
not only the scope inherited through `journalEntryId`.

Neither `periodId` nor `accountId` is a column on `JournalEntry` — the
`journal-entries` list's `periodId` and `accountId` query filters
resolve via `FiscalPeriod.startDate`/`endDate` and
`JournalEntryLine.accountId` respectively (see API Contracts,
Queries / API).

## Implementation Plan

### Phase 1: Posting engine

1. Add `FiscalPeriod`, `LedgerAccountGroup`, `LedgerAccountType`, `LedgerAccount`,
   `JournalEntry` (including `sequenceNumber` and the art. 23 ust. 2
   fields `operationDate`/`documentType`/`documentNumber`/
   `documentDate`), `JournalEntryLine` (including the line's `currencyId`/`exchangeRate`/`amountCurrency` and the nullable `contractorSnapshot` `json` column) and `JournalEntrySequence` (the per-organization counter row) entities (with `updated_at` on the three editable ones) and their
   migration, including the deferred balance-check constraint trigger
   and the per-organization `journal_entry_sequences` counter table. No
   `Currency` entity — `JournalEntry.currencyId`, `JournalEntryLine.currencyId`
   and `LedgerAccount.currencyId` are plain FK-id columns to
   `currencies.Currency.id`. Add `encryption.ts` declaring
   `defaultEncryptionMaps` for `JournalEntryLine.contractorSnapshot`
   (PII — see Design decisions) in the same step, since the column and
   its encryption declaration ship together.
2. Add `acl.ts` (six features) and `setup.ts` (`defaultRoleFeatures`
   for `admin`/`employee`, plus the `seedDefaults` hook backed by `lib/seeds.ts` that seeds the Polish `LedgerAccountGroup` rows); run `yarn mercato auth sync-role-acls`.
3. Implement `postJournalEntry`, validating the covering fiscal
   period's lock state and debit/credit balance, resolving and checking
   each line's currency, rate and original amount through
   `lib/lineCurrency.ts` (`resolveLineCurrency`, `isLineConsistent`), and atomically
   allocating the next per-organization `sequenceNumber`, before
   persisting entry + lines in one transaction.
4. Implement `reverseJournalEntry`, posting a linked `REVERSAL` entry
   without mutating the original.
5. Implement `createFiscalPeriod`, `generateFiscalPeriods` (twelve
   calendar months in one transaction), `lockFiscalPeriod` /
   `unlockFiscalPeriod` (with `enforceCommandOptimisticLock`) behind
   `ledger.periods.manage`.
6. Implement `createLedgerAccount` / `updateLedgerAccount`,
   `createLedgerAccountType` / `updateLedgerAccountType` (with the immutability guards: `normalBalance` and `accountGroupId` on a type, `accountTypeId` on an account, once posted) behind `ledger.accounts.manage`.
7. Implement `api/journal-entries/route.ts` (`listJournalEntries`,
   including the `periodId` date-range resolution and the
   `accountId` join through `JournalEntryLine`), `api/accounts/route.ts`,
   `api/account-types/route.ts`, `api/account-groups/route.ts` (read-only list of the seeded groups), `api/fiscal-periods/route.ts` + the
   lock/unlock custom routes + `api/fiscal-periods/generate/route.ts`, and `api/openapi.ts` exporting `openApi`
   for every route above.
8. Build the backend pages: `accounts/`, `account-types/`
   (`CrudForm`/`DataTable`), `fiscal-periods/` (`DataTable` +
   lock/unlock row action, `generate/` one-field form), `journal-entries/` (read-only
   `DataTable`) and `journal-entries/[id]/` (read-only entry detail).
9. Add regression coverage for balanced/unbalanced posting,
   locked-period rejection, reversal linkage, per-organization
   `sequenceNumber` allocation (sequential cases; the concurrent case is
   deferred, see Testing Strategy and #7207), and optimistic-lock
   conflicts on period lock/unlock and account/type updates.
10. Add integration test coverage for `api/journal-entries/route.ts`
    (list/filter, 403 without `ledger.entries.view`) and the
    `fiscal-periods` lock/unlock routes (200, 409 on stale
    `updated_at`, 403 without `ledger.periods.manage`), plus the key UI
    paths listed under Testing Strategy → Integration (UI) (chart of
    accounts, journal list and detail, fiscal periods) per
    `AGENTS.md:164` / `.ai/qa/AGENTS.md`.
11. Run `yarn generate`, typecheck, focused unit + integration tests,
    and manual QA against a fresh local database (create a chart of
    accounts, post a journal entry from a dev script that calls `postJournalEntry` (Phase 1 has no entry-creation UI), lock a period and confirm a
    further post is rejected, confirm entries appear correctly in the
    journal entries list).

### File Manifest

| File | Action | Purpose |
| --- | --- | --- |
| `data/entities.ts` | Create | `FiscalPeriod`, `LedgerAccountGroup`, `LedgerAccountType` (incl. `accountGroupId`), `LedgerAccount`, `JournalEntry` (incl. `sequenceNumber`), `JournalEntryLine` (incl. `contractorSnapshot`), `JournalEntrySequence` |
| `lib/seeds.ts` | Create | `seedPolishAccountGroups(em, { tenantId, organizationId })` — seeds tenant/org-scoped `LedgerAccountGroup` rows for `jurisdiction: 'PL'` (zespoły 0–8), called from `setup.ts`'s `seedDefaults`; other jurisdictions added later as pure data |
| `encryption.ts` | Create | `defaultEncryptionMaps` for `ledger:journal_entry_line.contractor_snapshot` (PII duplicated from Contractor Registry — see Design decisions) |
| `migrations/MigrationXXXXXXXXXXXXXX.ts` | Create | Tables for the entities above plus the deferred balance-check constraint trigger and the per-organization `journal_entry_sequences` counter table |
| `lib/lineCurrency.ts` | Create | `resolveLineCurrency` (write-time currency, rate and original amount of a line) and `isLineConsistent` (the tolerance check), used by `postJournalEntry` and `reverseJournalEntry` |
| `lib/postedEntriesSince.ts` | Create | `listPostedEntriesSince` — the reconciliation read for `ledger.journal_entry.posted` consumers (Events → Delivery contract, added 2026-11-23). Phase 1, delivered with #6015's engine PR (PR-B) or before it. Returns `{ items, nextAfterSequenceNumber }` with a default `limit` of 100; amounts at the column scale (compare as decimals), a helper `kind` that is not in the event payload, lines ordered by `id` |
| `data/validators.ts` | Create | zod validators for `postJournalEntry`, `reverseJournalEntry`, `createFiscalPeriod`, `lockFiscalPeriod`/`unlockFiscalPeriod`, `createLedgerAccount`/`updateLedgerAccount`, `createLedgerAccountType`/`updateLedgerAccountType` command inputs (**added 2026-09-18** — m4: root `AGENTS.md` requires input validators live here, not inline in commands) |
| `i18n/<locale>.json` (en/pl/es/de/ko, matching every other module) | Create | User-facing strings for the four backend pages below and any command-rejection messages surfaced to the UI — never hard-coded (**added 2026-09-18** — m4) |
| `acl.ts` | Create | Six `ledger.*` features |
| `setup.ts` | Create | `defaultRoleFeatures` for `admin`/`employee`; `seedDefaults` seeding `LedgerAccountGroup` (jurisdiction `'PL'`, hardcoded) into each organization |
| `commands/postJournalEntry.ts` | Create | Validate the covering period is unlocked, validate and persist a balanced journal entry, atomically allocating the next per-organization `sequenceNumber` |
| `events.ts` | Create | Declares `ledger.journal_entry.posted` (payload + `entity`/`category` per Events, corrected 2026-09-18), emitted by both `postJournalEntry` and `reverseJournalEntry` after commit (corrected 2026-09-14) |
| `commands/reverseJournalEntry.ts` | Create | Post a linked reversal without mutating the original; emits `ledger.journal_entry.posted` after commit (corrected 2026-09-14) |
| `commands/fiscalPeriods.ts` | Create | `createFiscalPeriod`, `generateFiscalPeriods`, `lockFiscalPeriod` / `unlockFiscalPeriod` with optimistic-lock enforcement |
| `commands/ledgerAccounts.ts` | Create | `createLedgerAccount` / `updateLedgerAccount` with the `accountTypeId`-immutability guard |
| `commands/ledgerAccountTypes.ts` | Create | `createLedgerAccountType` / `updateLedgerAccountType` with the `normalBalance`/`accountGroupId`-immutability guard |
| `api/openapi.ts` | Create | `openApi` exports for all `ledger` routes — `buildModuleCrudOpenApi` for the three `makeCrudRoute` resources, hand-written schema for `journal-entries` (read-only) and the lock/unlock custom routes |
| `api/journal-entries/route.ts` | Create | `listJournalEntries`, paginated and filterable, read-only |
| `api/accounts/route.ts` | Create | `LedgerAccount` CRUD (`makeCrudRoute`) |
| `api/account-types/route.ts` | Create | `LedgerAccountType` CRUD (`makeCrudRoute`) |
| `api/account-groups/route.ts` | Create | Read-only `GET` list of the seeded `LedgerAccountGroup` rows (feature `ledger.accounts.view`, optional `jurisdiction` filter); no `POST`/`PUT`/`DELETE` — groups are system reference data seeded by `setup.ts` |
| `api/fiscal-periods/route.ts` | Create | `FiscalPeriod` list/create (`makeCrudRoute`) |
| `api/fiscal-periods/[id]/lock/route.ts`, `.../unlock/route.ts` | Create | Custom guarded write routes toggling `isLocked` |
| `api/fiscal-periods/generate/route.ts` | Create | `POST /api/ledger/fiscal-periods/generate` — `generateFiscalPeriods` (see API Contracts) |
| `backend/ledger/accounts/page.tsx` (+ create/[id]) | Create | `LedgerAccount` list/create/edit UI |
| `backend/ledger/account-types/page.tsx` (+ create/[id]) | Create | `LedgerAccountType` list/create/edit UI |
| `backend/ledger/fiscal-periods/page.tsx` (+ create, `generate/page.tsx`) | Create | Period list with lock/unlock row action; the **Generate 12 months** form |
| `backend/ledger/journal-entries/page.tsx` | Create | Read-only journal entry list |
| `backend/ledger/journal-entries/[id]/page.tsx` | Create | Read-only entry detail (header, lines, totals) |
| `backend/ledger/{accounts,account-types,fiscal-periods,journal-entries}/page.meta.ts` | Create | Sidebar registration for each list page — `pageTitle`/`pageTitleKey`, `pageGroup: 'Accounting'`/`pageGroupKey`, `pageOrder`, `icon`, `requireFeatures` with one exact feature per page (`view` on list pages, `manage` on create/edit pages — never `ledger.*`, see Backend Pages), the same exact-feature convention `resources/backend/resources/resource-types/page.meta.ts` already uses (`resources.manage_resources`) (**added 2026-09-18** — m4: no earlier draft registered these pages in any sidebar) |
| `commands/__tests__/*` | Create | Regression coverage for all commands above |
| `__integration__/*` | Create | Integration coverage for the API routes (`journal-entries` list and detail, `fiscal-periods` lock/unlock and generate, accounts and types) and the key UI paths (Testing Strategy → Integration (UI)) |

## Testing Strategy

- Post a balanced entry (debits equal credits) and assert it persists
  with all lines.
- Attempt to post an unbalanced entry and assert both the application-
  layer validation and the database trigger reject it.
- Post an entry that mixes currencies (EUR invoice paid from a USD bank
  account, base PLN) and assert it persists balanced in PLN with each
  line's own currency, rate and `amountCurrency`; assert a line that omits
  its currency and rate under a header in the same currency with a non-null
  rate takes the header's values and is stored non-null (every other
  omission is rejected, see the line currency resolution rejections below);
  assert a base-currency line stores rate `1` and `amountCurrency` equal
  to its amount; assert a line whose `amountCurrency × exchangeRate`
  differs from its base amount beyond the tolerance is rejected, that an
  exchange-difference line with `amountCurrency = 0` is accepted, and that
  a line whose currency differs from its account's `currencyId` is
  rejected.
- Attempt to post an entry whose `operationDate` falls in a locked
  fiscal period and assert the command rejects it before any write
  (**corrected 2026-09-18** — was `postedAt`); assert the same entry
  posts successfully once the period is unlocked; assert an entry
  whose `operationDate` is covered by no `FiscalPeriod` at all is
  rejected too; assert a `REVERSAL` of an entry in a closed period
  posts successfully when the reversal's own `operationDate` falls in
  an open period (the original's `operationDate` is not reused).
- Assert `createFiscalPeriod`/`lockFiscalPeriod`/`unlockFiscalPeriod`
  return 403 without `ledger.periods.manage` and succeed with it.
- Reverse a posted entry and assert a new, linked `REVERSAL` entry is
  created while the original is unchanged; assert
  `reverseJournalEntry` also emits `ledger.journal_entry.posted` for
  the new entry, the same as `postJournalEntry` (**added
  2026-09-14** — closes the gap where Posting Rules Engine's
  reversal-mirroring subscriber assumed this emission without #5663
  ever asserting it).
- Post a balanced `OPENING` entry establishing a permanent account's
  beginning-of-year balance and assert it persists and posts exactly
  like a `NORMAL` entry — same balance check, same locked-period
  rejection, same `sequenceNumber` allocation — since `postJournalEntry`
  has no special-casing for `type: 'OPENING'` (Design decisions).
- Post two journal entries concurrently for the same organization and
  assert they receive different, consecutive `sequenceNumber` values
  with no gap or collision; assert a failed post (e.g. unbalanced)
  does not consume a `sequenceNumber`.
  *Deferred (2026-10-26)*, for the same reasons as lock vs. post below: `postJournalEntry` has no HTTP route in Phase 1 and the fake `EntityManager` cannot show two transactions contending for one row. Until then the guarantee rests on the database: the number comes from one statement on the per-organization counter row (`insert into journal_entry_sequences … on conflict (organization_id, tenant_id) do update set next_value = next_value + 1 returning …`, unique key `journal_entry_sequences_scope_unique`), run on the posting transaction, so the row stays locked until the post commits and a rollback returns the number; the unique constraint `journal_entries_sequence_unique (tenant_id, organization_id, sequence_number)` is the backstop. The sequential cases (failed post does not consume a number, per-organization series) are covered by unit tests. Tracked in [#7207](https://github.com/open-mercato/open-mercato/issues/7207).
- Lock vs. post: hold a post open inside its transaction after it read the covering period, start `lockFiscalPeriod` for that period and assert the lock waits for the post to commit; assert a post started after the lock committed is rejected as a locked period.
  *Deferred (2026-10-11).* `postJournalEntry` has no HTTP route in Phase 1, so a Playwright API test cannot drive it, and this module's Jest suite uses a fake `EntityManager` that cannot show that a row lock makes one transaction wait for another. A real test needs a Jest suite against a real Postgres, which is a new test-infrastructure decision for OM Core and must be on record before it ships. Until then the rule rests on the database (`for share` on the period in the post, `for update` in lock/unlock) and the sequential locked-period rejection is covered by unit tests. Revisit when posting has a caller. Tracked in [#7207](https://github.com/open-mercato/open-mercato/issues/7207).
- Create two overlapping `FiscalPeriod` rows concurrently for one organization and assert exactly one succeeds and the other is rejected as an overlap.
  *Covered by integration test `TC-GL-004`* (two concurrent overlapping `POST /api/ledger/fiscal-periods` against the real database: one `201`, one `409`, repeated over three disjoint ranges), and sequential rejection of identical, contained, enclosing and boundary-sharing ranges by the Jest suite and the same integration test.
- Reverse the same entry twice concurrently and assert exactly one `REVERSAL` row exists and the second call fails with the readable "already reversed" error.
  *Deferred (2026-10-11)*, for the same two reasons as lock vs. post: `reverseJournalEntry` has no HTTP route in Phase 1 and the fake `EntityManager` cannot enforce a unique index. The rule rests on the partial unique index `journal_entries_single_reversal_idx`; the sequential "already reversed" path is covered by unit and BDD tests. Tracked in [#7207](https://github.com/open-mercato/open-mercato/issues/7207).
- Line currency resolution rejections (added 2026-10-26; one assertion each, nothing written): a line with `currencyId` EUR and no `exchangeRate` under a USD header is rejected (`lineExchangeRateMissing`), and is not given the header's rate; a line that omits its currency under a foreign header whose `exchangeRate` is null is rejected (`lineExchangeRateMissing`); a post for an organization with no base currency is rejected (`baseCurrencyNotConfigured`); a rate of `0` is rejected (`lineExchangeRateNotPositive`); a base-currency line with a rate other than `1` is rejected (`lineBaseCurrencyRateNotOne`); a foreign-currency line without `amountCurrency` is rejected (`lineAmountCurrencyMissing`); a line whose currency differs from its account's `currencyId` is rejected (`lineCurrencyDiffersFromAccount`). Tolerance edge: with a base currency of 2 decimal places, a difference of exactly 0.005 passes and 0.0051 is rejected (`lineAmountInconsistent`).
- Post entries for two different organizations under the same tenant
  and assert their `sequenceNumber` series are independent — each
  organization starts at 1 and neither organization's postings advance
  or are visible in the other's sequence (numbering never mixes across
  organizations within a tenant).
- Assert `referenceType`/`referenceId` persist correctly when
  provided, and remain null when omitted.
- Assert `postJournalEntry` rejects an entry with no `operationDate`
  (art. 23 ust. 2 is not optional), and persists `documentType`/
  `documentNumber`/`documentDate` correctly when provided, leaving them
  null when omitted (regression coverage for the statutory
  entry-content fields — see Design decisions).
- Assert `updateLedgerAccountType` rejects a `normalBalance` or
  `accountGroupId` change once an account of that type has posted
  entries, and allows either beforehand.
- Assert `updateLedgerAccount` rejects an `accountTypeId` change once
  the account has posted entries, and allows it beforehand.
- Assert `lockFiscalPeriod`/`unlockFiscalPeriod` and
  `updateLedgerAccount`/`updateLedgerAccountType` return a 409 with
  `OptimisticLockConflictBody` on a stale `updated_at`, and succeed
  with the current one.
- Assert deleting a `LedgerAccount`/`LedgerAccountType` sets
  `deletedAt` (not a real row removal) and is rejected once the
  account/type has posted entries (a type is also protected while a
  live account still uses it); assert a soft-deleted account/type is excluded from list
  results.
- **Added 2026-10-13** (fiscal periods and documents): assert a period
  of any length that does not overlap an existing one is accepted;
  assert an overlapping period is rejected with 409; assert generating
  12 months from a first-of-month date creates twelve consecutive
  calendar-month periods with no gap and no overlap, is rejected with
  409 and creates nothing when the span overlaps an existing period,
  and is rejected when the start is not the first day of a month
  (BDD `fiscal_period_definition.feature`; API test `TC-GL-004`);
  assert the document type and number given on an entry are kept on it,
  and that an entry without them is accepted while no caller requires
  them (BDD `journal_entry_document.feature`).
- **Added 2026-10-12** (numbering and detail): assert a type number
  that does not start with its group's code, or is not three digits,
  is rejected with 400 in a PL group; assert an account number that
  does not start with its type's number is rejected with 400; assert
  an unposted account number can change but a posted one cannot (409)
  while its description can; assert the same for a type number and
  name; assert renumbering an unposted type renames its accounts
  (`410-01` → `411-01`); assert a `REVERSAL` dated before the
  original's `operationDate` is rejected and one dated the same day or
  later is accepted; assert `GET /api/ledger/journal-entries?id=`
  returns the entry with its lines (account number, name, debit,
  credit), debit lines first.
- Assert `GET /api/ledger/journal-entries?periodId=` returns only
  entries whose `operationDate` falls within that `FiscalPeriod`'s
  `startDate`/`endDate` (**corrected 2026-09-18** — was `postedAt`),
  and `?accountId=` returns only entries with a matching
  `JournalEntryLine.accountId`.
- Integration: `GET /api/ledger/journal-entries` returns filtered
  results and 403s without `ledger.entries.view`; the `fiscal-periods`
  lock/unlock routes return 200 / 409 (stale `updated_at`) / 403
  (missing `ledger.periods.manage`) as specified in API Contracts.
- Integration (UI) (**added 2026-10-29**, required by `.ai/specs/AGENTS.md`
  for key UI paths; #6340 at `c47359dd18` covers the API only, so these are
  still to be written): chart of accounts — create an account type and an
  account through the `CrudForm` pages, see them in the lists, and see the
  fixed PL prefix on the number field; journal entries — open the list, filter
  by period and account, open an entry and see its lines and totals on the
  detail page; fiscal periods — generate 12 months from the form, lock and
  unlock a period from the row action, and see a stale-version conflict
  surfaced by `surfaceRecordConflict`; a user with only the `view` features
  sees the lists but no create/edit actions.
- **Added 2026-11-20** (review of 2026-11-01, two rules without listed
  cases): the `contractor_snapshot` trigger exception (OQ-1) — on a real
  database, an `UPDATE` of a posted line that changes only
  `contractor_snapshot` (to a new value and to `NULL`) is let through, an
  `UPDATE` of any other column raises, an `UPDATE` that changes the
  snapshot together with another column raises, and a `DELETE` raises
  (integration test `TC-GL-006` in #6340); and moving a type into a PL
  group without changing its number while a live account of the type does
  not start with the type number is refused with 409
  `ledger.errors.accountTypeGroupAccountsPrefix`, and accepted when every
  live account fits (unit tests of `updateLedgerAccountType` in #6340).
- **Added 2026-11-23** (event delivery, review of 2026-11-20): both
  emitters pass `{ persistent: true }` (unit tests on `postJournalEntry`
  and `reverseJournalEntry`), and a composed call emits nothing until its
  caller commits; `listPostedEntriesSince` returns committed entries of
  one organization after the cursor, in `sequenceNumber` order, with
  `REVERSAL` entries and their lines, and nothing from another
  organization (real database). **Failure case:** the reversal of an
  entry commits and the publication of its `ledger.journal_entry.posted`
  event fails after the commit (the emitter throws or the enqueue is
  lost); the entry stays reversed (one `REVERSAL` row, the
  single-reversal index unchanged), and the consumer's reconciliation
  run over `listPostedEntriesSince` creates the reversal mirror exactly
  once — a second reconciliation run and a late delivery of the same
  event change nothing. The mirroring side of this case is an
  integration test in the Posting Rules Engine (#6015, PR-B); the ledger
  side (entry stays reversed, the read returns it) is tested here.
  In the consumer integration test, also fail processing an entry in the
  middle of a page and deliver a later entry through the event path. The
  checkpoint must remain before the failure. On retry, fill the gap and
  advance the checkpoint without applying the later entry twice.

## Risks & Impact Review

### Data integrity failures

Covered by the two-layer balance check (application + deferred
constraint trigger). The trigger is the backstop for any code path
that bypasses the command layer.

### Cascading failures & side effects

None expected — this module has no write path into any other module's
tables in this phase. `referenceType`/`referenceId` are stored but not
validated against other modules' data, since no other module populates them in this spec (the only writer is `reverseJournalEntry`, which points at a `journal_entry` row in this same module) — see the dependent `sales-invoice-gl-posting` spec
(planned, not yet drafted), which will be the first consumer and will
own that failure-isolation story.

**Added 2026-09-23** (PR #6340 review, M5): this section explained why
cross-module `referenceType`/`referenceId` aren't validated, but said
nothing about same-module FK-id fields already populated in Phase 1 —
`JournalEntryLine.accountId`, `JournalEntry.currencyId`,
`JournalEntryLine.currencyId`, `LedgerAccount.currencyId`,
`LedgerAccount.accountTypeId`,
`LedgerAccountType.accountGroupId`. These have
no database-level FK either, so each write command validates
existence, non-deleted status, and same organization/tenant scope at
the application layer before persisting.

**Added 2026-11-23** (event delivery, review of 2026-11-20):
- *Scenario:* an entry commits and its `ledger.journal_entry.posted`
  event never reaches the persistent queue (the process stops between
  the commit and the enqueue, or the enqueue fails).
- *Severity:* Medium. The entry itself is correct and complete; only a
  downstream reaction (for example the Posting Rules Engine mirror) is
  missing, so the books are right but a derived posting is late.
- *Affected area:* consumers of the event; the ledger is not affected.
- *Mitigation:* both emitters use `{ persistent: true }`, consumers are
  idempotent by `(journalEntryId, kind)`, and `listPostedEntriesSince`
  lets a consumer reconcile from its cursor (Events → Delivery contract).
- *Residual risk:* a lost event is handled at the consumer's next
  reconciliation run, not immediately. A transactional outbox would
  remove this window and is deferred (Events → Delivery contract).
  Between the merge of #9860 and the delivery of
  `lib/postedEntriesSince.ts` with #6015's engine PR, there is no
  cursor read: persistent emission covers handler failures and restarts
  after the enqueue, but an event lost between commit and enqueue is not
  recoverable through the ledger in that window. Ship the reconciliation
  read before any consumer relies on the event.

### Tenant & data isolation

`FiscalPeriod`, `LedgerAccount`, `LedgerAccountType`,
`LedgerAccountGroup`, `JournalEntry`, and `JournalEntryLine` are all
tenant/organization scoped, following the same pattern used elsewhere
in the repo (`JournalEntryLine` and `LedgerAccountGroup` carry their
own scope columns rather than relying only on a parent join — see
Design decisions).

**Corrected 2026-09-23** (PR #6340 review, M6): for read routes
specifically, the organization filter must resolve the *selected*
organization for the request (`resolveOrganizationScopeForRequest`),
not the caller's home `auth.orgId` — an independent review found the
four GET routes filtering on `auth.orgId` instead, so a user who
switched organizations, or a superadmin with no home org, saw the
wrong data or none at all. Now matches the pattern the `makeCrudRoute`
writes and the fiscal-period lock/unlock routes already used
correctly.

### Migration & deployment

Additive only — new tables, no changes to existing schema. Safe to
deploy independently of any other module.

**Line currency and rate (2026-10-23).** `JournalEntryLine.currencyId` and
`exchangeRate` are NOT NULL. While the module is unmerged and not deployed,
they go into the module's first migration. If a database already holds
posted lines, the columns have to be added in a second migration and
backfilled from each entry's header, and the append-only triggers on
`journal_entry_lines` block that `UPDATE` unless the migration lifts them
for the statement. `LedgerAccount.currencyId` is nullable, so it needs no
backfill.

## Decisions on the review of 2026-10-26 (OQ-1 to OQ-3)

Three findings of the 2026-10-26 re-review (@wojciechszyjka, PR #5663, head `d65bbf17b`) were first recorded as open questions (2026-10-29) and are settled below by the author after checking the code and the statute text. Owner confirmation was not requested. *(2026-11-20: OQ-3 gained an open item on the Money rule of #9978. 2026-11-27: OQ-3 records the Phase 1 release and additive migration contract in #10431.)*

### OQ-1 — encrypted `contractorSnapshot` under the append-only trigger, and the retention basis

- **Facts.** `contractor_snapshot` is in `defaultEncryptionMaps` (`encryption.ts`, `{ field: 'contractor_snapshot' }`). `journal_entry_lines_append_only` (#6340, `Migration20260922093649`) raises on every `UPDATE` or `DELETE` of a line. `mercato entities rotate-encryption-key` (`packages/core/src/modules/entities/cli.ts`, through `updateEncryptionColumns()`) re-keys rows with a plain `UPDATE … SET <col> = ?` keyed by primary key and scope, and the same command encrypts plaintext rows when run without `--old-key`. Once Accounts Payable writes snapshots, key rotation, and turning encryption on for a tenant that already has lines, both abort on the trigger.
- **Decision.** The `journal_entry_lines_append_only` trigger function allows an `UPDATE` only if every column except `contractor_snapshot` is unchanged (`to_jsonb(new) - 'contractor_snapshot' is not distinct from to_jsonb(old) - 'contractor_snapshot'`); every other `UPDATE` and every `DELETE` still raises. Checked (re-checked 2026-11-20 on `main` at `c0dab1c596`; cited by command and function, because line numbers drift): in `packages/core/src/modules/entities/cli.ts`, `rotate-encryption-key` and `decrypt-database` write through `updateEncryptionColumns()`, and `backfill-system-encryption` through its own `update … set` statement; all three set only the mapped encrypted columns (plus a `hashField` column when the map declares one, which this map does not), and the trigger as first written blocks them. A maintenance-transaction procedure is rejected: `Migration20261023110000` lifts the trigger only for a one-off backfill, and a runtime CLI should not need `ALTER TABLE` rights on a table whose guarantee must hold at all times. Implemented in #6340 by commit `a76c5f79c9` (`Migration20261029120000`, trigger function `ledger_journal_entry_line_append_only()`; the `journal_entries` trigger is unchanged), with a real-database case in `TC-GL-006`.
- **Retention basis.** The snapshot sits on a journal line, which belongs to the accounting books; books are kept for at least 5 years counted from the beginning of the year following the financial year (art. 74 ust. 2 pkt 1 and ust. 3 of the Accounting Act, text checked 2026-10-29). Within that period an erasure request is refused for the snapshot on a posted line (art. 17(3)(b) GDPR, processing required by a legal obligation). After the period the snapshot may be set to `NULL`, which the trigger exception allows because only that column changes; the erasure procedure itself is out of scope.
- **Accepted residual (added 2026-11-20, review of 2026-11-01).** A trigger cannot tell a re-encryption from a rewrite of the plaintext, so the exception gives up database-level immutability of the snapshot's content: any `UPDATE` that touches only `contractor_snapshot` passes, including one that changes `whitelistCheck`. This is accepted on purpose. No command writes the snapshot after posting; the only writers allowed are the encryption maintenance commands above and the clearing at the end of the retention period.
- **Note.** That a snapshot counts as part of the books is the author's interpretation, not a legal opinion. Art. 17(3)(b) GDPR was checked only against a secondary source; the EUR-Lex text could not be retrieved in this pass.

### OQ-2 — currency fields in the `ledger.journal_entry.posted` payload

- **Facts.** The payload (Architecture → Events) listed lines as `{ id, accountId, debit, credit }` and called this enough to act without reading back. Since 2026-10-23 every line also has `currencyId`, `exchangeRate` and `amountCurrency`, and the Posting Rules Engine copies them from the source line. A mirroring subscriber cannot meet the account-currency rule or the tolerance from that payload. #6340 at `c47359dd18` emits the same four fields (`commands/postJournalEntry.ts`, `PostJournalEntryResult.lines`).
- **Decision.** Add `currencyId`, `exchangeRate` and `amountCurrency` (numeric strings like `debit`/`credit`) to every line in the `ledger.journal_entry.posted` payload, for `postJournalEntry` and `reverseJournalEntry`. Additive; the lines carry these columns since 2026-10-23 and a mirroring subscriber (Posting Rules Engine) cannot apply the account-currency rule or the tolerance without them. The module is not merged, so no consumer breaks. #6340 sends these fields since commit `17f6818d36` (`events.ts`, `LedgerJournalEntryPostedPayload`; both emitters build the line through `toPostedLine`).

### OQ-3 — rate and amount precision against the Money spec (#7795) and #7324

- **What this spec says.** `exchangeRate` is `numeric(18,8)` on the header and the lines, and a rate with more than 8 decimal places is rejected, not rounded. `debit`, `credit` and `amountCurrency` are `numeric(19,4)`. The tolerance is `0.5 × 10^−d`, where `d` is the base currency's decimal places, capped at 4.
- **What #7324 says** (`2026-10-08-arbitrary-precision-money-and-fx.md`; first checked with the PR open at `d46a8daac615`; merged on 2026-11-19 as `2066fc61cd`, and the D1, D4 and D5 statements quoted here were re-checked on `main` at `c0dab1c596` on 2026-11-20). Money and FX columns become unconstrained `numeric`. `exchange_rates.rate` and `sales_orders.exchange_rate` go from `numeric(18,8)` to `numeric`, and a rate "is no longer limited to eight fractional digits" (D1, API contract). FX division runs at 50 decimal places (D5). A stored amount derived by division is rounded to `max(4, currency.decimalPlaces)` (D4). The stated reason is that 8 decimal places truncate small rates: 1 IDR ≈ `0.000056` USD keeps at most 4 significant digits at 8 dp.
- **What #7795 says** (`2026-10-22-money-value-object.md`, merged 2026-10-26 as a spec). *(Updated 2026-11-20: `packages/shared/src/lib/decimal.ts` is on `main` since #7324 merged on 2026-11-19. `packages/shared/src/lib/money/` and `packages/shared/src/lib/db/moneyColumns.ts` are not on `main` yet (checked at `c0dab1c596`); they come with #9978, the implementation of #7795, which is open and approved but not merged. When this section was first written, on `main` at `9cb1f164c4`, neither `lib/money/` nor `lib/decimal.ts` existed.)* New monetary values use `Money`/`Currency`, are stored through `MoneyColumns` (`<prefix>amount` unconstrained `numeric`, `<prefix>currency_code`, `<prefix>currency_decimal_places`), and nothing rounds implicitly: `convertMoney(m, rate, target, rounding)` takes an explicit `MoneyRounding`. It applies to new code only. Before 2026-10-29 this spec referenced neither.
- **The difference in numbers.** A rate rounded half-up to 8 dp is off by up to `5 × 10^−9` base units per foreign unit. With a 2-dp base currency, the tolerance is `0.005`. Above `0.005 / 5 × 10^−9 = 1,000,000` foreign units, a base amount computed from the unrounded rate can fall outside the tolerance against the stored 8-dp rate; the reviewer's example is 1e9 IDR × a 5e-9 rate error ≈ 5 PLN. Going the other way, a caller with an exact rate of more than 8 dp is rejected outright. `amountCurrency` at 4 dp also cannot hold a currency with more decimals (BTC uses 8), which #7324 sets out to support.
- **Options.** (A) Align with #7324 and #7795: unconstrained `numeric` rates and amounts, explicit `MoneyRounding`, and possibly `MoneyColumns`. That depends on #7324 merging, and `MoneyColumns` stores a currency code and decimal places, while this spec stores `currencyId`. (B) Record a deliberate exception: keep `numeric(18,8)` and `numeric(19,4)`, with a rounding rule — the caller rounds the rate to 8 dp half-up and derives the base amount from the rounded rate, rounded half-up to `d` places. (C) Widen the tolerance to `½ unit + amountCurrency × 5 × 10^−9`, raised in the #6340 review of 2026-10-26 as a decision for this spec.
- **First decision (2026-10-29, superseded on 2026-11-23 by the Phase 1 decision below).** Option (B) until #7324 merges, recorded as a deliberate exception to #7795: keep `numeric(18,8)` for rates and `numeric(19,4)` for amounts; the caller rounds the rate to 8 decimal places half-up and derives the base amount from that rounded (stored) rate, rounded half-up to the base currency's `d` places; the tolerance stays `0.5 × 10^−d` (option (C) is not adopted, because computing from the stored rate removes the gap it would compensate). Revisit (A) once the decimal toolkit and `MoneyColumns` exist on `main`.
- **State of the revisit trigger (added 2026-11-20).** The decimal toolkit is on `main` (#7324, merged 2026-11-19). `MoneyColumns` is not yet: it ships with #9978. If #9978 merges, both conditions of the revisit trigger are met; the Phase 1 decision below settles what happens then. Two facts bear on it. First, after #7324 `exchange_rates.rate` is unconstrained and accepts more than 8 fractional digits, while this spec still rejects a line rate with more than 8, so a caller copying a stored rate may be rejected and has to round it first, as (B) requires. Second, the rate direction already matches #9978: this spec stores base-currency units per one unit of the line's currency, and `convertMoney` takes "target units per one source unit" with one explicit rounding, so `convertMoney(amountCurrency, exchangeRate, base, { decimalPlaces: d, mode: 'halfUp' })` gives the (B) rounding rule exactly.
- **Money rule of #9978 and this module (facts).** Once #9978 merges, the repository rules (`AGENTS.md` Always and Never, `.ai/review-checklist.md` "New monetary values use the Money shapes", rated High in the anti-pattern table) require `Money`/`MoneyColumns` for every new monetary value and forbid new bare decimal-string money fields; "code that only touches existing money fields is exempt". This module is not on `main`, so formally it would count as new code: `debit`, `credit` and `amountCurrency` are `numeric(19,4)` strings with `currencyId`, and the `ledger.journal_entry.posted` payload carries them as strings (OQ-2). Rates are outside the rule (`packages/shared/AGENTS.md`: `decimal.ts` covers non-monetary FX math). The decision for this module is the Phase 1 decision below.
- **Decision for Phase 1 (2026-11-23, review of 2026-11-20 by @pkarw on #5663, Medium).** One decision replaces the "until #7324" condition and the open proposal above:
  - **Exception (B) is accepted for Phase 1.** Rates stay `numeric(18,8)` (a rate with more than 8 decimal places is rejected; the caller rounds it half-up first) and amounts stay `numeric(19,4)` with `currencyId`, with the rounding rule and tolerance of the first decision. The exception is stated in the #9860 description and will be recorded in `.ai/money-allowlist.json`, with a pointer to this section, when #9978 lands (the file ships with #9978).
  - **Release and follow-up.** #9860 merged on 2026-11-27 independently of #9978. [#10431](https://github.com/open-mercato/open-mercato/issues/10431) tracks the follow-up owned by Commerce Weavers after #9978 merges.
  - **Migration contract.** Keep the append-only trigger and existing stored values. Preserve the numeric-string fields and currency context (`debit`, `credit`, `amountCurrency`, `currencyId`, `exchangeRate`) in the API and event. Add monetary value objects alongside them (`MoneyInput` in responses, `MoneySnapshot` in events). Define how Money's currency code and decimal places relate to `currencyId` in #10431.

## Out of scope (tracked separately)

- Integration with `sales` invoices (auto-posting Accounts Receivable
  on invoice issue/payment) — a dependent follow-up spec (not yet
  drafted; planned path `.ai/specs/2026-08-18-sales-invoice-gl-posting.md`),
  once this engine is implemented. Kept separate from this spec on
  scope-cohesion
  grounds (see Alternatives considered): the posting engine is
  independently useful and independently reviewable without it.
- Accounts Payable / Cash Management modules — depend on this engine,
  not built here.
- **Balance calculation.** `getAccountBalance` and the
  `GET /api/ledger/accounts/:id/balance` route are cut from Phase 1 —
  a stakeholder-directed scope reduction (@lchrusciel, PR #5663) — to
  validate Chart of Accounts + Journal Entries first. Balance
  computation is a read-model concern that layers on later without
  changing the posting schema. Not listed as required by the Event
  Storming brief — the brief's own domain-events list for reporting
  (Sekcja 6, "Raportowanie, Zamknięcie Miesiąca i Podatki") names
  "Wygenerowano ZSiO," "Wygenerowano Bilans," "Wygenerowano P&L" as the
  actual required outputs, none of which this route was; ZSiO/Balance
  now ship as `2026-09-09-general-ledger-account-balances.md` (#6013),
  this engine's own Phase 2.
- **Entry-level attachments.** SPEC-024 lists document-attachment
  support on the journal entry as a core requirement (§1.2, "Link
  documents to entries"). Not addressed anywhere in this phase — no
  rationale exists for cutting it, unlike the items above. Recorded
  honestly as an open gap: a future phase needs either a generic
  attachment table keyed to `JournalEntry.id`, or a decision that
  attachments belong on the source document (`VendorInvoice`, etc.)
  instead of the entry itself.
- **Manual journal-entry creation (a minimal form is Phase 2 — decided
  by the author on 2026-10-13, open to the reviewer's objection) and an approval workflow
  (draft → pending_approval → posted).** **Revised 2026-10-13** (PR
  #5663 review): the OM Core mockup shows a full manual entry form and
  this spec had no create UI at all. A minimal form is named for
  Phase 2, not Phase 1: dates (`operationDate`, `documentDate`),
  description, the document (type, number), and lines with account,
  debit and credit — only fields `postJournalEntrySchema` already has,
  no new data. It needs what Phase 1 deliberately does not have: an
  HTTP route over `postJournalEntry` with `ledger.entries.post`
  actually enforced (see "Who authorizes a call to
  `postJournalEntry`"), and the reversal action that goes with it. It
  ships in Phase 2 next to the trial balance (#6013) because that is
  what lets an accountant key an entry and read the balances back.
  Drafts, attachments, templates and cost centres stay later still.
  **Revised 2026-12-22:** the minimal "post immediately" form and the
  reversal action move into the MVP (see Changelog 2026-12-22).
  Drafts, approval, templates, attachments and cost centres stay out.
  The approval workflow below is unchanged: it has nothing to attach
  to until a form exists, and whether the target customer needs one is
  decided when it ships. SPEC-024 models a
  multi-state `EntryStatus`; this engine posts directly, with no
  intermediate state. The Event Storming brief itself flags exactly
  this as an open hot spot rather than this spec overlooking it: HS-08
  ("W którym momencie dokument trafia do dziennika? Case buforów" →
  "Obsługa stanów Draft/Bufor vs zaksięgowany na stałe") and HS-09
  ("Bufor jest kwestią z domeny księgi, nie rejestru?"), both listed
  under the brief's own "Nowe względem naszego obecnego zakresu — do
  rozważenia w kolejnych fazach" for the PR #5663 comparison. Deferring
  is consistent with this phase having no manual entry-creation UI at
  all (see User Stories) — every Phase 1 posting comes from a
  downstream command call, not a human filling a form, so an approval
  gate has nothing to attach to yet. Whether the target customer needs
  one once manual entry creation ships is a real product-policy
  question for that future phase, not decided here.
- **Automated period-closing and period-opening entry generation.**
  Both the `CLOSING` and `OPENING` `JournalEntry` types *are* in scope
  (see Proposed Solution / Design decisions) — a year-end close and a
  new year's opening balances are each posted as an ordinary entry, by a script or an integration. What stays out of scope, symmetrically for both,
  is an automated generator: for `CLOSING`, one that identifies the
  result accounts, computes the transfer to Retained Earnings, and
  emits the closing entry's lines; for `OPENING`, one that reads the
  prior year's post-closing trial balance and emits the opening
  entry's lines automatically. Both generators are a distinct piece of
  work from the posting engine, need a real balance/trial-balance read
  side to compute from (Balance calculation, above), and return in a
  future phase; the `CLOSING`/`OPENING` types keep the door open for
  them without requiring either now.
- **A database-level exclusion constraint preventing two `FiscalPeriod`
  rows for the same organization from overlapping.** `createFiscalPeriod`
  checks for an overlap in application code (**added 2026-09-18**, see
  Design decisions — M1 fix); a `btree_gist` exclusion constraint would
  give the same invariant a DB-level backstop, matching this engine's
  own pattern for the balance invariant (app check + deferred DB
  trigger). Deferred to a future phase: no other invariant in this
  spec needs the `btree_gist` extension, and the app-layer check is made safe under concurrency by the advisory lock in `createFiscalPeriod` (see Invariants), so the constraint would be a backstop, not a missing guard.
- **Subsidiary ledgers (księgi pomocnicze).** Per-counterparty
  (kontrahent) sub-ledgers tracking receivables/payables in natural
  and monetary units (art. 13 ust. 1 pkt 3, art. 16 and art. 17 ust. 1 pkt 2
  Ustawy o rachunkowości) are out of scope for this phase — they fall naturally
  out of a future Accounts Payable / Accounts Receivable module built
  on top of this engine, not out of the posting engine itself. **Realized
  (2026-09-08):** this is exactly what `2026-09-06-accounts-
  payable.md` implements — `liabilityAccountId` as the single shared
  control account, with `VendorInvoice`/`accounts_payable_payments`
  (application tables, keyed by `vendorId`) as the subsidiary ledger,
  not a second GL-level mechanism. Confirms this prediction rather
  than changing it.
- **Multi-dimensional posting tags (`journal_entry_line_dimensions`).**
  Contextual analytics — MPK/cost-centre first, and any later
  dimension — apply independently of the account on the same line, so
  they can't be modelled by an account hierarchy alone without
  exploding the chart of accounts into dead combinations. Needs a
  dedicated table (`dimensionType`, `dimensionId`, FK to the line —
  many rows per line) plus the posting-rule logic that uses it (e.g. reject a direct
  post to an account that has children — only its analytic leaves are
  postable). **Corrected 2026-09-14:** an earlier draft of this bullet
  said this guard "ships together with the posting-rules/konto 490
  engine in a future spec, not here" — read by that spec's own review
  as though `2026-09-06-posting-rules-engine.md` should implement it.
  That document's Out of scope (responding to its maintainer review's
  m2 finding) instead names `ledger.postJournalEntry` — this module —
  as the guard's real owner, since it must apply uniformly to every
  poster (AP, AR, Fixed Assets, the posting-rules engine's own
  reclassifications), not only the zespół 4/5 traffic that module
  handles. This document now claims it explicitly: a future phase of
  `ledger.postJournalEntry` rejects a direct post to a `LedgerAccount`
  that has child accounts, restricting posts to its analytic leaves.
  Not implemented in this phase — same rationale as the rest of this
  Out of scope list — but owned here, not deferred again to whichever
  downstream module happens to need it first. Distinct from
  `JournalEntryLine.contractorSnapshot`
  (see Design decisions): the snapshot is a denormalized, point-in-time
  audit copy on the line itself; this table is the queryable,
  structured reporting dimension used for per-MPK summaries. The two
  coexist for different purposes once both exist. **Correction
  (2026-09-08):** kontrahent was originally listed here too as a
  candidate dimension type. Once `2026-09-06-journal-entry-line-
  dimension.md` was actually drafted, it deliberately excluded the
  counterparty from this table — it's handled entirely by
  `contractorSnapshot`, not a dimension row, for audit reasons (a
  snapshot at posting time, not a live reference). The list above and
  the example are corrected accordingly. **Correction (2026-10-13):**
  Phase 1 of this table carries one dimension type, `CostCenter`, with a
  `writer` column naming the owning consumer (`posting_rules` or
  `fixed_assets`); bank account, fixed asset and currency were dropped
  until a writer exists (currency is a column of the line, not a dimension).
- **Multi-currency FX revaluation and reporting.** Scoped narrowly:
  this is period-end revaluation of open foreign-currency balances to
  a current rate (wycena bilansowa), not the transactional exchange-
  rate difference realized when a foreign-currency document settles
  at a different rate than it was booked at — that case is already
  covered by the line's currency and rate (a normal balanced posting
  with a realized-FX-gain/loss line, usually its own entry at
  settlement) and needs no change here. Revaluation is a scheduled, balance-level recompute —
  a future Multi-Currency spec, not this posting engine.
- **Country-specific tax/compliance plugins.** **Update (2026-09-16):**
  a first draft of the Core-framework half of this now exists as its
  own document, `2026-09-16-tax-management.md`, opened as PR #6168 —
  a small new `tax_management` module (tax code registry, GL account
  mapping, `TaxLiabilityRecord` lifecycle, posts through
  `ledger.postJournalEntry` as the Accounts Payable draft (#5962, not yet merged) proposes) plus a
  `financial_pl` implementation for Poland's VAT/CIT/PIT, following
  the Core-framework-plus-country-plugin split
  `SPEC-024-2026-02-11-financial-module.md` §10 already mandates.
  **Update (2026-09-28):** that document's review resolved, and its
  `financial_pl` half has since split out to its own document,
  `SPEC-011-2026-09-16-tax-management-financial-pl.md`
  (`official-modules#55`) — `2026-09-16-tax-management.md` (`#6168`)
  now covers only the Core framework this bullet points at. Not
  folded into this spec, for the same scope-cohesion reasons named for
  #6038 above. Not yet reviewed.
- **A bulk, cross-module read/export path for `JournalEntry`/
  `JournalEntryLine`.** Every read surface this engine and #6013 expose
  today is shaped for a person through a UI: `GET
  /api/ledger/journal-entries` is a paginated list, and #6013's
  balance/ZSiO routes answer one account or one period at a time.
  Nothing lets another backend module pull a full fiscal year's journal
  in bulk, in-process, the way AP's planned `postVendorInvoice` (PR
  #5962, not yet merged) is designed to consume this engine's write
  side through `commandBus` once it ships. A concrete consumer exists: a
  Poland-jurisdiction JPK_KR_PD filing (electronic accounting books —
  see the 2026-09-10 `financial-pl`-side analysis) needs exactly
  this for its `Dziennik`/`KontoZapis` nodes, and can reuse #6013's
  ZSiO computation unchanged for its `ZOiS` node. Deliberately not
  designed in this document: the actual shape (streaming vs. paginated,
  a DI-resolved service vs. some other mechanism, real record volumes,
  which fields a real consumer needs) should come from that consumer's
  own spec once it's scheduled, not from guessing ahead of it — the
  same discipline already applied above to `soft_closed` period status
  and to Bilans/P&L. **Update (2026-09-10, same day):** a first draft of
  that interface now exists as its own document,
  `2026-09-10-general-ledger-bulk-read-service.md`, opened as PR #6038 —
  not folded into this spec or into #6013, for the same scope-cohesion
  reasons named there. **Update (2026-09-10, again — confirmed target):**
  JPK_KR_PD is no longer a hypothetical future consumer — Commerce
  Weavers has decided to build it in `financial-pl`. `SPEC-010` (its own
  spec, in `official-modules`) still isn't written — it needs a
  primary-source XSD verification pass first — so this bullet's
  "deliberately not designed here" still holds for the field-level
  detail, but the "if this happens" framing above no longer applies.
  This bullet stays as the record of the gap; PR #6038 is where the
  interface is actually designed. **Update (2026-09-11):** a first draft
  of `SPEC-010` now exists — `2026-09-11-jpk-kr-pd-financial-pl.md`,
  staged temporarily in `open-mercato`'s own `.ai/specs/` (not yet moved
  to `official-modules`, not yet reviewed). "Still isn't written" no
  longer holds; the primary-source XSD verification pass and the
  dependency on `#6038` merging still do — see that document's own
  status banner and Open Questions. **Update (2026-09-18):** `SPEC-010` has since moved to `official-modules#54` (reviewed by @pkarw on the `open-mercato#6069` copy first, two rounds of fixes applied, then a compliance pass against `official-modules`' own `AGENTS.md`) — "staged temporarily in `open-mercato`" no longer holds either. Still true: the dependency on `#6038` merging, and the raw-XSD vendoring step that document's own Implementation Plan still names as outstanding. See `2026-09-08-financial-module-knowledge-base.md`'s module map for the current pointer.

## Final Compliance Report — 2026-08-27 (updated 2026-09-03, 2026-09-07, 2026-09-10)

A same-day follow-up to the 2026-09-10 update below added one further
Out of scope bullet, naming a future bulk cross-module read gap
(`JournalEntry`/`JournalEntryLine`, surfaced by researching JPK_KR_PD
from `financial-pl`'s side) without designing it — see Changelog,
"named a future bulk cross-module read gap." Purely a scope note, no
design decision and no code surface changed, so it doesn't move the
Compliance Matrix or the verdict below.

A second same-day follow-up updated that same bullet again, once a
first draft of the interface it names was actually written up as its
own document (`2026-09-10-general-ledger-bulk-read-service.md`,
un-reviewed) — see Changelog, "the read-service gap now has its own
draft spec." Also purely a pointer update to this file (the bullet now
names where the design lives instead of saying "not yet scheduled"),
not a design decision made in *this* document — still doesn't move the
Compliance Matrix or the verdict below.

A third same-day follow-up records an internal business decision, not
a spec change: JPK_KR_PD is now a confirmed target for `financial-pl`
(see Changelog, "JPK_KR_PD confirmed as a real target"). Wording-only
update to the same bullet ("needs" instead of "would need"); no design
decision in this document changes, so this doesn't move the Compliance
Matrix or the verdict below either.

A fourth follow-up, 2026-09-11: a first draft of `SPEC-010` itself now
exists (see Changelog, "SPEC-010 first draft now exists"). Another
pointer-only update to the same Out of scope bullet — "still isn't
written" no longer holds, the primary-source XSD pass and the `#6038`
dependency still do — no design decision in this document changes, so
this doesn't move the Compliance Matrix or the verdict below either.

A fifth follow-up, 2026-09-18: `SPEC-010` moved from its temporary
`open-mercato` staging location to `official-modules#54`, after an
independent maintainer review and two rounds of fixes. Another
pointer-only update to the same Out of scope bullet — no design
decision in this document changes, so this doesn't move the
Compliance Matrix or the verdict below either.

The 2026-09-10 update responds to a collaborator's discovery-pass PR
review (matgren) — art. 23 ust. 2 statutory entry-content fields, an
explicit #2585/SPEC-024 cross-reference, all six SPEC-024 divergences
matgren raised now named (four with rejection rationale, one recorded
as an honest gap, one deferred with rationale), and a new Invariants
section (see Changelog for the full account). Not an AGENTS.md-compliance finding — these are
spec-completeness and legal-citation gaps, checked against the actual
UoR text and SPEC-024's real definitions, not against this repo's own
conventions — so nothing here changes the Non-Compliant Items verdict
below, only the Internal Consistency Check.

The 2026-09-01 update was a consistency pass reflecting the Fiscal
Period / Balance calculation scope reduction; the 2026-09-03 update
restores Fiscal Period (locking) to scope per stakeholder correction
(see Changelog), leaving Balance calculation out. Neither was a full
compliance audit rerun from scratch. The 2026-09-07 update **is** a
full re-verification: it accounts for everything added since 2026-09-03
— `LedgerAccountGroup` (multi-country account classification),
`LedgerAccount.accountTypeId`/`LedgerAccountType.accountGroupId`
immutability guards, the new `events.ts` (`ledger.journal_entry.posted`),
and `JournalEntryLine.organizationId`/`tenantId` — and catches two
compliance issues introduced by this session's own earlier drafts
before they could reach review (see Compliance Matrix and Changelog).
A same-day follow-up round, prompted by running an independent,
fresh-context verification against this checklist and against the
real `AGENTS.md`/source files on disk (not against this document's own
prior self-report), found and fixed four further gaps — missing
`openApi` compliance, undesigned `periodId`/`accountId` API filters, a
dangling reference to a spec file that does not exist
(`sales-invoice-gl-posting.md`), and a missing `deletedAt` column on
three user-editable entities. It also surfaced a genuine scope-
cohesion question (SPLIT vs. COHESIVE for `FiscalPeriod`), resolved the
same day by explicit stakeholder decision to keep this document as one
spec — see Design decisions and Changelog.

### AGENTS.md Files Reviewed

- `AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/core/src/modules/customers/AGENTS.md`
- `packages/core/src/modules/currencies/AGENTS.md`
- `packages/events/AGENTS.md`
- `packages/ui/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `.ai/qa/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
| --- | --- | --- | --- |
| `AGENTS.md` | No direct ORM relationships between modules | Compliant | No entity references another module's entity by ORM relation; `currencyId` and `referenceType`/`referenceId` are plain FK-id columns, fetched separately |
| `AGENTS.md` | Filter by tenant/organization | Compliant | `FiscalPeriod`, `LedgerAccount`, `LedgerAccountType`, `LedgerAccountGroup`, `JournalEntry`, `JournalEntryLine` are all tenant/org scoped (`JournalEntryLine` carries its own columns, matching the `sales.SalesInvoiceLine` precedent, not only scope inherited via `journalEntryId`) |
| `AGENTS.md` | Write operations via Command pattern | Compliant | All mutations go through `postJournalEntry`, `reverseJournalEntry`, `createFiscalPeriod`/`lockFiscalPeriod`/`unlockFiscalPeriod`, `createLedgerAccount`/`updateLedgerAccount`, `createLedgerAccountType`/`updateLedgerAccountType` |
| `AGENTS.md` / core `AGENTS.md` | Declarative feature guards; `acl.ts` features synced to `setup.ts` `defaultRoleFeatures` | Compliant | `acl.ts` (six features across accounts/entries/periods) + `setup.ts` added (Architecture → Access Control / Module Setup); `yarn mercato auth sync-role-acls` in Implementation Plan step 2 |
| Core `AGENTS.md` § Database Entities | User-editable entities MUST include `updated_at` for optimistic locking | Compliant | `FiscalPeriod`, `LedgerAccount`, `LedgerAccountType` have `updatedAt`; `CrudForm` auto-derives the lock header, `lockFiscalPeriod`/`unlockFiscalPeriod` call `enforceCommandOptimisticLock` explicitly. `JournalEntry`/`JournalEntryLine` are exempt (append-only) |
| Root `AGENTS.md:164` / `.ai/qa/AGENTS.md` | New feature MUST list integration coverage for affected API paths, shipped in the same change | Compliant | Implementation Plan step 10 + Testing Strategy cover `journal-entries` list and `fiscal-periods` lock/unlock as integration tests |
| `currencies/AGENTS.md` | MUST NOT reinvent currency/exchange-rate storage | Compliant | No `Currency` entity in this module; `currencyId` is an FK-id to the existing `currencies.Currency` |
| `BACKWARD_COMPATIBILITY.md` | Database schema additive-only | Compliant | New tables only; no existing schema touched |
| `packages/core/AGENTS.md` → Encryption | GDPR-relevant fields declared in `<module>/encryption.ts`, read via `findWithDecryption` | Compliant | `contractorSnapshot` (PII: name/tax id/masked bank account, keys defined 2026-10-20) declared in new `ledger/encryption.ts` — see Design decisions and File Manifest |
| `packages/events/AGENTS.md` | Cross-module side effects only via declared events + subscribers; upstream module MUST NOT import/resolve a downstream consumer | Compliant | `ledger.journal_entry.posted` declared in new `events.ts` — persistence is the *subscriber's* choice (`metadata.persistent`), not the event's (**corrected 2026-09-23**: this row previously said "ephemeral", stale since the 2026-09-18 M2 fix); `ledger` has no subscribers of its own and no knowledge of any consumer (e.g. Posting Rules Engine) — see Architecture → Events |
| `packages/core/AGENTS.md` → API Routes | All API route files MUST export `openApi` | Compliant (fixed 2026-09-07) | `api/openapi.ts` added to File Manifest and Implementation Plan step 7; every route, including the read-only `journal-entries` list and the custom lock/unlock routes, exports `openApi` — gap found by an independent review, absent from every earlier draft/round |
| `packages/core/AGENTS.md` → Database Entities | Standard column contract includes `deleted_at` for soft delete | Compliant (fixed 2026-09-07) | `deletedAt` added to `FiscalPeriod`/`LedgerAccount`/`LedgerAccountType`; `LedgerAccount`/`LedgerAccountType` delete is now specified as a soft delete via `makeCrudRoute`, blocked once posted — gap found by an independent review |
| `.ai/specs/AGENTS.md` | Never leave stale endpoints, entities, or assumptions in an updated spec; keep specs implementation-accurate | Compliant (fixed 2026-09-07) | `periodId`/`accountId` `journal-entries` filters now documented as resolving via `FiscalPeriod`'s date range / a `JournalEntryLine` join rather than nonexistent `JournalEntry` columns; the `sales-invoice-gl-posting.md` cross-reference (5 instances in this file, 1 in `2026-09-06-contractor-registry.md`, 1 in `2026-08-18-general-ledger-implementation-guide.md`) corrected to state it is planned, not yet drafted — gap found by an independent review |
| `packages/ui/AGENTS.md` | Backend forms use `<CrudForm>`; lists use `<DataTable>` with stable `entityId`; non-`CrudForm` writes use `useGuardedMutation` | Compliant | `accounts`/`account-types` pages use `CrudForm`+`DataTable`; `fiscal-periods` lock/unlock row action uses `useGuardedMutation`+`retryLastMutation`, matching the `resources` guarded-row-action precedent (see Backend Pages) — this file was missing from AGENTS.md Files Reviewed until an independent review caught it |

### Internal Consistency Check

| Check | Status | Notes |
| --- | --- | --- |
| Data models match architecture | Pass | Entities in Architecture and Data Models sections agree |
| Commands defined for all mutations | Pass | Posting, reversal, fiscal-period create/lock/unlock, and account/type create+update all have commands, including the `normalBalance`/`accountGroupId` guard on `updateLedgerAccountType` and the `accountTypeId` guard on `updateLedgerAccount` |
| Every Testing Strategy item has a corresponding implementation step | Pass | `normalBalance`/`accountGroupId`-immutability test maps to `updateLedgerAccountType`; `accountTypeId`-immutability test maps to `updateLedgerAccount`; locked-period rejection maps to `postJournalEntry`; optimistic-lock tests map to period lock/unlock and account/type update commands |
| User Stories match Implementation Plan | Pass | The accountant-facing chart-of-accounts and fiscal-period-locking stories have backend pages + API routes, not commands with no caller |
| Risks cover all write operations | Pass | Balance integrity, tenant isolation, and migration risk addressed |
| API contracts match data models | Pass (fixed 2026-09-07) | `periodId`/`accountId` `journal-entries` filters now documented as resolving via `FiscalPeriod`/`JournalEntryLine` rather than implying nonexistent `JournalEntry` columns — gap found by an independent, fresh-context review that cross-referenced the real data model instead of trusting this document's own prior claims |
| Scope cohesion | Pass (resolved 2026-09-07) | A fresh-context subagent was re-run against the *current* scope (not the pre-2026-09-01 five-piece set this row previously, inaccurately, claimed as still verified by inheritance) and returned SPLIT, not COHESIVE: fiscal-period locking is separable from posting, evidenced by this document's own 2026-09-01 → 2026-09-03 changelog. Escalated per the checklist and explicitly decided by the stakeholder: keep `FiscalPeriod` in this document — see Design decisions |
| Every `JournalEntry.type` enum value is explained somewhere in Proposed Solution / Design decisions | Pass (fixed 2026-09-09) | `OPENING` appeared in the `type` enum (Architecture → Entities, API Contracts) since the first draft but was never otherwise discussed, unlike `NORMAL` (default case), `CLOSING` ("Fiscal period closing is a lock flag plus an entry type"), and `REVERSAL` ("Corrections are reversals, not undo") — caught while cross-referencing this document for `2026-09-09-general-ledger-account-balances.md`'s turnover design. Added the symmetric "Opening balances are the same mechanism as closing, run in reverse" Design decision |
| `JournalEntry`'s art. 23 ust. 2 fields are threaded consistently | Pass (added 2026-09-10) | `operationDate`/`documentType`/`documentNumber`/`documentDate` appear consistently across Design decisions, Architecture → Entities/Commands, Data Models, API Contracts, Testing Strategy, Implementation Plan, and the new Invariants section — verified by re-reading each in sequence after the addition, not just at the point each was written |
| Divergences from SPEC-024 are each either named with rationale or recorded as an honest gap | Pass (added 2026-09-10) | Six checked line-by-line against SPEC-024's actual DDL/types on `develop`. Five named in Alternatives considered: four (period-status granularity, entry-numbering scope, cost centre as dimension vs. column, entryDate/postingDate mapping) with real rejection rationale; the fifth (attachments) recorded as an honest, unrationalized gap, not a false "considered rejection." The sixth (entry approval/manual-entry workflow) is addressed separately in Out of scope, deferred with rationale (brief hot-spots HS-08/HS-09) rather than left silent |

### Non-Compliant Items

None remaining against AGENTS.md rules. Prior findings from the
`om-spec-writing` review (Currency duplication, missing ACL/`setup.ts`,
missing optimistic locking, unresolved module name, User
Stories/Implementation Plan mismatch, untestable `normalBalance` test,
shallow compliance report, missing API Contracts section) are addressed
above. Two additional issues surfaced and were fixed during the
2026-09-07 re-verification, both caught before this report was
re-run: an earlier draft of `LedgerAccountGroup` described it as not
tenant/org scoped (violates `AGENTS.md` § Never — see Changelog), and
`JournalEntryLine` was missing its own `organizationId`/`tenantId`
(found against the `sales.SalesInvoiceLine` precedent — see
Changelog). A same-day independent, fresh-context review — not primed
with any of this document's own conclusions, cross-referencing the
real `AGENTS.md` and source files rather than trusting this document's
self-report — found four more, all now fixed (see Compliance Matrix,
Changelog): missing `openApi` compliance, undesigned `periodId`/
`accountId` API filters, the dangling `sales-invoice-gl-posting.md`
cross-reference (across this file and two sibling specs), and the
missing `deletedAt` column. That same independent review also re-ran
the checklist's scope-cohesion check against the *current* scope and
returned SPLIT, not COHESIVE — not an AGENTS.md rule violation, so it
isn't listed here as non-compliant; it was escalated per the
checklist's own instruction and resolved the same day by explicit
stakeholder decision to keep this document as one spec (see Design
decisions, Changelog).

### Verdict

**Ready for maintainer review.** The module id is decided (`ledger`);
every finding from every review round to date — including a same-day
independent, fresh-context pass that cross-referenced the real
`AGENTS.md`/source files rather than trusting this document's own
prior self-report — is resolved and re-verified against the current
document: `acl.ts`/`setup.ts` are concrete deliverables (Architecture
→ Access Control / Module Setup, Implementation Plan step 2),
`FiscalPeriod`/`LedgerAccount`/`LedgerAccountType`/`LedgerAccountGroup`/
`JournalEntryLine` all carry correct tenant/org scoping and now a
consistent `deletedAt` soft-delete story, `updateLedgerAccountType` and
`updateLedgerAccount` both make their respective immutability
invariants (`normalBalance`/`accountGroupId`, `accountTypeId`) real,
`currencyId` is an FK-id to the existing `currencies` module with no
duplicate `Currency` entity, `ledger.journal_entry.posted` gives
downstream modules a compliant way to react to postings without
`ledger` importing or resolving them, every API route — including the
previously-missing `api/openapi.ts` — documents its contract, the
`journal-entries` list's `periodId`/`accountId` filters now match the
real data model instead of implying nonexistent columns, and the
`sales-invoice-gl-posting.md` cross-references across this document
and two sibling specs now accurately describe it as planned rather
than existing.

An independent, fresh-context re-run of the checklist's scope-cohesion
check (item 1.2) returned SPLIT, not COHESIVE, for the current scope —
arguing fiscal-period locking is separable from posting (this
document's own 2026-09-01/2026-09-03 changelog shows posting shipped,
worked, and was reviewed with `FiscalPeriod` entirely absent, restored
only on an unrelated stakeholder correction). Per the checklist, this
was escalated rather than silently resolved by rewriting the document;
it was then explicitly decided (2026-09-07) to keep `FiscalPeriod` in
this document rather than split it out — see Design decisions for the
full reasoning on both sides. `LedgerAccountGroup`'s jurisdiction-
selection mechanism (which jurisdiction a given organization seeds)
remains explicitly out of scope for Phase 1 (hardcoded to `PL`) and
deferred by design, not an oversight — see Design decisions. Downstream
specs that consume this module (Posting Rules Engine, in particular)
carry their own, separate open design items; those do not block this
document.

## Changelog

- 2026-12-26 — #14395 preserves posted currency codes and precision for reversal and limits conversion tolerance to foreign-currency lines.

### 2026-08-18

- Initial specification.

### 2026-08-27

- Reviewed via `om-spec-writing` (review mode); addressed all findings:
  removed the duplicate `Currency` entity in favor of an FK-id to the
  existing `currencies` module; added `acl.ts`/`setup.ts`; added
  `updated_at`/optimistic locking to the three editable entities; moved
  module naming to a formal `Open Questions` block (Q1, blocking); added
  backend pages + API routes for accounts/account types/fiscal periods;
  added `updateLedgerAccountType` so the `normalBalance`-immutability
  test is real; expanded the Compliance Matrix; added a dedicated API
  Contracts section.
- Briefly added, then split back out: Accounts Receivable / `sales`
  invoice posting was drafted directly into this spec at stakeholder
  request, then moved to its own dependent spec,
  `.ai/specs/2026-08-18-sales-invoice-gl-posting.md`, for independent
  review — per the same scope-cohesion split the `om-spec-writing`
  review verified for this spec (the posting engine is independently
  deployable without the `sales` integration). AR is back in Out of
  scope, pointing at the dependent spec.
- Resolved Q1: module id is `ledger`.

### 2026-09-01

- Scope reduction per stakeholder direction (@lchrusciel, PR #5663,
  official GitHub suggestion): Phase 1 now covers Chart of Accounts +
  Journal Entries only. Removed `FiscalPeriod` (entity, `isLocked`,
  lock/unlock commands, routes, backend page, ACL features, optimistic
  locking on the entity) and `getAccountBalance`/balance calculation
  (query, HTTP route, backend surfacing) everywhere in this spec —
  Overview, Proposed Solution, Design Decisions, Architecture,
  Access Control, Commands, Queries/API, Backend Pages, API Contracts,
  User Stories, Implementation Plan, File Manifest, Testing Strategy,
  Risks, and the Compliance Matrix. Dropped `CLOSING` from the
  `JournalEntry.type` enum (`NORMAL`/`OPENING`/`REVERSAL` only in this
  phase) since it was defined solely in terms of fiscal-period closing.
  Both fiscal periods and balance calculation move to Out of scope as
  an explicit, stakeholder-directed reduction — not a technical
  obstacle — so Chart of Accounts + Journal Entries can be verified
  against the real requirements of Poland's Accounting Act (Ustawa o
  rachunkowości) before period-locking semantics are layered on top.
  `JournalEntry.currencyId`/`exchangeRate`/`referenceType`/
  `referenceId`, `acl.ts`/`setup.ts`, optimistic locking on
  `LedgerAccount`/`LedgerAccountType`, and reversal are unchanged.
- Checked this spec against art. 9–25 Ustawy o rachunkowości (the
  Polish Accounting Act) and made two decided, no-further-discussion
  updates: added `JournalEntry.sequenceNumber` — a per-organization,
  atomically-allocated sequential integer required by art. 14 ust. 2
  ("kolejne numerowanie" with "sumy liczone w sposób ciągły"), which a
  UUID alone can't satisfy (Design decisions, Architecture → Entities
  / Migration, Implementation Plan, File Manifest, Testing Strategy,
  API Contracts, Data Models); and documented, without changing scope
  or code, that art. 25 ust. 2's rule tying mandatory reversal to a
  closed period is currently moot (no `FiscalPeriod` this phase) but
  must be designed for when `FiscalPeriod` returns (note appended to
  the "Corrections are reversals, not undo" decision). Also added
  subsidiary ledgers (księgi pomocnicze, art. 13 ust. 1 pkt 3 / art.
  16) to Out of scope as a natural AP/AR-module concern, not a gap in
  this engine. No business scope change beyond the `sequenceNumber`
  field — this is a technical legal-compliance fix, decided without
  further stakeholder discussion.
- Follow-up correction: an `om-spec-writing` review flagged that
  `journal_entry_sequence` was keyed by `tenant_id` alone, which would
  pool journal numbering across every `Organization` under a tenant —
  risky if an `Organization` is a distinct legal entity under the
  Accounting Act, each with its own art. 14 ust. 2 obligation. Rescoped
  the counter table, `sequenceNumber`'s uniqueness, and the Design
  Decision to `(tenant_id, organization_id)`, matching this repo's
  convention (e.g. `customers`) that `Organization` is where
  independent business data lives, not a mere subdivision.

### 2026-09-03

- Restored Fiscal Period (locking) to scope: @lchrusciel reversed the
  earlier decision to cut it (@lchrusciel: "To chyba powinniśmy jednak
  go dodać. Mój błąd") after checking the removal against the Event
  Storming brief, which lists accounting periods ("okresy obrachunkowe")
  as in scope for the GL. Balance calculation stays out of scope,
  unchanged — the brief does not list it as required. Restored the
  `FiscalPeriod` entity (`startDate`, `endDate`, `isLocked`,
  `updatedAt`), the `ledger.periods.view` / `ledger.periods.manage` ACL
  features (back to six features), `employee` read access to periods in
  `setup.ts`, the `createFiscalPeriod` / `lockFiscalPeriod` /
  `unlockFiscalPeriod` commands, the `isLocked` check in
  `postJournalEntry` (rejects a post into a locked period before any
  write), `api/fiscal-periods/route.ts` + the lock/unlock custom
  routes, the `backend/ledger/fiscal-periods/page.tsx` page with a
  guarded lock/unlock row action, the "Fiscal period closing is a lock
  flag plus an entry type" design decision, and `CLOSING` in the
  `JournalEntry.type` enum (`NORMAL`/`OPENING`/`CLOSING`/`REVERSAL`) —
  updated across Overview, Proposed Solution, Design Decisions,
  Architecture, Access Control, Module Setup, Commands, Queries/API,
  Backend Pages, API Contracts, Data Models, User Stories,
  Implementation Plan, File Manifest, Testing Strategy, Risks, and the
  Compliance Report. The `Out of scope` "Fiscal periods (locking)"
  bullet is removed; "Automated period-closing entry generation" is
  reworded to distinguish the `CLOSING` entry type (in scope — posted
  by hand or a script) from an automated closing-entry generator (still
  out of scope).
- Two consistency decisions that follow from Fiscal Period being back
  in scope, decided without further discussion:
  - `JournalEntry.sequenceNumber` **stays scoped per organization, not
    per fiscal year**. Extending numbering to reset/partition per
    fiscal year is a separate, unrequested scope change;
    per-organization already satisfies art. 14 ust. 2 (continuous,
    consecutive numbering) and can be narrowed to per-period later
    without invalidating or renumbering existing entries. Replaces the
    now-false "FiscalPeriod is out of scope so a per-period sequence
    isn't buildable yet" note.
  - The art. 25 ust. 2 note is no longer a hypothetical "forward-
    looking" one. Decided policy: **always a reversal, never a direct
    edit, regardless of the covering period's lock state** — stricter
    than art. 25 ust. 2 requires pre-closure (which permits a direct
    correction before the period is locked), but lawful, and it keeps
    the single invariant "`JournalEntry` is always immutable" instead
    of a period-state-dependent edit path. The rejected conditional
    pre-closure edit path is now a bullet in Alternatives considered.


### 2026-09-06

- Added `LedgerAccount.parentAccountId` (nullable, self-reference).
  Resolves the "Rozróżnienie syntetyka/analityka jako osobny wymiar
  raportowania" (HS-11) item from the Event Storming comparison. Split
  the concern in two: `parentAccountId` models the static,
  single-dimension Chart-of-Accounts hierarchy (synthetic → analytic,
  e.g. `130` → `130-1 mBank`) and ships now, structural only, on the
  same empty-table-is-cheaper-than-later logic already used for
  `parentAccountTypeId`. The contextual, multi-dimensional tagging
  (kontrahent/MPK/rachunek bankowy/środek trwały/waluta) is a
  different mechanism (`journal_entry_line_dimensions`), added to Out
  of scope, and ships later together with the posting-rules/konto 490
  engine. Updated Design decisions, Architecture → Entities, Data
  Models, Implementation Plan, File Manifest, and Out of scope.


### 2026-09-06 (cont.)

- Clarified the "Multi-currency FX revaluation and reporting"
  Out-of-scope bullet (HS: różnice kursowe, Event Storming Sekcja 04):
  distinguishes transactional exchange-rate differences (already
  buildable via `currencyId`/`exchangeRate`, no scope change) from
  period-end balance revaluation (genuinely out of scope, future
  Multi-Currency spec).
- Resolved the posting-rules/konto 490 open item (HS-06): stays out
  of #5663 as its own future spec (single-capability test — #5663
  works standalone without it; it cannot work without #5663), but is
  a hard prerequisite for Accounts Payable's *production* completeness
  once AP ships, not for #5663 itself. Justification: the Event
  Storming "Spójność P&L" rule (Sekcja 05 — both the 4xx and 5xx P&L
  variants must return the same net result) requires the 4→5
  reclassification engine whenever costs are recorded in zespół 4,
  which AP will do. Sequenced immediately after AP, not blocking AP's
  own build.


### 2026-09-07

- Added `JournalEntryLine.contractorSnapshot` (nullable `json`), a
  point-in-time audit copy of the counterparty's name/NIP/bank
  account/verification status at posting time. Resolved while
  designing `.ai/specs/2026-09-06-contractor-registry.md` (new spec,
  identified as a missing dependency of Accounts Payable's "Kontrahent
  jest współdzieloną encją" decision). Avoids an audit gap between AP
  shipping and the posting-rules/`journal_entry_line_dimensions` engine
  being built later; the Out-of-scope bullet for that table now notes
  the two are distinct, complementary mechanisms. Updated Design
  decisions, Architecture → Entities, Data Models, Implementation
  Plan, File Manifest, and Out of scope.
- Flagged and closed a compliance gap introduced by the field above:
  it carries the same PII (name/NIP/bank account) as the `Contractor`
  entity in `.ai/specs/2026-09-06-contractor-registry.md`, so it needs
  its own `encryption.ts` declaration in the `ledger` module, following
  the existing whole-json-column precedent
  (`messages:message.action_data`/`action_result`). Added to Design
  decisions, File Manifest, and the Compliance Matrix.
- Added `LedgerAccountGroup` (new entity) and `LedgerAccountType.
  accountGroupId` (nullable FK, immutable once posted). Resolved while
  reviewing Posting Rules Engine's need to detect "zespół 4" postings
  in real time: parsing a `slug`/account-number convention doesn't
  generalize past Poland (SKR03, PCG, US GAAP use different schemes),
  and the platform brief calls for Poland now, other jurisdictions
  (USA, others) later as plugins. `LedgerAccountGroup` is system
  reference data seeded per jurisdiction, not tenant-authored — Phase
  1 seeds only `PL` (zespoły 0–8). Updated Design decisions,
  Architecture → Entities, Data Models, Commands, Testing Strategy,
  and File Manifest. Also updated
  `.ai/specs/2026-09-06-posting-rules-engine.md`'s open item to point
  at this new field instead of an undesigned slug convention.
- Corrected `LedgerAccountGroup`'s scoping: an earlier draft of this
  decision described it as "not tenant/org scoped" (a single table
  shared across tenants) — this violates core `AGENTS.md` § Never
  ("Never expose cross-tenant data or omit tenant/organization
  scoping") and mischaracterized the `currencies` module precedent it
  cited (`Currency` is itself tenant/org scoped, seeded per
  tenant/organization via `setup.ts` → `seedDefaults`). Fixed:
  `LedgerAccountGroup` is now tenant/org scoped like every other
  entity in this module, seeded via the same `seedDefaults` mechanism.
  Also flagged and explicitly deferred a new gap this exposed: no
  mechanism exists anywhere in the system to select a tenant's/
  organization's accounting jurisdiction (`directory.Tenant`/
  `Organization` carry no country/locale field) — Phase 1 hardcodes
  `jurisdiction: 'PL'` for every organization; solving jurisdiction
  selection is deferred to when USA/other-jurisdiction support is
  actually built, and will likely require a new field on
  `directory.Organization` (a shared core entity `ledger` doesn't
  own). Updated Design decisions, Architecture → Entities, Data
  Models, Module Setup, File Manifest, and the Compliance Matrix.
- Added `events.ts` declaring `ledger.journal_entry.posted` (ephemeral),
  emitted by `postJournalEntry` after commit. Resolved while reviewing
  Posting Rules Engine's implementation plan: nothing in this spec
  declared any event, yet a downstream module reacting to every
  posting is only possible through the platform's mandatory
  event/subscriber mechanism (`packages/events/AGENTS.md` — direct
  cross-module calls are forbidden in both directions). `ledger`
  itself gains no dependency on any consumer — it just declares a
  domain-lifecycle event about its own entity, the same shape as
  every other module's `events.ts`. Updated Commands and added a new
  Architecture → Events subsection, plus File Manifest.
- Added `JournalEntryLine.organizationId`/`tenantId` (own scope
  columns). Found while reviewing whether the Final Compliance Report
  was still accurate: the tenant/org-scoping compliance row listed
  every entity except `JournalEntryLine`, which relied only on a join
  through `journalEntryId`. Checked against `sales.SalesInvoiceLine` —
  the same "line under a parent document" shape — which carries its
  own `organization_id`/`tenant_id` despite also having a parent FK;
  `JournalEntryLine` now matches that established convention. Updated
  Design decisions, Architecture → Entities, Data Models, and the
  Compliance Matrix.
- Added an `accountTypeId`-immutability guard to `updateLedgerAccount`,
  mirroring the existing `normalBalance`/`accountGroupId` guard on
  `updateLedgerAccountType`. Found while reviewing `LedgerAccount`:
  `normalBalance`/`accountGroupId` live on the type, not the account
  or `JournalEntryLine`, so reassigning an account's type after it has
  posted history would silently reinterpret its past entries. Updated
  Design decisions, Architecture → Entities, Data Models, Commands,
  Testing Strategy, and File Manifest.

### 2026-09-07 (cont. — independent review round)

- Fixed two remaining stale spots caught during a careful, adversarial
  self-re-read of the whole document (no subagent involved yet): the
  "Tenant & data isolation" list under Risks & Impact Review still
  named only `FiscalPeriod`/`LedgerAccount`/`JournalEntry`, omitting
  `LedgerAccountType`/`LedgerAccountGroup`/`JournalEntryLine`; and the
  "AGENTS.md Files Reviewed" list omitted `packages/events/AGENTS.md`
  despite the Compliance Matrix already citing it. Both corrected.
- Ran a genuinely independent, fresh-context review (no prior framing,
  cross-referencing the real `AGENTS.md` files and source on disk
  rather than trusting this document's own self-report) against the
  full `om-spec-writing` checklist and compliance-review process. It
  found, and this round fixes:
  - Missing `openApi` export compliance (`packages/core/AGENTS.md` →
    API Routes, a hard MUST, satisfied everywhere else in the repo).
    Added `api/openapi.ts` (File Manifest, Implementation Plan step 7,
    Queries / API, Compliance Matrix).
  - An undesigned `periodId` filter on `GET /api/ledger/journal-entries`
    with no backing `JournalEntry` column, and the same latent gap on
    `accountId` (which actually lives on `JournalEntryLine`). Both now
    documented as resolving via `FiscalPeriod.startDate`/`endDate` and
    a `JournalEntryLine.accountId` join respectively, with supporting
    indexes named in Migration. Updated API Contracts, Queries / API,
    Data Models, Migration, Testing Strategy, Internal Consistency
    Check.
  - A dangling cross-reference: `.ai/specs/2026-08-18-sales-invoice-gl-posting.md`
    was cited as an existing dependent spec in 5 places in this
    document (TLDR, Design decisions, Risks, Out of scope ×2) and in
    `2026-09-06-contractor-registry.md` and
    `2026-08-18-general-ledger-implementation-guide.md` — the file does
    not exist anywhere in the repo. All 7 references corrected to state
    it is planned, not yet drafted.
  - A missing `deletedAt` column on `FiscalPeriod`/`LedgerAccount`/
    `LedgerAccountType`, despite the "no hard delete once posted"
    language implying a delete path exists pre-posting and
    `packages/core/AGENTS.md`'s standard column contract listing
    `deleted_at` for soft delete. Added to Design decisions,
    Architecture → Entities, Data Models, Queries / API, Testing
    Strategy, Compliance Matrix.
  - A citation error: the `contractorSnapshot` precedent was attributed
    to `messages.Message.entity_snapshot`; the column actually lives on
    `messages.MessageObject`. Corrected.
  - `packages/ui/AGENTS.md` was missing from AGENTS.md Files Reviewed
    despite this module's reliance on `CrudForm`/`DataTable`/
    `useGuardedMutation`. Added, with a new Compliance Matrix row.
- The same independent review also flagged, as a process gap rather
  than an AGENTS.md violation, that the Internal Consistency Check's
  "Scope cohesion: Pass" row had never actually been re-verified
  against the current (post-2026-09-01/09-03) scope — it inherited a
  verdict from the original five-piece scope by logical argument
  instead. A dedicated fresh-context subagent was then run against the
  *current* scope specifically, and returned **SPLIT**: fiscal-period
  locking is separable from posting, per this document's own
  2026-09-01 (removed) → 2026-09-03 (restored on stakeholder
  correction, not technical necessity) history. Per the checklist, a
  SPLIT verdict is escalated to the maintainer, not silently resolved —
  added as **Q2** in a new Open Questions section; Internal Consistency
  Check, Non-Compliant Items, and Verdict updated to reflect that this
  one item is not resolved by this document on its own authority.

### 2026-09-07 (cont. — Q2 resolved)

- Resolved the scope-cohesion SPLIT finding from the independent
  review round above: decided to keep `FiscalPeriod` (fiscal-period
  locking) in this document rather than extract it into its own
  dependent spec, despite the fresh-context subagent's SPLIT verdict
  being evidentially accurate (this document's own 2026-09-01 removal
  / 2026-09-03 restoration genuinely shows the two are separable).
  Reasoning: unlike the AR/`sales` integration already split out on
  the same grounds, fiscal-period locking is a core, load-bearing
  accounting control for this module under Poland's Ustawa o
  rachunkowości, not an optional cross-module integration — splitting
  it would ship a materially weaker MVP than what's already been
  reviewed and stakeholder-approved twice. Folded the full argument
  (both for SPLIT and for keeping it COHESIVE) into a new Design
  Decision instead of leaving it as a standalone `Open Questions`
  section, matching how Q1 was retired once resolved. Updated Design
  decisions, Internal Consistency Check, Non-Compliant Items, and
  Verdict; removed the temporary `## Open Questions` section.

### 2026-09-08 (cont. — control-account / subsidiary-ledger
cross-check)

Two corrections to the Out of Scope section, prompted by a maintainer
question about the accounting archetype for contractor account/
bank-detail changes, resolved by cross-checking `2026-09-06-accounts-
payable.md` and `2026-09-06-journal-entry-line-dimension.md` once both
existed:
- "Subsidiary ledgers" bullet: added a note confirming this was
  realized as predicted, in `accounts_payable`
  (`liabilityAccountId` + `VendorInvoice.vendorId`).
- "Multi-dimensional posting tags" bullet: this document originally
  listed kontrahent as a candidate `journal_entry_line_dimensions`
  type. `2026-09-06-journal-entry-line-dimension.md`, once drafted,
  deliberately excluded the counterparty from that table (handled by
  `contractorSnapshot` instead). Corrected the list and the
  co-occurrence example here to match what was actually built, and
  fixed the stale "per-MPK/per-kontrahent summaries" phrase to
  "per-MPK summaries".

No architectural change — both documents' actual designs already
implement the standard control-account / subsidiary-ledger pattern;
this only fixes this document's own text to stop describing a
kontrahent dimension row that was never built.

### 2026-09-08 (cont. — documented the planned `parentAccountId`
guard)

A maintainer's Slack message described `130-1 mBank` as "faktycznie
nieedytowalne" (actually non-editable) — true in intent but not yet
true in this spec: `parentAccountId` has no mutability guard today,
deliberately, since nothing in Phase 1 reads or aggregates over the
Chart-of-Accounts hierarchy yet. Added a Design Decision making the
deferral explicit: when a future consumer (Bank Management / Fixed
Assets) starts reading `parentAccountId`, `updateLedgerAccount` should
gain the same *class* of guard already specified for `accountTypeId`
— but, unlike a first draft of this entry, the exact trigger condition
is left explicitly open rather than prescribed. `accountTypeId`'s
guard only checks for posted entries; whether `parentAccountId`'s
guard also needs to account for existing child accounts (re-parenting
a subtree vs. a leaf) is a real open design question, not settled
here. Not implemented now — adding an active guard for a field
nothing reads would itself be speculative scope per the review
checklist's anti-pattern check. This turns a silent gap into an
intentional, documented one, without overstating how much of the
eventual mechanism is actually decided.

### 2026-09-09 (documented the `OPENING` entry type)

While cross-referencing this document for
`2026-09-09-general-ledger-account-balances.md` (Phase 2, ZSiO), found
that `JournalEntry.type`'s `OPENING` value — present in the enum since
the very first draft (Architecture → Entities, API Contracts) — had
never been explained anywhere else in this document, unlike its three
siblings: `NORMAL` (the implicit default), `CLOSING` ("Fiscal period
closing is a lock flag plus an entry type"), and `REVERSAL`
("Corrections are reversals, not undo"). A real gap, not a stylistic
one: nothing here said who posts an `OPENING` entry, what it
represents, or whether `postJournalEntry` treats it specially. Fixed:
- Added a Design Decision, "Opening balances are the same mechanism as
  closing, run in reverse" — an `OPENING` entry establishes an
  account's beginning-of-year (or ledger-go-live) balance, posted
  manually or by a script against permanent accounts only (nominal
  accounts start the year at zero once `CLOSING` has run), with
  `postJournalEntry` applying no special-casing to it (same balance
  check, same locked-period rejection, same `sequenceNumber`
  allocation as any other entry).
- Extended the Out of scope "Automated period-closing entry
  generation" bullet to cover both `CLOSING` and `OPENING`
  generators symmetrically — renamed it "Automated period-closing and
  period-opening entry generation."
- Added a Proposed Solution cross-reference (point 3) and a Testing
  Strategy assertion that an `OPENING` entry posts exactly like a
  `NORMAL` one.
- Added an Internal Consistency Check row recording the gap and its
  fix.
No architectural or scope change — this document already assumed
`OPENING` entries exist (the enum has carried the value from the
start); this only makes the assumption explicit instead of leaving the
`2026-09-09` ZSiO spec's readers to infer it.

### 2026-09-10 (review response — statutory entry-content fields, SPEC-024/#2585 cross-references, Invariants)

A collaborator's discovery-pass review (matgren, on this PR) checked
this document against art. 9–25 UoR directly (not from a section-title
skim — full text read) and against SPEC-024's actual type definitions,
and raised six points. All six were independently re-verified against
the same primary sources (the UoR excerpt available in this repo's
working materials, and `SPEC-024-2026-02-11-financial-module.md` on
`develop`) before acting on any of them — every citation held up.
Resolved:

- **Art. 23 ust. 2 (statutory entry-content fields).** `JournalEntry`
  had `postedAt`/`description` but nothing for the entry's other three
  required elements: the business-operation date, and the source
  document's type/number/date. Added `operationDate` (required),
  `documentType`/`documentNumber`/`documentDate` (nullable in this
  phase — no Phase 1 caller produces a source document yet), on the
  same "cheap while the table is empty" logic this document already
  used for `referenceType`/`referenceId` and `parentAccountTypeId`/
  `parentAccountId`. Distinct from `referenceType`/`referenceId`: those
  point at an internal record, these carry the auditor-legible source
  document itself. Threaded through Design decisions, Architecture →
  Entities/Commands, Data Models, API Contracts, Testing Strategy,
  Implementation Plan. `2026-09-06-accounts-payable.md`'s
  `postVendorInvoice` — already calling `postJournalEntry` today — is
  the intended first populator (`operationDate` from
  `VendorInvoice.invoiceDate`, `documentType` from the dowód category,
  `documentNumber` from `VendorInvoice.invoiceNumber`); tracked as a
  follow-up edit to that document, not silently left to whoever writes
  the code.
- **Relationship to #2585 and to SPEC-024.** Neither was previously
  named anywhere in this document, so a reader had no way to tell
  whether #2585's July 2026 scoping decision was superseded or simply
  never revisited. Re-read against the actual decision text: #2585
  asked for two things — the financial module built in core, and KSeF
  kept as a separate, phased official module. Checked this document's
  own Out of scope: "Country-specific tax/compliance plugins" is a
  generic exclusion, not a KSeF-specific one, but KSeF falls squarely
  under it as one such plugin. The current eight-spec family (see
  `2026-09-08-financial-module-knowledge-base.md`, §1) is the execution
  of the first half; the second half was already being honored, just
  never cross-referenced. Added a paragraph to Overview stating this
  explicitly rather than leaving it inferable.
- **SPEC-024 divergences named explicitly.** Six real differences
  between this engine and SPEC-024's GL sketch, verified line-by-line
  against SPEC-024's actual DDL/type definitions
  (`PeriodStatus`, `entry_number ... Sequential within fiscal period`,
  `CostCenterId` on `JournalLine`, "Attachment support," `entry_date`/
  `posting_date`, `EntryStatus`). Five now have their rejection (or, for
  attachments, an honest "not addressed, no rationale exists")
  recorded in Alternatives considered / Out of scope, cross-referenced
  to SPEC-024 by name: period-status granularity, entry-numbering
  scope, cost centre as a dimension vs. a column, the `entryDate`/
  `postingDate` mapping (resolved by `operationDate` above), and
  attachments (recorded as a genuine, unaddressed gap — not a claimed
  rejection). The sixth, entry approval/workflow, is addressed
  separately below.
- **Entry approval / manual-entry workflow.** Confirmed this is a real
  product-policy question, not a schema afterthought — and confirmed
  it isn't an oversight either: the Event Storming brief already
  flagged the underlying "bufor" (draft-before-posting) concept as
  HS-08/HS-09 and listed it under its own "new relative to current
  scope — for a later phase" section when it was compared against this
  PR. Quoted verbatim in Out of scope, next to a written argument for
  why Phase 1's lack of a manual entry-creation UI makes an approval
  gate premature now (nothing to attach it to yet) without deciding the
  longer-term question.
- **Event Storming brief citations made independently checkable.** The
  brief itself isn't committed to this repo (deliberately — it's
  working research material, not a spec), so a reviewer couldn't verify
  "HS-06," "HS-11," "Sekcja 04/05," or "not listed as required by the
  Event Storming brief" against anything. Rather than committing the
  whole document, quoted the specific referenced text inline at each
  citation point instead: the ZSiO/Bilans/P&L reporting requirements
  (Out of scope, "Balance calculation") and the HS-08/HS-09 hot-spot
  text (Out of scope, entry-approval bullet above) are now verbatim
  quotes with their section/ID, not bare references.
- **Invariants section.** Added, after User Stories — the properties
  that must always hold (balance, immutability, gapless numbering,
  locked-period rejection, reversal traceability, type/account-type
  immutability, statutory entry-content, single-sided lines), several
  of which were previously only implicit across scattered Design
  decisions. Gives Testing Strategy and future reviewers one place to
  check against instead of reconstructing them from prose.

No change to any already-settled design decision — this is closing
gaps the review surfaced, not revisiting prior conclusions.

### 2026-09-10 (cont. — named a future bulk cross-module read gap)

Researching how JPK_KR_PD (Poland's electronic-accounting-books filing)
would work from the `financial-pl` official module's side surfaced a
real gap on this side of the boundary: nothing this engine or #6013
exposes today lets another module read `JournalEntry`/`JournalEntryLine`
in bulk, in-process — every existing read path (the journal-entries
list, #6013's balance/ZSiO routes) is shaped for a UI, one account or
period at a time. AP's existing GL dependency doesn't cover this either;
that's a write-side `commandBus` call, not a read.

Considered and rejected designing the actual service now (as a Phase 3
addition to #6013, since `getZois` would just be a new access path to
logic #6013 already has): rejected because raw `JournalEntry`/
`JournalEntryLine` bulk iteration isn't #6013's scope at all — it's
this document's own entities — and because there is no real consumer
yet to design against (SPEC-010 for JPK_KR_PD, in the `official-modules`
repo, doesn't exist yet). Speculatively designing an interface without
a real consumer is exactly what this document already declined to do
for `soft_closed` period status and for Bilans/P&L; applying the same
standard here. Added a new Out of scope bullet naming the gap and
pointing at both #6013 (for the part that already exists) and the
JPK_KR_PD analysis (for the part that doesn't), instead of a speculative
design.

### 2026-09-10 (cont., again — the read-service gap now has its own draft spec)

Same-day follow-up: decided to actually write the interface named above,
on the reasoning that the interface itself is derivable from what
already shipped (#5663's journal entries, #6013's trial balance) even
though JPK_KR_PD's own field-level requirements still aren't — a
narrower, defensible case than speculatively designing ahead of a real
consumer. Wrote it as its own document,
`2026-09-10-general-ledger-bulk-read-service.md` (`docs/general-ledger-bulk-read-service`,
not #6013 Phase 3 — reasoning for that placement is in that document's
own Alternatives considered, not repeated here). Updated the Out of
scope bullet above to point at it. Not yet reviewed or opened as a PR.

### 2026-09-10 (cont., again — JPK_KR_PD confirmed as a real target)

Internal decision: JPK_KR_PD is now a confirmed target for
`financial-pl` (Commerce Weavers needs it, not a hypothetical future
consumer anymore). Opened the bulk-read-service draft as PR #6038.
Updated the Out of scope bullet's wording accordingly ("needs" instead
of "would need"). No design decision in *this* document changes — the
bulk-read interface's field-level detail still waits on `SPEC-010`'s
own primary-source XSD verification, same as before this decision.

### 2026-09-11 (SPEC-010 first draft now exists)

A first draft of `SPEC-010` (JPK_KR_PD) has been written —
`2026-09-11-jpk-kr-pd-financial-pl.md`, staged temporarily in
`open-mercato`'s own `.ai/specs/` pending its move to `official-modules`,
not yet reviewed, still blocked on `#6038` merging and on its own
primary-source XSD verification pass. Updated the Out of scope bullet's
wording accordingly ("still isn't written" removed). No design decision
in *this* document changes — the bulk-read interface's field-level
detail still waits on `#6038`, same as before this update.

### 2026-09-14 (two corrections found while cross-checking Posting Rules Engine's second review)

- **Claimed ownership of the leaf-postability guard.** An earlier
  draft's Out of scope bullet said this guard "ships together with
  the posting-rules/konto 490 engine in a future spec, not here" —
  read by that spec's own maintainer review as though
  `2026-09-06-posting-rules-engine.md` should implement it. That
  document's Out of scope instead names `ledger.postJournalEntry` —
  this module — as the real owner, since the guard must apply
  uniformly to every poster, not only the zespół 4/5 traffic that
  module handles. Corrected the Out of scope bullet here to claim it
  explicitly; still not implemented in this phase.
- **`reverseJournalEntry` now documented as emitting
  `ledger.journal_entry.posted`.** Found while re-verifying the
  Posting Rules Engine reversal-mirroring design against this
  document's own text: only `postJournalEntry` was ever documented
  as emitting the event (Commands, Events, File Manifest, Testing
  Strategy all silent on `reverseJournalEntry`), yet
  `2026-09-06-posting-rules-engine.md`'s subscriber ("Reversals are
  mirrored, not duplicated", corrected there 2026-09-14) already
  assumes a `REVERSAL` entry's lines reach it through this same
  event. Updated Commands, Events, File Manifest, and Testing
  Strategy to state `reverseJournalEntry` also emits
  `ledger.journal_entry.posted` after commit.

### 2026-09-18 (independent maintainer review — @matgren, PR #5663 — all findings applied)

- **M1 — fiscal-period assignment was keyed on `postedAt`, not
  `operationDate`.** Art. 20 ust. 1 UoR assigns an entry to the
  reporting period the event occurred in, not the period it was typed
  into the system. Fixed: `postJournalEntry`'s lock check and the
  `periodId` list/API filter now key on `operationDate`; `postedAt` is
  now explicitly server-set, never caller-supplied; `postJournalEntry`
  now rejects a post whose `operationDate` is covered by no
  `FiscalPeriod` at all; `createFiscalPeriod` now rejects an overlapping
  range for the same organization (app-layer check, DB exclusion
  constraint deferred — see Out of scope); `reverseJournalEntry` now
  documented as giving the `REVERSAL` its own `operationDate`, never
  the original's. Updated Commands, Queries/API, API Contracts, Data
  Models (index note), Invariants, Testing Strategy, Design decisions
  (new paragraph), and Out of scope.
- **M2 — the `ledger.journal_entry.posted` event had no payload and
  mischaracterized its own durability.** Persistence is a property the
  *subscriber* declares (`metadata.persistent`, per `packages/events/
  AGENTS.md`), not the event — calling the event "ephemeral... not a
  durability guarantee" was a category error, and #6015's
  reversal-mirroring subscriber (a write-side, idempotent consumer)
  needs to know it must subscribe with `persistent: true`. Added the
  payload shape (`journalEntryId`, `sequenceNumber`, `type`,
  `operationDate`, `organizationId`, `tenantId`, `referenceType`/
  `referenceId`, `lines[]`) and the `entity`/`category` fields
  `createModuleEvents` requires (`entity: 'journal_entry'`, `category:
  'lifecycle'` — checked against the real category values other
  modules use, not invented). Updated Events and File Manifest.
- **m1 — the sequence counter was hand-written SQL outside the ORM.**
  `sales.SalesDocumentSequence` and `warranty_claims.WarrantyClaimSequence`
  are the identical counter shape, modeled as ordinary entities and
  allocated the same `ON CONFLICT` way. Modeled `JournalEntrySequence`
  as an entity to match; the migration table is now ORM-generated, not
  hand-written. Also corrected the overstated "consistent with how
  this repo already mixes generated and raw SQL" claim — no migration
  in this repo today creates a function or constraint trigger, this is
  a first — and noted `postJournalEntry` must translate the trigger's
  generic Postgres error into a readable application error. Updated
  Entities, Design decisions, Migration.
- **m2 — two stale "already implemented" claims.** "Zero matches" for
  `ledger`/`journal`/`accounting` in `packages/core/src` was literally
  false (two unrelated hits: `sales`'s payment-ledger deprecation shim,
  `query_index`'s `batch-write-accounting.test.ts`) though the
  substantive point holds; corrected to say so precisely rather than
  claim zero. "Accounts Payable's `postVendorInvoice`, already posting
  today" and "the way AP already consumes this engine's write side
  through `commandBus`" both described PR #5962 (changes requested,
  unmerged) as running code; corrected both to name it as a planned,
  not-yet-merged consumer. Updated Problem Statement, Design decisions,
  Out of scope.
- **m3 — `.ai/specs/README.md`'s Pending Specifications table was
  broken.** Two blank lines after this document's two rows ended the
  table early, so the next row ("Deal Status `lost` Spelling") rendered
  as plain text. Removed the blank lines.
- **m4 — File Manifest omitted files this repo requires.** Added
  `data/validators.ts` (root `AGENTS.md`: zod validators live there,
  not inline in commands), `i18n/<locale>.json` for the four backend
  pages (never hard-code user-facing strings), and `page.meta.ts` for
  each backend page (sidebar registration — the same convention
  `resources/backend/resources/resource-types/page.meta.ts` already
  uses; no earlier draft registered these pages in any sidebar).
- **m5 — unstated delete/structure edge cases.** Soft-deleting a
  `LedgerAccountType`/`LedgerAccount` that still has children
  (`parentAccountTypeId`/`parentAccountId` pointing at it) was
  unspecified; now blocked, same as the posted-entries guard. Also
  corrected an inaccurate claim: the "at least two lines" half of the
  `JournalEntry` invariant is application-layer only —
  `journal_entry_line_balanced` is a `FOR EACH ROW` trigger on
  `journal_entry_line` and never fires at all for a header inserted
  with zero lines, so only the balance half (`SUM(debit) =
  SUM(credit)`) has a database backstop. Updated Data Models,
  Testing Strategy.

### 2026-09-23 (closing @matgren's remaining inherited-feedback items)

- Resolved the outdated @lchrusciel review thread ("focus on CoA and
  Journal entries only") on GitHub — no content change needed, per
  @matgren's note that it was superseded by the 2026-09-03 stakeholder
  reversal already recorded in the changelog.
- Checked the fiscal-year and chart-of-accounts design against a real
  Polish accounting-policy template, closing @lchrusciel's second
  review link, which an independent review had flagged as never
  addressed. See Design decisions (new paragraph, after the
  `jurisdiction: 'PL'` decision).
- Fixed a stale Compliance Matrix row: the `packages/events/AGENTS.md`
  row still said `ledger.journal_entry.posted` was "(ephemeral)" —
  the Final Compliance Report table was last touched 2026-09-10, before
  the 2026-09-18 M2 fix corrected that language everywhere else in the
  document. Synced the row to match Architecture → Events.

### 2026-10-09 (review — @adeptofvoltron, PR #5663)

- **M1.** Posting and reversal have no caller in Phase 1, and the spec
  now says so everywhere instead of promising an accountant-facing
  flow: User Story 4 is reworded to a script or integration calling
  `reverseJournalEntry`, the "posted manually" wording for `OPENING`/
  `CLOSING` is replaced, and manual QA uses a dev script. A new
  paragraph under Commands states who authorizes in-process callers
  and that `ledger.entries.post` is declared for the future route, not
  enforced inside `ledger` today. A reverse route, row action and manual
  entry form are deferred with the entry-creation workflow (Out of
  scope).
- **m1.** Added the concurrency story for the lock-vs-post race
  (`for share` / `for update` on the period), overlapping periods
  (advisory lock in `createFiscalPeriod`) and double reversal (partial
  unique index), with tests; corrected the Out-of-scope sentence that
  called the app-layer overlap check sufficient.
- **m2.** Page features are one exact feature per page (`view` on
  lists, `manage` on create/edit), not `ledger.*`.
- **m3.** FiscalPeriod data model now says `operationDate`;
  `referenceType`/`referenceId` text acknowledges `reverseJournalEntry`
  as the one writer; the tax bullet no longer says AP "already" posts
  through `ledger`; Implementation Plan and File Manifest list
  `LedgerAccountGroup`, `JournalEntrySequence`, `lib/seeds.ts`, the
  `accountGroupId`/`accountTypeId` guards and the read-only
  `account-groups` route (new API contract).
- A reversal cannot be reversed; a mistaken reversal is corrected by
  posting the original's lines again as a new `NORMAL` entry (one
  sentence under "Corrections are reversals, not undo").
- Implementation guide brought in line with the `operationDate` lock
  design (M2).

### 2026-10-11 (re-review of the implementation, PR #6340 — @wojciechszyjka)

- **m1.** The three concurrency tests this spec lists are not all in the implementation PR. Overlap rejection (sequential and two concurrent creates) is now covered by a Jest suite and integration test `TC-GL-004`. Lock vs. post and concurrent double reversal are recorded as deferred in the Testing Strategy, with the reason (no HTTP caller for posting/reversal in Phase 1; a fake `EntityManager` cannot show that a lock or unique index serializes anything; a real-database Jest suite is a test-infrastructure decision for OM Core).

### 2026-10-12 (UoR citations re-checked against the consolidated text)

Checked against Dz. U. z 2026 r. poz. 522, 640, 644, 1206 (Sejm print of
2026-10-08), supplied as a PDF from eli.gov.pl. Art. 9, 14 ust. 2, 16 ust. 1, 18,
20 ust. 1 and ust. 2 pkt 1, 23 ust. 2 hold. Corrected:

- **Art. 25 ust. 2.** The 2026-09-03 and 2026-09-10 entries (and the Design
  decision) said a direct correction is permitted before a period is closed, so
  "always a reversal" was stricter than the Act. For books kept by computer, ust.
  2 allows only the correcting-entry method at all times. "Always a reversal" is
  therefore required, and the rejected pre-closure edit path would be unlawful.
  The Design decision and the Alternatives bullet were rewritten; the older
  changelog entries are left as history. No change to code or behaviour.
- **`documentType`.** Art. 20 ust. 2–3 lists seven kinds of document; the list
  here had six. Added `settlement` ("rozliczeniowe", pkt 4 of ust. 3). The column
  is free text in code, so there is no code change.
- **Subsidiary ledgers.** The per-counterparty basis is art. 17 ust. 1 pkt 2
  (settlements with counterparties), in addition to art. 13 ust. 1 pkt 3 and art.
  16 ust. 1. Art. 13 only lists księgi pomocnicze; art. 16 ust. 1 requires them to
  detail and be reconciled with the general ledger. Wording of the five elements
  of art. 23 ust. 2 made exact.
- **Art. 14 ust. 4 — decided and added: `JournalEntry.postedBy`.** For
  computer-kept books an entry must carry an automatically assigned journal
  position number (`sequenceNumber`, done) **and** data identifying the person
  responsible for the content of the entry. `JournalEntry` had no such field; the
  actor was only in the command audit log, linked by `resourceId`. Decision
  (the team, 2026-10-12): the data belongs on the entry, so a nullable `postedBy`
  column (the session's `auth.sub`, set by the command, never by the caller) is
  added in #6340 with a migration, the list DTO and a unit test; see Design
  decisions. Also worth citing in the design: art. 23 ust. 1 (computer
  books: procedures against destruction, modification or hiding of an entry,
  which supports immutability of posted entries) and art. 23 ust. 3 (foreign-
  currency operations recorded so that both the Polish and the foreign amount
  can be determined, which supports `amountCurrency`). Not yet reviewed by a
  maintainer.

### 2026-10-12 (cont. — two more statutory grounds cited)

Added art. 23 ust. 1 (protection of entries in computer-kept books, which the
append-only triggers provide) to the "Corrections are reversals, not undo"
decision, and art. 23 ust. 3 (both the Polish and the foreign amount can be
determined) to the multi-currency decision. No change to behaviour, schema or
code. Not yet reviewed by a maintainer.

### 2026-10-12 (PR #6340 review — account numbering, hierarchy, detail)

- Dropped `LedgerAccountType.parentAccountTypeId` and
  `LedgerAccount.parentAccountId`: nothing in this spec reads them. The
  account tree returns with the balances rollup (#6013). Earlier
  changelog entries that introduce or guard these columns are kept as
  history and are superseded by this one.
- Renamed the business key `slug` to `number` on `LedgerAccountType`
  and `LedgerAccount`; the account's display name is `description`.
- Added the PL numbering rule (type: three digits, first digit = group
  code; account: starts with its type's number), enforced in the
  commands (400), and the freeze of type/account numbers once there
  are postings (409), with names staying editable. Renumbering an
  unposted type carries its accounts along.
- `reverseJournalEntry`: the reversal's `operationDate` may not be
  earlier than the original's.
- Journal entry detail: `GET /api/ledger/journal-entries?id=` returns
  the lines with account number and name; new read-only detail page.
  List rows no longer claim a `lines` array.
- Lists and forms: group column/filter on account types, `number —
  name` type picker on accounts, fixed-prefix number fields.
- Updated Design decisions, Architecture → Entities/Commands/Backend
  Pages, API Contracts, Data Models, Implementation Plan, File
  Manifest, Testing Strategy and Risks accordingly.


### 2026-10-13 (PR #5663 review — remaining points)

- **Fiscal period definition.** Stated that a period is any
  non-overlapping date range and added the **Generate 12 months**
  action: `generateFiscalPeriods` (twelve consecutive calendar-month
  periods from a first-of-month date, all or nothing), its route
  `POST /api/ledger/fiscal-periods/generate`, the list-page action and
  a one-field form. Scenarios: any length accepted, overlap rejected,
  twelve consecutive periods created, overlapping span rejected,
  start must be the first of a month.
- **Reversal date.** Added the invariant that a `REVERSAL` is never
  dated before the entry it reverses to the Invariants section (it was
  only in the command description).
- **Document reference.** Stated that `documentType`/`documentNumber`
  become required when the first document-producing caller lands, and
  added BDD scenarios for the stored and the absent reference.
- **Manual entry form.** Named Phase 2 for a minimal form (and the
  route and reversal action it needs), with the reason, instead of
  leaving it unnamed. Phase 2 is the author's decision (2026-10-13), not
  an autonomous default; Phase 1 would need the `postJournalEntry` route
  and `ledger.entries.post` enforcement as well.

### 2026-10-14 (monetary types stated explicitly — cross-check of #7332)

- **Column types for `exchangeRate` and `amountCurrency`.** The Data
  Models section gave a type only for `debit`/`credit`. It now states
  `JournalEntry.exchangeRate` as `numeric(18,8)` (nullable, at most 8
  decimal places) and `JournalEntryLine.amountCurrency` as
  `numeric(19,4)`, which is what the implementation already has. No
  behaviour change; this closes a drift between the spec and the code
  found while checking issue #7332 (monetary values) against the
  financial-module specs.
- **Rate precision is a stated rule, not a rounding rule.** The
  multi-currency paragraph now says a rate with more than 8 decimal
  places is rejected on posting. Where a rate gets rounded before it
  reaches the ledger is still open and is not decided here.

### 2026-10-20 — `contractorSnapshot` keys and encryption wording (aligned with #5955 and #5962)

- **Encryption wording corrected.** The registry encrypts the name and
  NIP on `Contractor` and the account number on `ContractorBankAccount`;
  the earlier sentence put all of it on `Contractor`. The snapshot holds
  only a masked account. No change to `ledger`'s own encryption map.
- **Snapshot keys defined explicitly** (new Design decision): two
  variants, `source: 'vendor_invoice'` (`contractorId`, `name`, `taxId`)
  and `source: 'payment'` (the same plus `bankAccountMasked` and
  `whitelistCheck { status, checkedAt, requestId }`). The status is the
  Biała Lista check result as of posting (the live check the payment
  module holds), not the registry's GUS/VIES status or its UX cache; the
  account is the one paid to. Writers: `postVendorInvoice` and
  `markPaymentBatchSent` (#5962).
- Data Models and the Compliance Matrix row updated. No schema change:
  the column stays a nullable `json`.

### 2026-10-20 (cont. — source of `whitelistCheck`)

- `contractorSnapshot.whitelistCheck` comes from `confirmPaymentBatch`
  or, after AP's same-day re-check (#5962), from `markPaymentBatchSent`.
  Wording only.

### 2026-10-23 (currency, rate and original amount on the line — after the controller's answer)

- **Multi-currency decision rewritten.** The decision "single currency per
  entry in this phase" is replaced. Every `JournalEntryLine` carries its own
  `currencyId`, `exchangeRate` and `amountCurrency`; the entry still balances
  only in the base currency. The header's `currencyId`/`exchangeRate` stay as
  the source document's currency and rate and are the default for a line that
  omits its own, resolved when `postJournalEntry` writes, so a stored line
  never has a null currency or rate.
- **Why.** The design decision of 2026-10-23, taken after consulting a controller,
  confirmed
  that an EUR invoice paid from a USD account may be one entry with lines in
  different currencies, provided currency and rate are line attributes and the
  entry balances in the base currency, and that each bank account is its own
  ledger account while settlement accounts stay in the base currency.
- **Data model.** `JournalEntryLine.currencyId` (not null) and `exchangeRate`
  (`numeric(18,8)`, not null, `1` on a base-currency line); `amountCurrency` is
  now the amount in the line's own currency. `LedgerAccount.currencyId`
  (nullable) is set on bank accounts and is immutable once the account has
  posted lines.
- **New rules.** `amountCurrency × exchangeRate` matches the base amount within
  a tolerance (lines with `amountCurrency = 0` excepted); a line on an account
  with a currency carries that currency. **⚠ NEEDS HUMAN CONFIRMATION:** the
  tolerance (working proposal: half the smallest unit of the base currency).
- **Not decided here.** Whether the header's currency and rate become optional
  once every caller sets them on the lines. Where realized exchange
  differences are booked at settlement: the controller says usually a separate
  entry, while `2026-09-10-cash-bank-management.md` books the gain or loss in the
  payment's own entry. *(Updated 2026-10-26: decided in the sibling specs, not
  here. `2026-09-10-cash-bank-management.md` and
  `2026-09-06-accounts-payable-payments.md` own it and post realized
  differences to two accounts, `realizedFxGainAccountId` and
  `realizedFxLossAccountId` (team decision of 2026-10-26, not yet reviewed by a
  maintainer); the ledger only accepts the lines they post.)*
- **Siblings aligned in the same round.** Journal Entry Line Dimension (currency
  is a line column, not a dimension), Posting Rules Engine (copies currency,
  rate and amount from the source line), Multi-Currency, Cash & Bank
  Management, Default Chart of Accounts, GL account balances. Not yet reviewed
  by a maintainer.

### 2026-10-23 (cont. — tolerance and rounding decided by the team)

- **Tolerance.** Half the smallest unit of the base currency stays, as the
  decision of the team (one rounding of one conversion, art. 106e ust. 11).
  The earlier ⚠ is replaced.
- **Rounding remainder.** Not solved in the ledger: the caller adds an ordinary
  base-currency line on its configured `roundingAccountId` (AP, SIGLP). No
  exemption beyond `amountCurrency = 0` on exchange-difference lines.
- **Settlement accounts carry no `currencyId`.** Setting the base currency on
  one would reject every foreign line.
- Not yet reviewed by a maintainer.

### 2026-10-26 — review of 2026-10-26 (@wojciechszyjka) addressed

- **M1.** Implementation guide and Overview describe the flat chart (groups, types, accounts; no `parentAccountTypeId`/`parentAccountId`), as in the code of #6340.
- **M2.** The concurrent `sequenceNumber` test is marked *Deferred* with the guarantee it rests on (counter-row upsert on the posting transaction, `journal_entry_sequences_scope_unique`, backstop `journal_entries_sequence_unique`).
- **M3.** Every *Deferred* note links #7207.
- **N2.** The write-time resolution of a line's currency, rate and original amount is stated as implemented (`resolveLineCurrency`): a rate is borrowed from the header only for a line in the header's currency with a non-null header rate, everything else without a rate is rejected; the base currency is the organization's `Currency` with `isBase = true`, and a post without one is rejected. Rejection tests added to Testing Strategy.
- **Nits.** Tolerance pinned (`≤ 0.5 × 10^−d`, `d` = base decimal places capped at 4); the serialized-invariants list gains account change/delete vs. post (TC-GL-006, #7207).
- **Direction question.** Realized exchange differences are owned by Cash & Bank and Accounts Payable payments (two accounts, 2026-10-26); the ledger only accepts the lines.
- N1 (personal data) is handled in a separate commit.

### 2026-10-29 — re-review of 2026-10-26 (@wojciechszyjka): remaining points

- **N1 (personal data).** The three remaining "e-mail of 2026-10-23" citations (the settlement-account sentence, "Where this comes from" and the 2026-10-23 changelog entry) now refer to the design decision of 2026-10-23, taken after consulting a controller.
- **Header wording.** Commands, Testing Strategy and the implementation guide no longer say a line simply takes the header's currency and rate; they point at the resolution rules (a header rate is borrowed only for a line in the header's currency with a non-null header rate).
- **Table and index names.** The Migration section, Design decisions, Data Models, Implementation Plan, File Manifest and the guide use the plural names #6340 uses: `journal_entries`, `journal_entry_lines`, `journal_entry_sequences`, `journal_entry_lines_balanced`, `journal_entries_single_reversal_idx`, `journal_entries_sequence_unique`, `journal_entry_sequences_scope_unique`. Earlier changelog entries keep the names they used at the time.
- **Plan and manifest.** Added `generateFiscalPeriods` (command, `api/fiscal-periods/generate/route.ts`, `generate/page.tsx`), the `journal-entries/[id]` detail page and `lib/lineCurrency.ts`. Step 9 marks the concurrent `sequenceNumber` case as deferred (#7207), and the guide no longer claims a concurrency test for each serialized rule.
- **Integration coverage.** Testing Strategy gains the key UI paths (chart of accounts, journal list and detail, fiscal periods), required by `.ai/specs/AGENTS.md`. #6340 at `c47359dd18` has API tests only, so these are still to be written.
- **Encryption map.** The example now uses the real shape, `fields: [{ field: 'contractor_snapshot' }]`.
- **Findings 1–3 (Medium).** Recorded as Open Questions OQ-1 (snapshot re-keying under the append-only trigger, and the retention basis), OQ-2 (line currency fields in the event payload) and OQ-3 (precision against #7795 and #7324, with the numbers). Each has a working decision marked ⚠ NEEDS HUMAN CONFIRMATION. None of them is decided here.

### 2026-10-29 (cont.) — OQ-1 to OQ-3 settled

- OQ-1 to OQ-3 settled by the author after checking code and statute text; owner confirmation not requested. The section "Open Questions" is now "Decisions on the review of 2026-10-26 (OQ-1 to OQ-3)".
- **OQ-1.** The append-only trigger lets through an `UPDATE` that changes only `contractor_snapshot`; retention basis art. 74 ust. 2 pkt 1 and ust. 3 of the Accounting Act; art. 17(3)(b) GDPR checked only against a secondary source. Design decisions (art. 23 ust. 1 paragraph) mention the exception.
- **OQ-2.** The `ledger.journal_entry.posted` payload lines gain `currencyId`, `exchangeRate` and `amountCurrency`; #6340 needs a follow-up change.
- **OQ-3.** Option (B) until #7324 merges, as a deliberate exception to #7795, with the rounding rule; option (C) not adopted.
- **N2 of the #6340 review (settled by the author).** Moving a type into a PL group without changing its number is refused with 409 (`ledger.errors.accountTypeGroupAccountsPrefix`) when a live account of the type does not start with the type number, not cascaded, because those accounts have no old prefix to swap (Commands, `updateLedgerAccountType`).

### 2026-10-29 (cont.) — #6340 implements OQ-1 and OQ-2

- **OQ-1.** #6340 commit `a76c5f79c9` adds `Migration20261029120000`: `journal_entry_lines` gets its own trigger function that lets through an `UPDATE` changing only `contractor_snapshot`; every other `UPDATE` and every `DELETE` still raises. `TC-GL-006` covers it on the real database.
- **OQ-2.** #6340 commit `17f6818d36` sends `currencyId`, `exchangeRate` and `amountCurrency` on every line of the `ledger.journal_entry.posted` payload, from both `postJournalEntry` and `reverseJournalEntry`. The OQ-2 decision and the Events payload paragraph now say so instead of "#6340 does not send these yet".

### 2026-11-20 — re-review of 2026-11-01 (@wojciechszyjka): Low items and nits; OQ-3 after #7324 and #9978

- **OQ-1, accepted residual (Low).** One sentence accepting that the trigger exception gives up database-level immutability of the snapshot's content; only the encryption maintenance commands and the retention clearing may write it, and no command writes it after posting.
- **OQ-1, citations (Nit).** `cli.ts:675`, `992`, `1263` replaced by command and function names (`rotate-encryption-key` and `decrypt-database` through `updateEncryptionColumns()`, `backfill-system-encryption`), re-checked on `main` at `c0dab1c596`.
- **Testing Strategy (Low).** Cases added for the `contractor_snapshot` trigger exception (`TC-GL-006` in #6340) and for the 409 `ledger.errors.accountTypeGroupAccountsPrefix` in `updateLedgerAccountType`.
- **Balance trigger (Nit).** Migration section states that `assert_journal_entry_balanced()` reads `OLD.journal_entry_id` on `DELETE`, because the trigger fires `AFTER INSERT OR UPDATE OR DELETE`; defence in depth behind the append-only trigger. The earlier 2026-10-29 entry did not mention the `OR DELETE` change.
- **OQ-3, facts updated.** #7324 merged on 2026-11-19 (`2066fc61cd`), so `lib/decimal.ts` is on `main`; `lib/money/` and `MoneyColumns` come with #9978, open and approved but not merged. The revisit trigger is now stated conditionally: both conditions are met if #9978 merges. Recorded that `exchange_rates.rate` accepts more than 8 fractional digits after #7324 while line rates here are still capped at 8, and that the rate direction matches `convertMoney`.
- **OQ-3, Money rule of #9978.** Added as an open item marked ⚠ NEEDS HUMAN CONFIRMATION, not as a decision: working proposal of a time-bound exception: the module keeps option (B) and its decimal columns until #9978 and #9860 are both merged, then a dedicated follow-up PR moves the ledger to `Money`/`MoneyColumns`; visible through an allowlist entry pointing at OQ-3, the OQ-3 paragraph and a sentence in the #9860 description. *(Wording aligned on 2026-11-20 with the reply on #9978; it first said "a follow-up after the MVP".)*
- **Not changed here.** The 👍 from the owner of #7795 on OQ-3 (Nit of 2026-11-01) is for that owner to give.

### 2026-11-23 — review of 2026-11-20 (@pkarw): event delivery and the Money decision

- **High, event delivery.** Checked against the code: `packages/events/src/bus.ts` at `53310bc683` enqueues for the persistent worker only when the emitter passes `{ persistent: true }` (lines 681–696), and #9860 at `5a13f37d3c` emits without options from `postJournalEntry` (`emitPostedEvent`) and `reverseJournalEntry`. Events now states a delivery contract: both emitters pass `{ persistent: true }`; a composed call does not emit and its caller emits after its own commit; the event is a notification and the ledger the source of truth; at-least-once delivery with consumers idempotent by `(journalEntryId, kind)`; a reconciliation read `listPostedEntriesSince` (cursor on `sequenceNumber`, safe because the counter-row lock is held until commit) that the Posting Rules Engine uses; a transactional outbox deferred, with the reason. Added to Queries / API, File Manifest (`lib/postedEntriesSince.ts`), Testing Strategy (including the case of a reversal whose event fails after commit: the entry stays reversed and reconciliation creates the mirror exactly once) and Risks. The 2026-09-18 correction that durability is the subscriber's choice is replaced. The same finding is Major 4 of the 2026-11-22 review on #9860.
- **Medium, OQ-3.** Closed by one decision for Phase 1: exception (B) accepted; #9860 may merge independently of #9978 if an issue tracking the move to `Money` exists (owner Commerce Weavers, a separate PR after #9978); posted rows are never rewritten and `Money` is added next to the stable numeric-string fields at the API and event boundary. The merge condition and the migration contract are marked ⚠ NEEDS HUMAN CONFIRMATION. The 2026-10-29 decision is kept as superseded.
- **Implementation guide.** Two new items under "Things that will bite you": the decimal columns as a recorded Money exception, and persistent emission with the reconciliation read.
- **Low, PR description.** The description of #5663 still calls account types hierarchical; the spec and the guide describe a flat chart. A corrected description is prepared separately; the spec text needs no change.

### 2026-11-23 (cont.) — who runs the reconciliation, and the merge scope for #9860

- **Who runs the reconciliation.** Events → Delivery contract now says that `ledger` only offers the read and each consumer runs its own reconciliation. For the Posting Rules Engine this is a decision of #6015 (Design Decisions, "A repair mechanism: `ReconcileCostRingCommand` (a sweeper)"; Implementation Plan, step 11: CLI only, schedule open). This spec asks for runs at consumer start or enablement, periodically, and after a reported emission failure. The earlier sentence that the engine "uses this read for its sweeper" is replaced: #6015's sweeper selects by its own intent rows today, and moving to the cursor is its choice.
- **Merge scope for #9860.** ⚠ NEEDS HUMAN CONFIRMATION. The merge condition is only `{ persistent: true }` on both emitters plus emission after commit by a composing caller. `lib/postedEntriesSince.ts` stays a Phase 1 requirement but ships with #6015's engine PR (PR-B) or before it and does not block #9860. Queries / API, File Manifest and Risks (the window without a cursor read between #9860 and the engine PR) are updated accordingly.

### 2026-11-23 (cont.) — original proposal for the reconciliation response

- **Checked against a first implementation** of `lib/postedEntriesSince.ts` on top of #9860 at `5a13f37d3c` (unit tests and a real-database test with the posting and reversal commands). Events → Delivery contract, Queries / API and File Manifest now say: the read carries the event's fields, but amounts at the database column scale (`"10.0000"`, `"1.00000000"`) where the event carries the command's input strings, so consumers compare amounts as decimals, not as strings; `kind` (`post`/`reversal`, mapped from `type`) is a helper of the read and not part of the event payload; lines within an entry are ordered by `id`, not by input order, and consumers must not rely on line order.
- **Result shape.** ⚠ NEEDS HUMAN CONFIRMATION. `{ items, nextAfterSequenceNumber }`, where `nextAfterSequenceNumber` is the last returned `sequenceNumber` or the input cursor for an empty page, and `limit` defaults to 100.
- **Implementation guide.** The "persistent emission" item states the same three points and the result shape.

### 2026-11-27 — reconciliation checkpoint and release status

- Require consumers to checkpoint only a durably processed prefix and test a failed entry followed by a retry and a later event.
- Record the #9860 merge and #10431 follow-up. Require the reconciliation read before the first consumer ships and preserve the additive Money migration contract.

### 2026-12-22 — MVP scope: manual entry and reversal from the UI

- **Decision:** the minimal manual journal entry and the reversal action named for Phase 2 under Out of scope ("Manual journal-entry creation") ship with the MVP. The change adds entry points and screens, not posting rules: balance, covering unlocked period, account and currency scope, gap-free numbering (art. 14 ust. 2 UoR), the base-currency fence and the after-commit event stay in `postJournalEntry` and `reverseJournalEntry`.
- **Manual entry:**
  - `POST /api/ledger/journal-entries` over `ledger.postJournalEntry`, with `ledger.entries.post` enforced through `requireFeatures` (the gap named in "Who authorizes a call to `postJournalEntry`"); the organization comes from the selected organization; mutation guards apply.
  - `Idempotency-Key` uses the account-create protocol with the operation `ledger.journal_entries.post`. The UI always sends a key. An API client without a key can still create a duplicate until the organization requires keys: a known limitation.
  - `GET /api/ledger/idempotency` accepts `ledger.accounts.manage` or `ledger.entries.post`, so a poster without `accounts.manage` can read the key parameters.
  - The create page has only the fields this spec already named: `operationDate`, `documentDate`, description, document type and number, and lines with account, debit and credit. Header and lines are in the base currency; `type` is always `NORMAL`. No schema change. The page confirms before posting and lists why an entry cannot be posted yet.
- **Reversal:** `POST /api/ledger/journal-entries/:id/reverse` over `ledger.reverseJournalEntry`, with machine-readable error codes (`reversal_rejected`). The entry detail offers "Reverse" with a confirmation; the reversal date is the current UTC day and the description is optional.
- **Account field:** the account picker of the create page lists the accounts the user picked recently in this organization first (browser storage, key `om.ledger.recentAccounts.<organizationId>.<userId>`); nothing is stored on the server.
- **Backward compatibility:** additive only. Two new routes and one widened feature check on `GET /api/ledger/idempotency`; no entity, migration, event or command id changes; `postJournalEntry` and `reverseJournalEntry` keep their inputs and results, the error codes are new fields on existing error bodies.
- **Still out of scope:** drafts and buffer (HS-08, HS-09), approval workflow, templates, attachments, foreign-currency entry, cost centres (JELD), a corrective entry type, a reversal date other than the current day, PDF/XLSX export.
