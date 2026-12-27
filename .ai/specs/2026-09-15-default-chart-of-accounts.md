# Default Chart of Accounts — importable Polish starter plan kont

**Related:** [General Ledger core engine](2026-08-18-general-ledger-core-engine.md)
(owns `LedgerAccountType`/`LedgerAccount`/`LedgerAccountGroup` and the
existing `createLedgerAccountType`/`createLedgerAccount` commands and
`ledger.accounts.manage` permission this document builds on directly
— no new module, no new entity), [Journal Entry Line Dimension](2026-09-06-journal-entry-line-dimension.md)
and [Posting Rules Engine](2026-09-06-posting-rules-engine.md) (both
consume `LedgerAccount`/`LedgerAccountGroup` rows this document helps
populate faster, but neither is a dependency of this document)

**Merge order** (PR #6137 review, m4): every link above, plus
`2026-09-17-deferred-revenue.md` and
`2026-09-08-financial-module-knowledge-base.md` referenced later in
this document, currently lives only on its own open branch/PR — none
are on `develop` yet, so these are relative links between sibling
documents in this spec family, not yet-resolvable links on `develop`.
Merge order: after #5663 (General Ledger core engine — this document's
own hard dependency), and together with or before #6439 (this
document's own implementation, OM-16 to OM-20). The other three
(JELD #5972, Posting Rules Engine #6015, Deferred Revenue #6193) are
referenced for context only — this document does not depend on any of
them landing first. "OM-16"-"OM-20" throughout this document (mostly
in the Changelog) are this project's internal Jira issue keys, not
paths in this repository; `financial-spec-citation-check` and
`financial-spec-writing-process`, also referenced throughout, are this
project's own internal spec-writing process guidelines (verify every
accounting/data-modeling claim against a primary source before writing
it; run every spec through the same five-step process), not files
checked into this repository either.

## TLDR

A single new command, `ledger.importDefaultChartOfAccounts`, that
bulk-creates a hardcoded, editable-afterward set of `LedgerAccountType`
and `LedgerAccount` rows implementing a representative Polish
"wzorcowy plan kont" (zespoły 0–8), plus one button on the existing
chart-of-accounts backend page that calls it. Opt-in only: nothing
changes about `ledger`'s existing Phase 1 behavior of shipping every
new organization with an empty chart of accounts. No new module, no
new entity, no new table — this document adds one command and one seed
data file to the `ledger` module `ledger` already owns.

## Overview

`ledger` (#5663) seeds `LedgerAccountGroup` (the zespoły 0–8
classification buckets, system reference data) through its `seedDefaults`
hook, so the organizations that exist at initial setup have them; an
organization created later through Directory has none until this
document's import provisions them (decision OQ-R1). It deliberately seeds
nothing into `LedgerAccountType`
or `LedgerAccount` — "no default chart of accounts
(`LedgerAccountType`/`LedgerAccount`) is seeded; tenants build their
own" (#5663, Design decisions). That decision stands: every real
system checked for this document (see Literature & Prior Art) treats
populating the *actual* chart of accounts as a distinct step from
seeding jurisdiction reference data, and two of the three Polish-market
systems checked (enova365, Symfonia) make that step explicitly
optional, not automatic. This document adds that step as an opt-in
action — not a change to what happens automatically when an
organization is created.

## Problem Statement

Today, after GL core engine seeds `LedgerAccountGroup`, an organization
still has zero `LedgerAccountType` and zero `LedgerAccount` rows. To
post a single journal entry, someone must first create every account
type and every account by hand through `createLedgerAccountType`/
`createLedgerAccount` — for a representative Polish plan kont covering
the nine zespoły, that's dozens of accounts before the ledger is
usable at all. Every real accounting system checked for this document
(ERPNext, enova365, Symfonia) offers a faster starting point than
building from zero, either automatically or as an explicit action —
this project has neither today.

## Proposed Solution

One new command in the existing `ledger` module,
`importDefaultChartOfAccounts`, that creates a fixed, hardcoded set of
`LedgerAccountType` rows (each linked to the `LedgerAccountGroup` of its
zespół, which the import provisions first when it is missing, OQ-R1) and `LedgerAccount` rows (each
linked to the correct `LedgerAccountType`), inside one transaction,
undoable as a single operation. A new button, "Zaimportuj domyślny
plan kont," on the existing `backend/ledger/accounts/page.tsx`, gated
by the same `ledger.accounts.manage` permission that already guards
manual account creation, calls it. The command refuses to run if the
organization already has any non-deleted `LedgerAccountType` or
`LedgerAccount` row — it is a starting point for an empty ledger, not
a merge tool.

Every imported row is a completely ordinary `LedgerAccountType`/
`LedgerAccount` row afterward: editable, deletable (subject to the
same posted-entries guards #5663 already enforces), and never read by
name or number anywhere in this codebase — per the knowledge base's
own "account numbers are illustrative, never literal" convention (§2),
this command seeds *data*, not a convention any other module's logic
depends on.

## Design Decisions

**Extends `ledger` directly — not a new module.** Every other document
in this family that introduced a new module (Journal Entry Line
Dimension, Fixed Assets) did so because it needed a new entity other
modules would read directly, or because more than one independent
consumer needed to depend on it without depending on each other (see
`2026-09-06-journal-entry-line-dimension.md`, Design Decisions, "Why
this is a separate document"). Neither applies here: this document
adds no entity, writes only into two tables `ledger` already owns, and
has exactly one caller (an admin, through one button). A new module
with a hard dependency on `ledger` just to call one command would add
a module-boundary crossing this feature doesn't need — the command
belongs where its data lives.

**Opt-in only, never automatic, and never wired into `onTenantCreated`
— corrected in scope from an earlier draft's wider onboarding-wizard
idea.** An earlier version of this document considered offering the
import as a step inside the organization-creation flow itself
(matching how ERPNext, enova365, and Symfonia all surface a
chart-of-accounts choice at setup time — see Literature & Prior Art).
Scoped out of Phase 1 after discussion: wiring a new choice into the
organization-creation flow touches onboarding UI this document's own
narrow chart-of-accounts scope shouldn't have to own, and — more
importantly — every other module in this family ships a manual,
explicit trigger in Phase 1 and defers the automated/onboarding-
integrated version to Phase 2 (the same "data model + manual trigger
first, automation later" split the knowledge base's §2 already names
as this project's own convention, e.g. Fixed Assets' manual
depreciation trigger vs. its Phase 2 scheduler). Phase 2 (Out of
Scope) is exactly that onboarding integration — tracked deliberately,
not dropped, so the alternative stays visible for whoever picks this
up next.

**Refuses to run against a non-empty chart of accounts, rather than
merging or skipping duplicates.** ERPNext's own Chart of Accounts
Importer enforces the same precondition on the opposite flow (replacing
its automatic default) — "make sure the company... doesn't have any
pre-existing transactions" — and Symfonia warns that some chart-of-
accounts-adjacent settings become permanently fixed once the first
year of postings begins. A clean "the ledger must currently have zero
non-deleted `LedgerAccountType`/`LedgerAccount` rows" precondition
avoids ever having to define what "merge this template into an
existing, customized chart of accounts" should mean — a real, harder
problem this document doesn't need to solve to be useful. Soft-deleted
rows don't block the import (nothing meaningful is lost by importing
alongside them), matching how every other posted-entries guard in
`ledger` already treats `deletedAt`.

**One command, one transaction, one undo — not `commandBus.execute`
calls to `createLedgerAccountType`/`createLedgerAccount` in a loop.**
Looping the existing per-row commands would reuse their validation for
free, but would also produce one `buildLog` undo entry per row (dozens
of undo-log rows for one logical action) and no single point to
enforce the empty-chart-of-accounts precondition atomically against a
concurrent import attempt. Instead, `importDefaultChartOfAccounts`
validates its own hardcoded template data once (through the same
`data/validators.ts` schemas `createLedgerAccountType`/
`createLedgerAccount` already use — no new validation rules, just
reused ones), then inserts every row inside one `withAtomicFlush`
transaction, and records every created id in its own `buildLog`
payload (`{ undo: { createdAccountTypeIds, createdAccountIds } }`) so
`undo` removes exactly those rows in one call, subject to the same
posted-entries and dependent-row guards ordinary deletion already
enforces (see Architecture > Commands, "Undo") — content-idempotent in
the same sense JELD's own write command is (see
`2026-09-06-journal-entry-line-dimension.md`, Design Decisions, "Undo
contract").

**Hardcoded Polish template data, not a JSON seed file or an admin-
editable template entity.** Matches the existing, real precedent this
module already set for exactly this kind of system reference data:
`lib/seeds.ts`'s `seedPolishAccountGroups` is a hardcoded TypeScript
array, not an external file or an editable table (#5663, File
Manifest). A template a tenant might want to tweak before importing is
a real, harder feature (parametrized templates by business type, the
way enova365 and Symfonia both offer — see Literature & Prior Art) —
correctly Phase 2, not Phase 1: this document's own accounts are
ordinary rows the moment they're created, editable through the
existing `createLedgerAccountType`/`updateLedgerAccountType`/
`updateLedgerAccount` commands like any other, so "I don't like this
template" is already solvable today by editing after import, just not
by *choosing a different template* before it.

**Representative, not exhaustive.** The Phase 1 template (see Data
Models) covers a working subset of each zespół — enough to post a
real, small business's transactions — not a full multi-hundred-line
professional plan kont. Real systems checked for this document
similarly ship a starting point meant to be adjusted, not a complete,
final answer (Symfonia's own docs: "dostosuj plan kont do swoich
potrzeb"; enova365's: "dostosuj plan kont do swoich potrzeb" after
import). Expanding the template's coverage later is pure data, not a
schema or command change.

## Alternatives Considered

| Option | Why rejected/deferred |
| --- | --- |
| Reverse GL core engine's decision and auto-seed a chart of accounts at `onTenantCreated`, like ERPNext does | Rejected. ERPNext's own default-seed-then-optionally-replace model is a genuine, deliberate divergence recorded in Literature & Prior Art, not a gap to close — GL core engine's "no default chart of accounts is seeded; tenants build their own" is an explicit, load-bearing Phase 1 decision (#5663, Design decisions), and two of the three Polish-market systems checked (enova365, Symfonia) also make this an explicit action rather than an automatic one. Reopening that decision is out of scope for a document whose whole job is to add an *opt-in* faster starting point, not to relitigate what happens automatically. |
| Loop `commandBus.execute` calls to the existing `createLedgerAccountType`/`createLedgerAccount` commands instead of one new command | Rejected — see Design Decisions, "One command, one transaction, one undo." Reuses per-row validation for free, but produces one `buildLog` undo entry per row instead of one undo for the whole import, and has no single point to enforce the empty-chart-of-accounts precondition atomically. |
| A new standalone module (e.g. `chart_of_accounts_templates`) owning this command | Rejected — see Design Decisions, "Extends `ledger` directly." No new entity, no independent consumer other than the one admin button; a new module would add a dependency-boundary crossing this feature doesn't need. |
| Wire the import into the organization-creation/onboarding wizard in Phase 1, matching how ERPNext, enova365, and Symfonia all surface a chart-of-accounts choice at setup time | Deferred to Phase 2, not rejected — see Design Decisions, "Opt-in only, never automatic," and Out of Scope. Kept deliberately visible per explicit instruction rather than dropped: every other module in this family ships a manual trigger in Phase 1 and defers onboarding/automation integration to Phase 2, and wiring a new choice into org-creation UI is a larger, separate piece of work this document's narrow scope shouldn't have to own in one pass. |
| A JSON seed file or an admin-editable "chart of accounts template" entity instead of hardcoded TypeScript data | Rejected for Phase 1 — see Design Decisions, "Hardcoded Polish template data." Matches the existing `seedPolishAccountGroups` precedent; a genuinely editable/parametrized template (by business type, the way enova365/Symfonia offer) is a real Phase 2 feature, not a data-format choice to make speculatively now. |
| Merge into an existing non-empty chart of accounts (skip duplicates by number, or upsert) instead of refusing to run | Rejected — see Design Decisions, "Refuses to run against a non-empty chart of accounts." Defining a correct merge semantics against an already-customized chart is a real, harder problem this document doesn't need to solve to be useful; a clean empty-chart precondition sidesteps it entirely. |

## Architecture

### Entities

No new entities. This document writes only into the three entities GL
core engine (#5663) already owns and this document treats as
authoritative: `LedgerAccountGroup` (every type this document creates
links to the `accountGroupId` of its zespół; the import seeds missing PL
groups itself through the ledger-owned `seedPolishAccountGroups` before it
reads them, see OQ-R1; it never modifies an existing group row),
`LedgerAccountType` (created by
this document's command, using the same shape `createLedgerAccountType`
already validates in #6340, `ledgerAccountTypeCreateSchema`: `number`,
`name`, `normalBalance`, optional `accountGroupId`), and `LedgerAccount`
(created by this document's command, using the same shape
`createLedgerAccount` already validates, `ledgerAccountCreateSchema`:
`number`, `accountTypeId`, optional `currencyId`, optional `description`).
The chart is flat: neither entity has a parent column (#6340,
`Migration20261013090000`, which renamed `slug` to `number` and dropped the
hierarchy). No migration, no schema change.

### Access Control

Reuses the two `ledger` features GL core engine already defined — no
new feature, no new permission string:

- **`ledger.accounts.manage`** — already required by
  `createLedgerAccountType`/`createLedgerAccount`/
  `updateLedgerAccountType`/`updateLedgerAccount`; this document's
  `importDefaultChartOfAccounts` command requires the same permission,
  since importing a template is, functionally, bulk account creation.
  No separate "who may import a template" permission — anyone already
  trusted to create accounts by hand is trusted to import a template
  that creates the same kind of rows faster.
- **`ledger.accounts.view`** — unaffected; imported rows are ordinary
  `LedgerAccountType`/`LedgerAccount` rows and are visible to anyone who
  can already view the chart of accounts, through the same existing
  `DataTable` on `backend/ledger/accounts/page.tsx`.

### Module

No `ledger` module manifest change beyond registering one new command.
No new module dependency (this document adds no import of any other
module, and no other module needs to depend on this one — every
consumer of the rows it creates already depends on `ledger` for
`LedgerAccountType`/`LedgerAccount` directly).

### Commands

**`ledger.importDefaultChartOfAccounts`** — the one new command this
document adds.

- **Input**: no caller-supplied fields in Phase 1 — the template is
  fixed (see Data Models), so the command takes no parameters beyond
  the tenant/organization scope `commandBus.execute` already threads
  through every command's context. (A future Phase 2 with multiple
  selectable templates would add a `templateId`-shaped input then; not
  needed while there is exactly one template.)
- **Precondition check**: counts non-deleted `LedgerAccountType` rows
  and non-deleted `LedgerAccount` rows in the caller's tenant/
  organization scope. If either count is greater than zero, the command
  throws a 409 conflict (`ledger.errors.chartOfAccountsNotEmpty`)
  without writing anything — "the chart of accounts already has N
  account type(s)/M account(s); import refuses to run against a
  non-empty chart of accounts" (see Design Decisions, "Refuses to run
  against a non-empty chart of accounts"). Soft-deleted rows
  (`deletedAt` set) don't count toward this precondition. (PR #6137
  review, m2 — this bullet previously said "fails validation," which
  doesn't match the implementation.)
- **Missing account groups** *(changed 2026-10-29, OQ-R1)*: every
  `LedgerAccountType` links to a PL `LedgerAccountGroup` row (see
  Architecture, "Entities"). #6340 seeds the groups only in `setup.ts`'s
  `seedDefaults`, which an organization created in Directory does not run.
  The import therefore calls `seedPolishAccountGroups(em, scope)` inside
  its own transaction before the precondition check; it creates only the
  missing codes. A concurrent seed that hits
  `ledger_account_groups_scope_code_unique` is treated as "already
  exists" and the groups are re-read. The `chartOfAccountsGroupsNotSeeded`
  error is gone.
- **Concurrent imports**: two simultaneous calls against the same
  empty chart of accounts can both pass the precondition check above
  before either writes. The database's own partial unique indexes
  (`ledger_account_types_scope_number_unique` /
  `ledger_accounts_scope_number_unique`, `(organization_id, tenant_id,
  number) where deleted_at is null`, renamed from `*_scope_slug_unique`
  by #6340's `Migration20261013090000`) stop the loser from writing a
  duplicate set of rows — its `flush` fails on a number unique violation
  instead. The violation must be recognized by these index names; one
  that still names `*_scope_slug_unique` misses it and lets a 500 through. The command catches that specific violation
  (`isUniqueViolation`, matching `postJournalEntry.ts`'s own use of the
  same helper) and re-throws a 409 conflict of its own
  (`ledger.errors.chartOfAccountsImportConflict` — deliberately a
  different key from the precondition check above, since that one's
  `{{typeCount}}`/`{{accountCount}}` placeholders would read the stale
  pre-write counts this call itself observed, which is wrong here, not
  just imprecise), rather than letting a raw 500 reach the loser (PR
  #6137 review, m1; see Risks & Impact Review, "Concurrent import
  attempts").
- **Validation**: every hardcoded template row is validated once
  through the same `data/validators.ts` schemas
  `createLedgerAccountType`/`createLedgerAccount` already use, **and**
  through the PL numbering rules those commands apply on top of the
  schemas (`lib/accountNumbering.ts` in #6340): a type in a PL group has a
  three-digit `number` whose first digit is the group's `code`
  (`checkTypeNumber`), and an account under such a type has a `number`
  that starts with the type's `number` (`accountNumberFitsType`). A
  template row that breaks either rule fails the import before anything is
  written. *(Added 2026-10-29, PR #6137 re-review, R4: schema-only
  validation let a row through that the single-row commands would reject.
  The rules are #6340's and #5663's, not new ones; all 42 types and 46
  accounts of the template satisfy them.)* The numbering check runs over the
  whole template before the transaction opens, so a broken row writes
  nothing, not even the account groups; it is a defect in the hardcoded
  template, not caller input, so it fails with an `[internal]` error (500,
  reported to telemetry) rather than a translated 4xx.
- **Write**: inserts every `LedgerAccountType` row first (each linked to
  its zespół's `accountGroupId`), then every `LedgerAccount` row (each
  linked to its `accountTypeId`), inside one transaction that also holds
  the group provisioning and the precondition check (`withAtomicFlush`
  joins it). The chart is flat, so there is no parent ordering.
- **Undo**: records every created id in its own `buildLog` payload
  (`{ undo: { createdAccountTypeIds, createdAccountIds } }`). Before
  soft-deleting anything, `undo` checks the same two guards ordinary
  deletion already enforces: `accountHasPostedEntries` against every id
  in `createdAccountIds` (`commands/ledgerAccounts.ts` — the same check
  `deleteLedgerAccount` uses), and, for every id in
  `createdAccountTypeIds`, whether any `LedgerAccount` outside this
  import's own `createdAccountIds` still references it as
  `accountTypeId` (the same check `deleteLedgerAccountType` uses via
  `ledger.errors.accountTypeStillInUseCannotDelete`). If either guard
  trips for any row, `undo` refuses the whole call — 409, with the same
  translated message the matching ordinary-delete guard already uses
  (`ledger.errors.accountHasPostedEntriesCannotDelete` /
  `ledger.errors.accountTypeStillInUseCannotDelete`) — and writes
  nothing; it never partially undoes. Only when every created row
  clears both guards does `undo` soft-delete them all in one call — the
  same content-idempotent undo contract JELD's own write command
  already established (see
  `2026-09-06-journal-entry-line-dimension.md`, Design Decisions, "Undo
  contract"). *(2026-10-29, PR #6137 re-review, R2.)* The guards and the
  soft-delete run in one transaction under `PESSIMISTIC_WRITE` locks on
  the imported types, then the imported accounts, each in id order, so a
  posting cannot commit between the check and the delete (decision OQ-R2).
  Each guard is one query over every imported id (`$in`), on the
  transaction's own entity manager. *(Implemented in #6439, 2026-11-20.)*
- **Permission**: `ledger.accounts.manage`.

### Events

No new event is declared, but the import **raises the existing CRUD events**
(**changed 2026-10-16, PR #6439 review, point 2**: this section used to say
"None emitted in Phase 1"). Writing through the ORM instead of one
`createLedgerAccountType`/`createLedgerAccount` call per row meant search and
subscribers never saw the imported rows. After the transaction commits, the
command reports one `created` change per `LedgerAccountType` and per
`LedgerAccount` it wrote — the same `ledger.ledger_account_type.created` /
`ledger.ledger_account.created` events and the same indexer configuration the
single-row commands use (shared in `lib/ledgerAccountCrud.ts`, the module
#6340 introduced for the account config, which now holds the account-type
config too). `undo` reports
`deleted` for every row it soft-deletes. A refused import (409) reports
nothing. There is no separate "chart of accounts imported" event: a consumer
that needs one can count the `created` events of one command call, and nothing
needs it today.

### Backend Pages

One new button, the `ledger.accounts.list.actions.importDefault` i18n
key (pl: "Zaimportuj domyślny plan kont"; en: "Import default chart of
accounts" — PR #6137 review, nit: previously described as a hardcoded
Polish string, which doesn't match what #6439 actually ships), on the
existing `backend/ledger/accounts/page.tsx` (alongside the existing
"create account"/"create account type" actions), gated by
`ledger.accounts.manage` — hidden entirely for a viewer who only has
`ledger.accounts.view`. The button is **offered only while the chart of
accounts has no accounts and no account types** (**changed 2026-10-16, PR
#6439 review, point 1; account types added 2026-10-29, PR #6137 re-review,
R3**): before, it was always shown and a click on a non-empty chart ended in
the 409. The page reads both unfiltered totals, the accounts total from its
last *unsearched* list load and the account-types total from
`GET /api/ledger/account-types?pageSize=1`, and shows the button only when
both are zero, so a search with no hits does not bring the button back. It
stays hidden until both reads have answered. A chart with account types but
no accounts, a normal intermediate state when building a chart by hand, does
not show the button, matching the server, which refuses either nonzero
total.
The confirmation text takes its row counts from the template
(`{{typeCount}}` / `{{accountCount}}`, via `lib/defaultChartOfAccountsCounts.ts`,
which a unit test checks against the template so the page does not bundle the
whole template) instead of carrying literal numbers in each locale file, so it
cannot drift from what the import creates. On success,
the page's existing `DataTable` refreshes to show every imported row. On the precondition failure, the
page surfaces the command's own refusal message rather than a generic
error, so an admin immediately understands why ("your chart of accounts
already has accounts — this import is only for starting from empty").
No new page, no new route — one action added to a page GL core engine
already built.

## Data Models

The template is **representative, not exhaustive** (see Design
Decisions) — a working subset of each zespół, covering enough of a
small business's transactions to post real journal entries, not a
complete professional plan kont. Every code below is illustrative, per
the knowledge base's own "account numbers are illustrative, never
literal" convention (§2) — nothing in this codebase parses or depends
on any of these specific `number` values; they exist so an imported
account is recognizable to a Polish bookkeeper, not so other code can
match against them. Each `LedgerAccountType`'s `accountGroupId` links
to the `LedgerAccountGroup` row of that zespół (`jurisdiction: 'PL'`,
`code` matching the zespół number), seeded by GL core engine's
`seedDefaults` or, when missing, by the import itself (OQ-R1).

**Zespół 0 — Aktywa trwałe:**

| `LedgerAccountType` (`number` / `name` / `normalBalance`) | Child `LedgerAccount` rows (`number` + `description`) |
| --- | --- |
| `010` / Środki trwałe / DEBIT | `010-1` Budynki i lokale; `010-2` Maszyny i urządzenia techniczne; `010-3` Środki transportu |
| `020` / Wartości niematerialne i prawne / DEBIT | `020-1` Licencje i oprogramowanie |
| `070` / Umorzenie środków trwałych / CREDIT | `070-1` Umorzenie środków trwałych |
| `071` / Umorzenie wartości niematerialnych i prawnych / CREDIT | `071-1` Umorzenie wartości niematerialnych i prawnych |
| `072` / Odpisy aktualizujące środki trwałe oraz wartości niematerialne i prawne / CREDIT | `072-1` Odpisy aktualizujące środki trwałe oraz WNiP |

**Zespół 1 — Środki pieniężne, rachunki bankowe i inne krótkoterminowe
aktywa finansowe:**

| `LedgerAccountType` | Child `LedgerAccount` rows |
| --- | --- |
| `100` / Kasa / DEBIT | `100-1` Kasa złotowa |
| `130` / Rachunki bankowe / DEBIT | `130-1` Rachunek bieżący PLN; `130-2` Rachunek walutowy EUR |

**Account currency of `130-2` (added 2026-10-23).** #5663 gives `LedgerAccount`
an optional `currencyId`, set on bank accounts, and the controller's practice
is one ledger account per bank account whatever its currency. The template
holds no currency ids, so the import leaves `currencyId` null on every row,
`130-2` included; the accountant sets it with `updateLedgerAccount` while the
account has no posted lines, or Cash & Bank requires it to match when a
`BankAccount` is tied to the account. **⚠ NEEDS HUMAN CONFIRMATION:** an
autonomous default; resolving `EUR` to the tenant's currency during the import
would add a cross-module read the import does not make today.

**Zespół 2 — Rozrachunki i roszczenia:**

| `LedgerAccountType` | Child `LedgerAccount` rows |
| --- | --- |
| `200` / Rozrachunki z odbiorcami / DEBIT | `200-1` Rozrachunki z odbiorcami krajowymi |
| `210` / Rozrachunki z dostawcami / CREDIT | `210-1` Rozrachunki z dostawcami krajowymi |
| `220` / VAT naliczony / DEBIT | `220-1` VAT naliczony podlegający odliczeniu |
| `221` / VAT należny / CREDIT | `221-1` VAT należny |
| `225` / Rozrachunki z ZUS / CREDIT | `225-1` Rozrachunki z ZUS |
| `230` / Rozrachunki z tytułu wynagrodzeń / CREDIT | `230-1` Rozrachunki z pracownikami z tytułu wynagrodzeń |

**Zespół 3 — Materiały i towary:**

| `LedgerAccountType` | Child `LedgerAccount` rows |
| --- | --- |
| `300` / Rozliczenie zakupu / DEBIT | `300-1` Rozliczenie zakupu materiałów i towarów |
| `310` / Materiały / DEBIT | `310-1` Materiały w magazynie |
| `330` / Towary / DEBIT | `330-1` Towary w magazynie |

**Zespół 4 — Koszty według rodzajów i ich rozliczenie:**

| `LedgerAccountType` | Child `LedgerAccount` rows |
| --- | --- |
| `400` / Amortyzacja / DEBIT | `400-1` Amortyzacja środków trwałych |
| `401` / Zużycie materiałów i energii / DEBIT | `401-1` Zużycie materiałów; `401-2` Zużycie energii |
| `402` / Usługi obce / DEBIT | `402-1` Usługi obce |
| `403` / Podatki i opłaty / DEBIT | `403-1` Podatki i opłaty |
| `404` / Wynagrodzenia / DEBIT | `404-1` Wynagrodzenia |
| `405` / Ubezpieczenia społeczne i inne świadczenia / DEBIT | `405-1` Ubezpieczenia społeczne |
| `409` / Pozostałe koszty rodzajowe / DEBIT | `409-1` Pozostałe koszty rodzajowe |
| `490` / Rozliczenie kosztów / CREDIT | `490-1` Rozliczenie kosztów międzyzespołowe (4 -> 5) |

**Zespół 5 — Koszty według typów działalności i ich rozliczenie:**

| `LedgerAccountType` | Child `LedgerAccount` rows |
| --- | --- |
| `500` / Koszty działalności podstawowej / DEBIT | `500-1` Koszty działalności podstawowej |
| `501` / Koszty działalności pomocniczej / DEBIT | `501-1` Koszty działalności pomocniczej |
| `550` / Koszty zarządu / DEBIT | `550-1` Koszty zarządu |
| `552` / Koszty sprzedaży / DEBIT | `552-1` Koszty sprzedaży |

**Zespół 6 — Produkty i rozliczenia międzyokresowe:**

| `LedgerAccountType` | Child `LedgerAccount` rows |
| --- | --- |
| `600` / Produkty gotowe / DEBIT | `600-1` Wyroby gotowe |
| `640` / Rozliczenia międzyokresowe kosztów czynne / DEBIT | `640-1` Rozliczenia międzyokresowe kosztów czynne |

**Zespół 7 — Przychody i koszty związane z ich osiągnięciem:**

| `LedgerAccountType` | Child `LedgerAccount` rows |
| --- | --- |
| `700` / Przychody ze sprzedaży produktów / CREDIT | `700-1` Przychody ze sprzedaży produktów |
| `701` / Koszt sprzedanych produktów / DEBIT | `701-1` Koszt sprzedanych produktów |
| `730` / Przychody ze sprzedaży towarów / CREDIT | `730-1` Przychody ze sprzedaży towarów |
| `731` / Wartość sprzedanych towarów w cenie zakupu / DEBIT | `731-1` Wartość sprzedanych towarów w cenie zakupu |
| `750` / Przychody finansowe / CREDIT | `750-1` Przychody finansowe |
| `751` / Koszty finansowe / DEBIT | `751-1` Koszty finansowe |
| `760` / Pozostałe przychody operacyjne / CREDIT | `760-1` Pozostałe przychody operacyjne |
| `761` / Pozostałe koszty operacyjne / DEBIT | `761-1` Pozostałe koszty operacyjne |

**Zespół 8 — Kapitały (fundusze) własne, fundusze specjalne i wynik
finansowy:**

| `LedgerAccountType` | Child `LedgerAccount` rows |
| --- | --- |
| `800` / Kapitał (fundusz) podstawowy / CREDIT | `800-1` Kapitał (fundusz) podstawowy |
| `820` / Rozliczenie wyniku finansowego / CREDIT | `820-1` Rozliczenie wyniku finansowego |
| `840` / Rozliczenia międzyokresowe przychodów / CREDIT | `840-1` Rozliczenia międzyokresowe przychodów |
| `860` / Wynik finansowy / CREDIT | `860-1` Wynik finansowy |

`840` / Rozliczenia międzyokresowe przychodów (RMP) is a forward
pointer added for the new Deferred Revenue spec
(`2026-09-17-deferred-revenue.md`, PR #6193): Zespół 6 already carried
`640` Rozliczenia międzyokresowe kosztów czynne (prepaid costs, DEBIT)
but Zespół 8 had no liability-side counterpart for revenue received
before it is earned. `840` mirrors `640`'s role on the credit side —
the account `RevenueDeferral` records against until the recognition
schedule accrues it into `700`/`730`.

Zespół 0's `070`/`071`/`072` split — separate accumulated-depreciation
accounts for tangible (`070`) and intangible (`071`) fixed assets, and
a third, genuinely separate accumulated-impairment account (`072`) —
follows Fixed Assets' own 2026-09-09 correction
(`2026-09-06-fixed-assets.md`, Changelog, "dedicated accumulated-
impairment account, corrected against a reference chart of accounts"):
real Polish practice keeps planned depreciation and one-off impairment
write-downs on genuinely separate synthetic accounts, and `FixedAsset`
already has a dedicated `ledgerAccumulatedImpairmentAccountId` field
expecting exactly this account to exist. Per
`financial-spec-citation-check`: this specific numbering is sourced
from the same external reference chart of accounts (supplied by the
accounting team) that Fixed Assets' own correction cites, not from
Kieso/Hay/Fowler — none of the three covers Polish chart-of-accounts
numbering at this level of detail (see Literature & Prior Art).

`490` Rozliczenie kosztów (PR #6137 review, m3) closes a gap the
cross-spec consistency pass below missed the first time: Posting Rules
Engine (`2026-09-06-posting-rules-engine.md`, #6015) requires this
technical clearing account to exist for its zespół 4->5 cost
reclassification — it posts a debit to the zespół 5 account and a
credit to `490` for every zespół 4 posting, and that spec's own account
resolution expects `490` to resolve to `code: '4'` like any other
zespół 4 account. The template had zespół 4 and zespół 5 both, but no
`490` linking them, until this fix. `490` is modeled as `CREDIT` (changed from `DEBIT` on 2026-10-12, see the
Changelog): the engine credits it for every zespół 4 posting, and its
spec (2026-09-06-posting-rules-engine.md, invariant 2) describes its
engine-posted balance as a credit balance. Decided by the team on 2026-10-12:
the sign is a chart-of-accounts convention, not set by the Act, and was checked
against that spec only; no external accounting source was consulted for it. A type's `normalBalance` is
immutable once an account of it has posted entries, so this is worth
settling before the first import in a live tenant.
Payroll/tax gaps the same review
comment raised (no tax-office PIT-withholding settlement account, no
`870` CIT expense account) are left out of Phase 1 deliberately — this
template is representative, not exhaustive (see the opening paragraph
of this section), and neither gap blocks any Phase 1 module the way
`490`'s absence blocked Posting Rules Engine.

`500` and `501` were added on 2026-10-16 (PR #6439 review, point 4): a
reviewer importing the chart for a service company found no natural zespół 5
target for the 4→5 reclassification, with only `550` and `552` available. This
reverses the 2026-10-12 note that two zespół 5 types were a deliberate
decision. The names follow the reviewer's description ("koszty działalności
podstawowej"); the exact `500`/`501` split, in particular the name of `501`,
is not checked against a primary source and both types can be renamed after
import. **⚠ NEEDS HUMAN CONFIRMATION** (domain expert).

Totals: 42 `LedgerAccountType` rows, 46 `LedgerAccount` rows across the
nine zespoły — deliberately leaving numbering gaps within each zespół
(e.g. `010`/`020`/`070`, not `010`/`011`/`012`) matching Kieso's own
Illustration 3.9 convention of numbering with intentional gaps "to
permit the insertion of new accounts" (see Literature & Prior Art) —
every gap here is exactly that: room for a tenant to insert their own
account after import without renumbering anything this document
created.

## API Contracts

One new HTTP route: `POST /api/ledger/accounts/import-default-chart-of-accounts`.
This section's initial draft assumed `backend/ledger/accounts/page.tsx`
already had client-side access to `commandBus` for its existing
create/update actions — checked directly during OM-18 implementation
and found false: like every other backend page in this module, it
calls REST routes under `/api/ledger/...` (via `apiCall`), never
`commandBus.execute` from the client. The **open validation point**
this section originally raised is resolved: no generic non-CRUD "run
this command" endpoint existed, so one thin route was added, following
the exact pattern `api/fiscal-periods/[id]/lock/route.ts` already
established for this situation (see File Manifest). Gated by
`ledger.accounts.manage`, matching the route's own
`metadata.POST.requireFeatures`.

The chart import uses the account creation idempotency protocol. Obtain the
epoch, issue date and requirement flag from `GET /api/ledger/idempotency`.
Send an `Idempotency-Key` for each import intent and retain it across retries,
including a page reload after a lost response. In scopes requiring keys,
a missing key returns 428. A matching replay returns the original counts.
A new attempt on an occupied chart still returns 409.

**Request**: `POST`, no body. Organization/tenant scope comes from the
caller's own session (`om_selected_org` cookie / JWT claims), same as
every other route in this module.

**Response — 200**:
```json
{ "ok": true, "createdAccountTypeCount": 42, "createdAccountCount": 46 }
```

**Errors**:

| Status | Body | When |
| --- | --- | --- |
| 422 | `{ "error": "..." }`, translated `ledger.errors.importRequiresSingleOrganization` | No single organization is selected ("All organizations", or a super admin with no selection). Unlike the module's list routes, the import never falls back to the caller's home organization. *(Added 2026-11-20.)* |
| 422 | `{ "error": "..." }`, translated `ledger.errors.importOrganizationSelectionUnavailable` | The selected organization could not be honored (deleted or not accessible). *(Added 2026-11-20.)* |
| 401 | `{ "error": "..." }` | Not authenticated. |
| 403 | `{ "error": "...", "requiredFeatures": ["ledger.accounts.manage"] }` | Caller lacks `ledger.accounts.manage` (framework-level `requireFeatures` rejection, before the route handler runs). |
| 409 | `{ "error": "..." }`, translated `ledger.errors.chartOfAccountsNotEmpty` | Chart of accounts already has account types and/or accounts. |
| 409 | `{ "error": "..." }`, translated `ledger.errors.chartOfAccountsImportConflict` | A concurrent import lost the unique-number race (see Risks & Impact Review, "Concurrent import attempts"). |
| 500 | `{ "error": "..." }`, translated `ledger.errors.internal` | Unexpected failure; logged and reported through `reportError` (`ledger.chart_of_accounts_import_failed`). |

(PR #6137 review, m2 — this section previously named the route but
gave no request/response contract, read directly from `route.ts`'s own
`openApi` doc block and `metadata`.)

## Literature & Prior Art

Per the project's `financial-spec-writing-process`, this section grounds
the decision to ship a hardcoded, non-enforced starter template against
Fowler and Hay, and adds the real-system comparison this document's
Overview and Design Decisions already lean on. All page numbers verified
against the full-text extraction (see
`financial-module-knowledge-base.md` §3 for the verification method);
this is the first document in this family to cite Kieso for a
chart-of-accounts-shape claim rather than only for recognition/
measurement rules.

**Kieso's Illustration 3.9 (ch. 3, pp. 3-12–3-13) confirms deliberate
numbering gaps are standard practice, not an implementation shortcut.**
Kieso presents a real numbered chart of accounts organized by account
type (assets in the 100s, liabilities in the 200s, and so on), with
gaps deliberately left inside each range specifically to permit the
insertion of new accounts later without renumbering anything already
in use. This document's own template (see Data Models) follows exactly
that convention at the zespół level — `010`/`020`/`070`, not
`010`/`011`/`012` — for the same reason Kieso gives: an admin who wants
to insert their own account under zespół 0 after importing this
template has numbering room to do it without renumbering anything this
document created.

**Hay, ch. 7, p. 119 — "the organization has wide latitude in setting
up the specific list" of account types — is direct, primary-source
support for treating this document's own template as a starting point
rather than an enforced structure.** Hay makes this point in the
context of ACCOUNT TYPE definitions generally: there is no universal,
externally-imposed list of account types an organization must use:
each organization defines its own. That is precisely this document's
own stance on the imported rows — every one becomes an ordinary,
editable `LedgerAccountType`/`LedgerAccount` row the moment it's
created (see Design Decisions, "Representative, not exhaustive"), not
a fixed structure the codebase enforces afterward.

**Confirmed absence: Fowler has zero "chart of accounts" mentions
anywhere in *Analysis Patterns*.** A full-text search for "chart of
accounts" across the complete book returns no matches. Fowler's
accounting chapter is about the shape of individual postings and
account roll-ups (already the source for JELD's and GL core engine's
own citations elsewhere in this knowledge base), not about how an
organization's initial set of accounts gets populated — a genuine gap
in that source for this document's specific question, not a missed
citation.

**Real-system comparison.**

- **ERPNext** (Chart of Accounts, docs.frappe.io, verified 2026-09-15):
  a genuine, honestly-recorded divergence, not a validation. ERPNext
  does the *opposite* of this document's design — it automatically
  seeds a default chart of accounts at company-creation time, and
  separately offers a "Chart of Accounts Importer" to replace that
  default, but only while "the company... doesn't have any
  pre-existing transactions" (the same precondition quote already
  informing this document's own "refuses to run against a non-empty
  chart of accounts" rule — see Design Decisions). ERPNext's choice to
  auto-seed is exactly the option this document's Alternatives
  Considered table records as rejected: GL core engine's own explicit
  Phase 1 decision not to auto-seed a chart of accounts stands, and
  this document doesn't reopen it.
- **enova365** (enova.pl, Księga Handlowa module documentation,
  verified 2026-09-15): matches this document's design closely — a
  chart of accounts is offered as an explicit, optional import at
  company setup rather than seeded automatically, from a choice of
  templates by business type, and is fully editable afterward
  ("dostosuj plan kont do swoich potrzeb" — adjust the chart of
  accounts to your needs). The choice-of-templates-by-business-type
  detail is exactly the Phase 2 parametrized-template idea this
  document defers (see Design Decisions, "Hardcoded Polish template
  data").
- **Symfonia** (finanse.wsparcie.symfonia.pl, "Krok 5: Konfiguracja
  nowej firmy," verified 2026-09-15): also matches closely — generating
  or importing a chart of accounts is presented as a recommended but
  optional step during company setup, with the same "dostosuj plan
  kont do swoich potrzeb" framing, and a caveat that some
  chart-of-accounts-adjacent settings become fixed once the first
  posting year begins — independent confirmation, from a second
  Polish-market system, of the same "don't allow changes once
  transactions exist" caution ERPNext's Importer precondition already
  raised.
- **Comarch ERP Optima**: inconclusive. Comarch's public documentation
  (pomoc.comarch.pl) didn't yield a clear, checkable statement of
  whether a default or template chart of accounts is offered at
  company setup — recorded honestly as unverified rather than forced
  into a comparison, consistent with how this same source was treated
  elsewhere in this knowledge base.

Together, enova365 and Symfonia — the two Polish-market systems this
document is most directly comparable to — both validate the
opt-in/optional/template shape this document chose, while ERPNext's
opposite (auto-seed-then-replace) choice is recorded as a deliberate,
explained divergence rather than smoothed over: this document's own
Alternatives Considered table already explains why GL core engine's
existing no-auto-seed decision isn't being reopened here.

## Migration & Deployment

No schema migration. `LedgerAccountType`/`LedgerAccount`/
`LedgerAccountGroup` already exist (#5663); this document adds one
command and its hardcoded template data as application code, not a
database change. Deployable independently of every other document in
this family — no other module needs to change for this command to
ship, and no other module breaks if this command is deployed before or
after them.

## Implementation Plan

1. Add the hardcoded Phase 1 template data (see Data Models) as a
   TypeScript module in `ledger`, following the same pattern as
   `lib/seeds.ts`'s existing `seedPolishAccountGroups` array.
2. Implement `importDefaultChartOfAccounts` as a new Command: the
   empty-chart-of-accounts precondition check, validation of the
   template data through the existing `data/validators.ts` schemas,
   the ordered insert (account types before accounts) inside one
   `withAtomicFlush` transaction, and the `buildLog`/`undo` payload
   recording every created id.
3. No module-manifest registration needed — `ledger`'s command
   auto-discovery (the `module-registry.ts` generator; see File
   Manifest) picks up `commands/importDefaultChartOfAccounts.ts`
   automatically once the file exists in the right location; the
   command is gated by the existing `ledger.accounts.manage` feature,
   the same as every other command in this module.
4. Add the button (i18n key `ledger.accounts.list.actions.importDefault`,
   pl "Zaimportuj domyślny plan kont") to
   `backend/ledger/accounts/page.tsx`, wired to call the new command
   and refresh the page's existing `DataTable` on success, surfacing
   the command's own refusal message on the precondition failure.
5. Add the thin custom write route
   `POST /api/ledger/accounts/import-default-chart-of-accounts`
   (`api/accounts/import-default-chart-of-accounts/route.ts`, gated by
   `ledger.accounts.manage`) that the button calls. The earlier open point
   (a new route or an existing generic mechanism) is resolved: no generic
   "run this command" endpoint exists, so the route follows
   `api/fiscal-periods/[id]/lock/route.ts` (see File Manifest).

## File Manifest

- `lib/ledgerAccountCrud.ts` (from #6340, extended) — the CRUD event and
  indexer configuration for `LedgerAccount` and `LedgerAccountType`, shared by
  `commands/ledgerAccounts.ts`, `commands/ledgerAccountTypes.ts` (including
  type renumbering) and the import, so the import raises the same events (see
  Events). It replaces this document's earlier `lib/crudSideEffects.ts`
  (2026-10-16), merged into #6340's module on 2026-11-20.
- `lib/defaultChartOfAccountsCounts.ts` (new, 2026-11-20) — the template's
  row counts for the confirmation dialog (see Backend Pages).
- `lib/defaultChartOfAccounts.ts` (new) — the hardcoded Phase 1
  template data (42 `LedgerAccountType` rows, 46 `LedgerAccount` rows
  across zespoły 0–8), following `lib/seeds.ts`'s existing
  `seedPolishAccountGroups` pattern.
- `commands/importDefaultChartOfAccounts.ts` (new) — the command
  itself: precondition check, validation, transactional insert,
  `buildLog`/`undo`.
- `backend/ledger/accounts/page.tsx` (modified) — one new button
  calling the new command.
- `api/accounts/import-default-chart-of-accounts/route.ts` (new) — a
  thin custom write route resolving the API Contracts section's own
  "Open validation point for implementation": `backend/ledger/
  accounts/page.tsx` has no client-side `commandBus` access (like
  every other backend page in this module, it calls REST routes under
  `/api/ledger/...`) and no existing generic "run this command"
  endpoint covers a non-CRUD, button-triggered action — resolved by
  following the same pattern `api/fiscal-periods/[id]/lock/route.ts`
  already established for exactly this situation. Gated by
  `ledger.accounts.manage`.
- No module-manifest edit needed — `ledger`'s command auto-discovery
  (the `module-registry.ts` generator, which scans each module's
  `commands/` directory) registers
  `commands/importDefaultChartOfAccounts.ts` automatically once the
  file exists in the right location; nothing lists this module's
  commands by hand for that generator to update. The original "Module
  manifest (modified)" bullet here was inaccurate — see Changelog.

## Testing Strategy

- **Refuses to run against a non-empty chart of accounts**: seed one
  `LedgerAccountType` or `LedgerAccount` row (including a soft-deleted
  scenario as the negative case — see below), call the command, assert
  it is refused with 409 (`ledger.errors.chartOfAccountsNotEmpty`) and
  writes nothing.
- **Soft-deleted rows don't block the import**: seed only
  soft-deleted (`deletedAt` set) `LedgerAccountType`/`LedgerAccount`
  rows, call the command, assert it succeeds and imports the full
  template alongside them.
- **Happy path creates the full template**: call the command against
  an empty chart of accounts, assert exactly 42 `LedgerAccountType`
  rows and 46 `LedgerAccount` rows are created, each correctly linked
  to its `accountGroupId`/`accountTypeId`, every type `number` three
  digits starting with its zespół's code and every account `number`
  starting with its type's `number`.
- **A template row that breaks a PL numbering rule fails the import**
  (added 2026-10-29, R4): with a template that contains one such row, the
  command is rejected before any write and the chart stays empty.
- **Types-only chart** (added 2026-10-29, R3): with one account type and
  no accounts, the command is refused with 409
  (`ledger.errors.chartOfAccountsNotEmpty`) and writes nothing.
- **Undo restores empty state**: call the command, then its `undo`,
  assert the chart of accounts returns to zero non-deleted
  `LedgerAccountType`/`LedgerAccount` rows.
- **Undo refuses after a posting against an imported account**: call
  the command, post a `JournalEntry` against one imported
  `LedgerAccount`, then call `undo` and assert it responds 409 with
  `ledger.errors.accountHasPostedEntriesCannotDelete`, writes nothing
  (every imported row still present and non-deleted), and the posted
  `JournalEntryLine` is untouched.
- **Undo refuses when a manually created account still uses an
  imported account type**: call the command, create a `LedgerAccount`
  manually (outside the import) whose `accountTypeId` points at one of
  the imported `LedgerAccountType` rows, then call `undo` and assert it
  responds 409 with `ledger.errors.accountTypeStillInUseCannotDelete`,
  and every imported row is still present and non-deleted.
- **Imported rows are ordinary rows afterward**: after import, call
  `updateLedgerAccountType`/`updateLedgerAccount` against an imported
  row and assert it behaves identically to a manually created row (no
  special-cased "imported" flag blocking edits).
- **Permission enforcement**: call the command as a principal without
  `ledger.accounts.manage`, assert it's rejected the same way
  `createLedgerAccountType` already rejects that principal.
- **Tenant/organization scoping**: importing in one organization
  doesn't affect another organization's (already-populated or empty)
  chart of accounts.
- **Announcements** (PR #6439 review, point 2): a successful import reports
  one `created` change per type and per account, with the `ledger` event and
  indexer configuration; a refused import reports nothing; `undo` reports
  `deleted` for every row it removes.
- **Zespół 5 content** (PR #6439 review, point 4): the template offers `500`,
  `501`, `550` and `552`, each with exactly one first account numbered
  `<type>-1`.
- **Missing account groups** (OQ-R1, added 2026-11-20): with no PL groups the
  command seeds zespoły 0-8 and imports; with some present it creates only the
  missing codes; a unique violation on `ledger_account_groups_scope_code_unique`
  from the seed is tolerated and the import succeeds; a unique violation on any
  other constraint is not swallowed.
- **Undo lock** (OQ-R2, added 2026-11-20): `undo` opens one transaction, locks
  the imported types and then the imported accounts with `PESSIMISTIC_WRITE`
  ordered by id, and only then runs the two guards (one query each).
- **Organization selection** (added 2026-11-20): the route answers 422 and runs
  nothing when no single organization is selected or the selection was
  rejected, and reports unexpected errors through `reportError`.

### Integration Coverage

Per root `AGENTS.md` ("Documentation and Specifications": integration
coverage is mandatory for every affected API path and key UI path, and
must ship in the same change) — added retroactively (PR #6137 review,
M2; the original draft had none). New file:
`packages/core/src/modules/ledger/__integration__/TC-GL-016-import-default-chart-of-accounts.spec.ts`
(renumbered from `TC-GL-005`, then from `TC-GL-006` when #6340's posting lock
protocol spec took that number, then from `TC-GL-007`, which `main` uses for the
posting integrity spec),
following this module's existing `TC-GL-00x` fixture/teardown
conventions (`.ai/qa/AGENTS.md`: self-contained fixtures, cleaned up in
`finally`, no reliance on seeded/demo data).

- **API happy path**: `POST /api/ledger/accounts/import-default-chart-of-accounts`
  against a fresh, empty organization returns 200 with
  `{ ok: true, createdAccountTypeCount: 42, createdAccountCount: 46 }`. The organization is created through Directory after initial setup (no `seedDefaults`), so this case is also the required happy-path test for OQ-R1: the import seeds the missing PL groups and succeeds (added 2026-10-29, R1).
- **409 on a non-empty chart of accounts**: seed one account first,
  call the route again, assert 409 with the translated
  `ledger.errors.chartOfAccountsNotEmpty` refusal message in the
  response body.
- **Search** (PR #6439 review): after an import, `GET /api/ledger/accounts?search=`
  finds an imported account by its number (`500-1`) and by its description.
- **Import action not offered once the chart has accounts** (PR #6439
  review): the button is absent right after a successful import and after a
  full reload.
- **403 without `ledger.accounts.manage`**: call the route as a
  principal whose role has only `ledger.accounts.view`, assert 403.
- **Types-only chart** (added 2026-10-29, R3): create one account type
  and no account; `POST` returns 409 with the
  `ledger.errors.chartOfAccountsNotEmpty` message, and the accounts page
  does not show the import button.
- **Undo versus post** (OQ-R2, added 2026-11-20): a second database
  connection holds a posting to two imported accounts open (`for share`, lines
  inserted); the undo sent through `POST /api/audit_logs/audit-logs/actions/undo`
  is still pending after a short wait, and once the posting commits it answers
  409 (`accountHasPostedEntriesCannotDelete`) with all 46 accounts still
  present. Same two-connection harness as `TC-GL-006`.
- **"All organizations"** (added 2026-11-20): with `om_selected_org=__all__`
  the route answers 422 and the tenant's organization stays empty.
- **UI path**: the button is absent entirely for a view-only principal
  (`ledger.accounts.view` only); for a principal with
  `ledger.accounts.manage`, clicking it, confirming the dialog, and
  succeeding refreshes the page's `DataTable` to show the imported
  rows.

## Risks & Impact Review

### Template drift from real-world Polish practice

- **Scenario:** The hardcoded template stops matching what a given
  tenant's accountant actually wants, or Polish market practice
  shifts.
- **Severity:** Low.
- **Affected area:** Newly imported charts of accounts only (existing
  rows created by hand are entirely unaffected).
- **Mitigation:** The template is a Phase 1 snapshot of common
  practice, not a legally mandated structure (Hay's own "wide latitude"
  point applies both to the tenant and to this document) — a tenant
  with different needs edits after import, exactly as intended.
  Nothing in this codebase reads these specific codes, so an imperfect
  template never produces incorrect behavior, only a less convenient
  starting point.
- **Residual risk:** None beyond ordinary chart-of-accounts maintenance
  a tenant would do regardless of how the rows were first created.

### A tenant expects the import to merge into an existing chart of accounts

- **Scenario:** A tenant with an already-customized chart of accounts
  runs the import expecting it to add the missing template rows
  alongside their own, rather than being refused outright.
- **Severity:** Low.
- **Affected area:** UX only — no data-integrity impact, since the
  precondition check refuses to write anything in this case.
- **Mitigation:** The precondition failure message explains exactly why
  the import was refused (see Backend Pages) rather than a generic
  error, and this document makes an explicit, documented choice not to
  support merging (see Alternatives Considered) — a tenant who wants
  some of the template still has the option of deleting their existing
  rows first, or building the specific accounts they want manually.
- **Residual risk:** A tenant who wants a genuine merge tool has no
  path to one in Phase 1; tracked as future scope only if requested
  (see Out of Scope).

### Concurrent import attempts

- **Scenario:** Two simultaneous calls to the command against the same
  empty chart of accounts both pass the precondition check before
  either writes.
- **Severity:** Low.
- **Affected area:** The losing request's response only — not data
  integrity: see Mitigation.
- **Mitigation:** The database's own partial unique indexes
  (`ledger_account_types_scope_number_unique` /
  `ledger_accounts_scope_number_unique`, #6340) prevent a duplicate set
  of rows; the loser's `flush` fails on a number unique violation
  instead. The command catches that violation and re-throws its own
  409 refusal (`ledger.errors.chartOfAccountsImportConflict` — a
  distinct key from the precondition check's own
  `chartOfAccountsNotEmpty`, whose `{{typeCount}}`/`{{accountCount}}`
  placeholders would read the stale pre-write counts this call itself
  observed, which is wrong here, not just imprecise) instead of letting
  that violation surface as a raw 500 (PR #6137 review, m1 —
  previously this section said the worst case was "a duplicate set of
  rows" and didn't say what the loser actually sees; before this fix
  the implementation did let that violation surface as a raw 500).
- **Residual risk:** Acceptable for an admin-triggered, low-frequency
  action; not worth a dedicated locking mechanism in Phase 1.

### Undo races a posting against an imported account

- **Scenario:** `undo` checks that no imported account has posted lines,
  a posting to one of them commits, and `undo` then soft-deletes the
  account. The posted lines reference a soft-deleted account, and no
  database constraint stops it.
- **Severity:** High.
- **Affected area:** Ledger integrity of the organization that undoes an
  import while postings run.
- **Mitigation:** Decision OQ-R2: one transaction that locks the
  imported rows in a fixed order, runs both guards and soft-deletes, plus
  an executable undo-versus-post contender test.
- **Residual risk:** None known. Implemented in #6439 (2026-11-20): undo
  locks the imported types, then the imported accounts, `for update` in id
  order, and checks both guards under those locks in the same transaction.
  Posting takes `for share` on accounts only, and every other ledger command
  locks type before account, so no lock cycle exists. `deleteLedgerAccountType`
  (#6340) still takes no lock; that is #6340's scope, not this document's.

### Import in an organization created after setup

- **Scenario:** An organization created in Directory has no PL account
  groups, because only `seedDefaults` creates them. Without the OQ-R1
  decision every import there would end in 409
  `chartOfAccountsGroupsNotSeeded` (the behaviour of #6439 before 2026-11-20), and the
  button is offered anyway.
- **Severity:** High (the feature does not work for these organizations).
- **Affected area:** Every organization created after initial setup.
- **Mitigation:** Decision OQ-R1: the import seeds missing PL groups
  itself.
- **Residual risk:** None known. Implemented in #6439 (2026-11-20).

## Decisions on the PR #6137 re-review of 2026-10-29 (OQ-R1, OQ-R2)

Both were recorded as open questions on 2026-10-29 and are settled below
by the author after checking the code of #6340 and #6439. Owner
confirmation was not requested. #6439 implements both since 2026-11-20.

### OQ-R1 — where PL account groups come from in organizations created after setup

- **Facts.** #6340 (`setup.ts:13`, head `c47359dd18`) seeds the groups
  only through `seedDefaults`. Organizations created in Directory
  (`POST /api/directory/organizations`) do not run that hook, and no
  ledger subscriber on organization creation exists. #6439's fixture
  `seedAccountGroupInDb` exists because "a throwaway organization created
  by a spec does not get the seeded Polish groups".
- **Options.** (a) The import calls the ledger-owned, idempotent
  `seedPolishAccountGroups(em, scope)` inside its own transaction before
  the precondition check. (b) `ledger` provisions the groups whenever an
  organization is created (a subscriber or hook, which belongs with
  #6340).
- **Decision.** (a): the import calls the ledger-owned
  `seedPolishAccountGroups(em, scope)` inside its own transaction before
  the precondition check. It is idempotent (creates only missing codes).
  `ledger_account_groups_scope_code_unique` means a concurrent seed fails
  instead of duplicating, so the import treats a unique violation from the
  seed as "already exists" and re-reads. A unique violation aborts the
  enclosing Postgres transaction, so the seed runs in a nested transaction
  (a savepoint) for the import to continue after it. The "this document
  never creates a `LedgerAccountGroup` row" claim and the
  `chartOfAccountsGroupsNotSeeded` error go. A happy-path test for an
  organization created after initial setup is required.

### OQ-R2 — undo and delete atomic against posting

- **Facts.** #6340's `deleteLedgerAccount` holds `PESSIMISTIC_WRITE` on
  the account through check and delete, and `postJournalEntry` takes
  `PESSIMISTIC_READ` (`for share`) on the accounts it posts to, in id
  order; the lock order everywhere in #6340 is type → accounts by id.
  #6439 runs its undo guards as plain counts before a separate write
  transaction (`importDefaultChartOfAccounts.ts:367-388`, then `:393`).
- **Decision.** `undo` runs in one
  transaction that locks the imported account types and then the
  imported accounts with `PESSIMISTIC_WRITE`, each in id order (matching
  #6340's type → accounts order), evaluates both guards with that
  transaction's entity manager, soft-deletes, and only then commits. A
  posting that arrives during undo waits, and is then refused because the
  account is deleted; an undo that arrives during a posting waits and is
  then refused by the posted-entries guard. Required tests: an executable
  undo-versus-post contender test on a real second connection (the
  two-connection harness of #6340's lock-protocol integration test), in
  addition to the two sequential refusal tests. This matches the lock
  order in #6340: account type, then account (`updateLedgerAccount`, and
  `createLedgerAccount` since `e22d963`; `deleteLedgerAccount` locks only
  the account it deletes).

### No impact on existing modules

- **Scenario:** JELD or Posting Rules Engine behave differently
  depending on whether a `LedgerAccount`/`LedgerAccountGroup` row was
  created by hand or by this import.
- **Severity:** None — included for completeness, not because a real
  risk was found.
- **Affected area:** N/A.
- **Mitigation:** Both modules already consume `LedgerAccount`/
  `LedgerAccountGroup` rows regardless of origin; this document changes
  nothing about how either module reads those rows.
- **Residual risk:** None identified.

## Out of Scope

- **Phase 2: wiring the import into the organization-creation/
  onboarding wizard**, so a new organization can choose to start with
  this template at setup time instead of (or in addition to) through
  the manual button this document adds — matching how ERPNext,
  enova365, and Symfonia all surface a chart-of-accounts choice during
  setup (see Literature & Prior Art). Deliberately deferred, not
  dropped: this alternative is kept visible here and in Design
  Decisions specifically so whoever picks up onboarding-wizard work
  next sees it as a planned extension of this document rather than a
  closed question. Phase 2 would also be the natural point to revisit
  whether the precondition should instead run automatically as part of
  organization creation (when the chart of accounts is guaranteed
  empty by construction) rather than as a user-facing refusal.
- **Multiple selectable templates / parametrized templates by business
  type** (the way enova365 and Symfonia both offer). This document
  ships exactly one hardcoded Polish template; a tenant who wants a
  different starting point edits after import today. A `templateId`
  input and a small library of templates is a natural Phase 2
  extension once real usage shows which variations tenants actually
  want.
- **Multi-country / pluggable chart-of-accounts templates**
  (`IChartOfAccountsTemplate`-style, per SPEC-024's aspirational,
  since-diverged-from plugin contract). Explicitly scoped out by the
  user's own decision for this document (see the Open Questions this
  document's drafting process resolved): Phase 1 is PL-only and
  hardcoded, not a pluggable framework for other jurisdictions.
- **Merging a template into an existing, customized chart of
  accounts.** See Alternatives Considered — defining correct merge
  semantics is a real, harder problem this document doesn't attempt to
  solve.

## Final Compliance Report

**Compliance Matrix** (against root/`packages/core` `AGENTS.md` and
`om-spec-writing`'s Quick Rule Reference):

| Rule | Status |
| --- | --- |
| No new entity without a documented reason | Compliant — explicitly zero new entities (see Architecture, "Entities") |
| Commands go through `commandBus`, own their transaction/undo | Compliant — see Architecture, "Commands" |
| Permission checks reuse existing features where the action is equivalent in kind | Compliant — reuses `ledger.accounts.manage`, no new permission string |
| Phase 1/Phase 2 scope discipline (data model + manual trigger first, automation later) | Compliant — matches this family's established convention (see Design Decisions, "Opt-in only") |
| Open Questions gate | Compliant — both open questions (scope: PL-only vs. pluggable; seeding model: opt-in button vs. onboarding-wizard-first) were put to the user with researched options and resolved explicitly before drafting began |
| Literature grounding present, primary-source verified | Compliant — see Literature & Prior Art; three sources checked (Kieso, Hay, Fowler), one absence explicitly recorded |
| Real-system comparison present | Compliant — ERPNext, enova365, Symfonia checked; Comarch recorded as inconclusive rather than forced |

**Internal Consistency Check:** Cross-checked against GL core engine
(#5663) — this document's Entities section treats `LedgerAccountGroup`
as ledger-owned reference data: the import never modifies an existing
group row, and it provisions missing PL groups through the ledger-owned
`seedPolishAccountGroups` instead of assuming that every organization was
seeded at setup (OQ-R1). Its Design
Decisions correctly builds on, rather than reopens, #5663's own
no-auto-seed decision. Cross-checked against JELD and Posting Rules
Engine — both are named in this document's own Related header as
consumers of the rows this document helps populate, and neither
document's own text needed a change beyond the annotation each already
received (see Changelog, 2026-09-15 cont.). Cross-checked against
Fixed Assets (#6014) — **found and fixed one real defect**: the
initial Data Models draft combined tangible/intangible accumulated
depreciation into one `070` account and had no `072` impairment
account at all, contradicting Fixed Assets' own 2026-09-09 correction
(a dedicated `ledgerAccumulatedImpairmentAccountId`, sourced from a
real accounting-team-supplied reference chart of accounts). Corrected
by splitting `070`/`071` and adding `072` — see Data Models and
Changelog. Cross-checked against the knowledge base's §2 conventions —
no new tagging mechanism, no new control-account pattern, no new
event declaration (the import raises the existing CRUD events, see Events);
nothing to add to §2.

**Verdict:** Compliant (refreshed 2026-11-20). #6439 implements the whole design.

- **Implemented in #6439:** the template (42 types, 46 accounts), the `importDefaultChartOfAccounts` command in one transaction with one undo entry, validation of every template row through the Zod schemas of `createLedgerAccountType`/`createLedgerAccount` and through the PL numbering rules (`checkTypeNumber`, `accountNumberFitsType`), provisioning of missing PL groups inside the import (OQ-R1), the refusal when either total is nonzero, the 409 for a concurrent import (`*_scope_number_unique`), undo in one locking transaction against posting (OQ-R2), the thin POST route (422 without a single selected organization, unexpected errors reported to telemetry), and the button gated by `ledger.accounts.manage` and shown only while both the accounts and the account-types totals are zero (R3).
- **Integration spec `TC-GL-016`** (numbered `TC-GL-011` until 2026-12-08): run locally on 2026-11-30 against a built app and a throwaway PostgreSQL database (see Changelog 2026-11-30); unit and BDD suites pass.

Updated through four rounds of external review (see Changelog).

## Changelog

### 2026-12-26

- #14395 stores the import receipt in the same transaction as the chart and reuses the pending key on retry.

### 2026-12-08 — integration spec renumbered to TC-GL-016

- `TC-GL-011` to `TC-GL-014` are used by the ledger reporting follow-up (account balances, trial balance, account-create `Idempotency-Key`) and `TC-GL-015` by the import's own `Idempotency-Key` spec, so the import spec becomes `TC-GL-016-import-default-chart-of-accounts.spec.ts`. Nothing else in the spec changes.

### 2026-11-30 — integration spec renumbered to TC-GL-011, test password meets the new policy

- The integration spec is now `TC-GL-011-import-default-chart-of-accounts.spec.ts`: `main` already has `TC-GL-007-posting-integrity.spec.ts`, and `TC-GL-010` is taken by the posted-entries-since branch.
- Its test users use `QaValid1!Pass` (13 characters), as `TC-GL-001` and `TC-GL-002` do. The 11-character password was refused with 400 after the password policy minimum became 12 (PR 10543), which failed three tests before they reached the import.

### 2026-11-20 — #6439 implements OQ-R1, OQ-R2, R3, R4

- **OQ-R1**: the import seeds missing PL groups in a savepoint of its own
  transaction; `chartOfAccountsGroupsNotSeeded` is gone from code and locales.
- **OQ-R2**: undo locks types then accounts (`for update`, id order) and
  checks both guards in the same transaction; Risks updated to "none known".
- **R3**: the page reads the account-types total as well and hides the button
  until both totals answered zero.
- **R4**: the template is checked against the PL numbering rules before the
  transaction; a broken row fails with an internal error and writes nothing.
- **Route**: 422 when no single organization is selected (no fallback to the
  home organization) or the selection was rejected; unexpected errors go to
  `reportError`. API Contracts updated.
- **Files**: the CRUD event/indexer config lives in #6340's
  `lib/ledgerAccountCrud.ts` (replacing `lib/crudSideEffects.ts`); new
  `lib/defaultChartOfAccountsCounts.ts`. The integration spec is `TC-GL-007`.
- Final Compliance Report verdict: compliant.

### 2026-11-03 — PR #6137 re-review (@haxiorz, 2026-10-31): S1

- **S1** (minor). The Final Compliance Report separates what #6439
  implements from what this document requires on top of it (OQ-R1, OQ-R2,
  R3 and the runtime PL numbering checks). The Overview, the Proposed
  Solution summary, the Data Models note and the Internal Consistency
  Check no longer say that groups are seeded into every organization or
  that `LedgerAccountGroup` is read-only and already seeded; they point to
  OQ-R1. No design or behaviour change.

### 2026-10-29 (cont.) — OQ-R1 and OQ-R2 settled

- OQ-R1 and OQ-R2 settled by the author after checking the code of #6340
  and #6439; owner confirmation not requested. The section "Open
  Questions" is now "Decisions on the PR #6137 re-review of 2026-10-29".
- **OQ-R1.** The import seeds missing PL groups itself
  (`seedPolishAccountGroups`, in a savepoint; a unique violation on
  `ledger_account_groups_scope_code_unique` means "already exists").
  Entities, Commands, API Contracts (the `chartOfAccountsGroupsNotSeeded`
  row removed), Integration Coverage and Risks updated.
- **OQ-R2.** Undo in one transaction, `PESSIMISTIC_WRITE` on the imported
  types then accounts in id order, as the working decision stated; lock
  order compared with #6340.
- Verdict stays "Not yet fully compliant": decisions settled, not yet
  implemented in #6439.

### 2026-10-29 — PR #6137 re-review (@haxiorz, `5693531745`): R1–R4 and the changelog order

- **R1** (major). The claim that missing PL groups are unreachable is
  corrected: organizations created in Directory have none. Where they
  should come from is Open Question OQ-R1, with a working decision (the
  import seeds missing groups itself), ⚠ NEEDS HUMAN CONFIRMATION. Risk
  added.
- **R2** (major). Undo against posting: Open Question OQ-R2, with a
  working decision (one transaction, `PESSIMISTIC_WRITE` on the imported
  types then accounts in id order, guards and soft-delete under the
  locks, an executable contender test), ⚠ NEEDS HUMAN CONFIRMATION. Risk
  added.
- **R3** (minor). The import button is offered only when both the
  account and the account-type totals are zero, and stays hidden until
  both reads have answered; types-only command, API and UI cases added.
- **R4** (minor). Entities, Commands (Write, Validation, Concurrent
  imports), Data Models, API Contracts, Risks and Testing use #6340's flat
  model: `number` instead of `slug`, no `parentAccountTypeId` /
  `parentAccountId`, indexes `*_scope_number_unique`. Validation requires
  the PL numbering rules (`checkTypeNumber`, `accountNumberFitsType`); the
  template satisfies them (42 types, 46 accounts, checked 2026-10-29).
  The non-empty-chart test asserts 409, and step 5 names the thin POST
  route.
- **N1** (nit). Changelog entries are back in newest-first order.

### 2026-10-23 — account currency of the foreign-currency bank account

- `LedgerAccount` has an optional `currencyId` (#5663, 2026-10-23). The import
  does not set it, including on `130-2`; the account currency is set later and
  is immutable once the account has posted lines. No change to the template,
  the command or its permissions. Marked ⚠ as an autonomous default. Not yet
  reviewed by a maintainer.

### 2026-10-16 — PR #6439 review (@lchrusciel): template 42/46, zespół 5, events, button

The review of #6439 (checked against `5ea612557e`) found, importing the chart
on a fresh organization, that every number needed for a service company was
there, and raised five points. This spec now matches the implementation
(`a09415a24`):

- **Button** shown only while the chart has no accounts (Backend Pages).
- **Events**: the import raises `created` for every row, `undo` raises
  `deleted`; the section "None emitted in Phase 1" is replaced (Events).
- **Translations**: de/es/ko were still English and said 39/43; the confirm
  text now takes its counts from the template.
- **Template**: `500` and `501` added to zespół 5, totals 40/44 → **42/46**.
  This reverses the 2026-10-12 note that two zespół 5 types were deliberate.
  The name of `501` is unverified (⚠ NEEDS HUMAN CONFIRMATION, see Data Models).
- **Branch**: labels and the `develop` conflict are repository housekeeping, no
  spec change. A dry-run merge with `develop` showed no conflicts on 2026-10-16.
- The integration test file is `TC-GL-006` (renumbered when the GL core engine
  took `TC-GL-005`); the body now says so, earlier changelog entries keep the
  number they had at the time.

### 2026-10-12 — 490 `normalBalance` changed from DEBIT to CREDIT

Found while testing the Posting Rules Engine end to end in a local demo:
the engine's spec describes the clearing account's engine-posted balance
as a credit balance (it debits the zespół 5 account and credits `490`),
while this template had `490` as `DEBIT`, justified as a formality since
the account clears to near zero. Because `normalBalance` is immutable once
an account of the type has posted entries, and later balance reports would
show the account with an inverted sign, it was changed to `CREDIT` in the
Data Models table and in #6439's `lib/defaultChartOfAccounts.ts`. Totals
(40 types / 44 accounts) are unchanged. Also noted: this template ships
only two zespół 5 types (`550`, `552`) and stays "representative, not
exhaustive" — a deliberate decision, not a gap; the Posting Rules settings
page tells the user when the chart has no account of class 4 or class 5 at all.
(The sign of 490 is a team decision, see Data Models.)

### 2026-10-12 (cont. — sign of 490 closed as a team decision)

The ⚠ marker on the `CREDIT` sign of `490` is replaced by an explicit note that
it is a team decision: the Act does not prescribe account numbers or normal
balances, and the sign follows the engine's posting direction (the engine credits
`490` for every class 4 posting). No external accounting source was consulted.

### 2026-09-28 (cont. — M2, m1, m2, m3, m4, and all four PR #6137 review nits resolved)

External review (PR #6137, review by AHKSammich, 2026-09-26) raised six
points beyond M1 (resolved above). All six resolved in this pass:

- **M2** (no integration coverage): added an Integration Coverage list
  to Testing Strategy and a new
  `TC-GL-005-import-default-chart-of-accounts.spec.ts` integration
  test covering the API happy path, the 409 non-empty-chart refusal,
  the 403 missing-permission refusal, and the button's UI path (hidden
  for view-only, table refresh on success).
- **m1** (concurrent-import risk described incorrectly): Risks &
  Impact Review, "Concurrent import attempts" now says what actually
  happens — the loser's `flush` fails on a slug unique-index
  violation, which the command now catches and maps to its own 409
  refusal (`ledger.errors.chartOfAccountsImportConflict`; previously it
  would have surfaced as a raw 500). Reworked
  the whole Risks & Impact Review section into `.ai/specs/AGENTS.md`'s
  required Scenario/Severity/Affected area/Mitigation/Residual risk
  shape while fixing this (also closes the "no severity/residual-risk
  fields" nit below).
- **m2** (spec out of date with the implemented contract): Commands
  now says the precondition throws a 409 conflict, not "fails
  validation"; documented the previously-unmentioned
  `ledger.errors.chartOfAccountsGroupsNotSeeded` failure path; API
  Contracts now gives the actual request/response/status-code
  contract, read directly from `route.ts`'s own `openApi` doc block.
- **m4** (unmerged dependencies, private references): added a Merge
  order note under Related stating every linked/referenced sibling
  spec (including `2026-09-17-deferred-revenue.md` and the knowledge
  base, both referenced later in this document but not in its Related
  header) lives only on its own branch — none are on `develop` yet —
  and this document's own merge order (after #5663, together with or
  before #6439); and clarified that "OM-16"-"OM-20" are this project's
  internal Jira keys and `financial-spec-citation-check`/
  `financial-spec-writing-process` are this project's internal process
  guidelines, neither in this repository.
- **Nits**: the button label is now described as the
  `ledger.accounts.list.actions.importDefault` i18n key (Backend
  Pages, Implementation Plan) rather than a hardcoded Polish string,
  matching what #6439 actually ships; Changelog entries below are now
  in correct chronological order (newest first — this entry included);
  Final Compliance Report verdict refreshed to reflect the
  implementation and both review passes rather than still reading
  "First-draft complete."
- **m3** (template contradicted Posting Rules Engine's own requirement
  for technical account 490, and had payroll/tax gaps): confirmed
  against `2026-09-06-posting-rules-engine.md` directly (it requires
  account 490, "Rozliczenie kosztów," for the zespół 4→5
  reclassification) and against this document's own template
  (`lib/defaultChartOfAccounts.ts`, #6439): no `490` row existed.
  Decision (Mikołaj, 2026-09-28): add it rather than document an
  exclusion. Added `LedgerAccountType` `490` / Rozliczenie kosztów /
  DEBIT with one child account, `490-1`, to zespół 4 in both the spec's
  Data Models and #6439's `lib/defaultChartOfAccounts.ts`; totals
  updated from 39/43 to 40/44 `LedgerAccountType`/`LedgerAccount` rows
  throughout this document, its i18n strings (`en.json`/`pl.json`
  `confirmImportDescription`), the route's `openApi` doc text, and
  every hardcoded count in #6439's own unit tests and the new
  `TC-GL-005` integration test (numbered `TC-GL-004` when written; renumbered 2026-10-12 because the General Ledger core engine PR uses `TC-GL-004` for its fiscal-period overlap test). The payroll/tax gaps (no tax-office
  PIT-withholding settlement account, no `870` CIT expense account)
  are left out of Phase 1 deliberately — this template is
  representative, not exhaustive (see Data Models' opening paragraph),
  and neither gap blocks any Phase 1 module the way `490`'s absence
  blocked Posting Rules Engine.

### 2026-09-28 — M1 resolved: undo now enforces the same posted-entries/dependent-row guards as ordinary delete

External review (PR #6137, review by AHKSammich, 2026-09-26) found that
the undo contract described in Design Decisions ("One command, one
transaction, one undo") and implemented in #6439 soft-deletes every
imported row unconditionally, bypassing the `accountHasPostedEntries`/
dependent-type checks ordinary `deleteLedgerAccount`/
`deleteLedgerAccountType` already enforce (`commands/
ledgerAccounts.ts`) — confirmed directly against #6439's
`commands/importDefaultChartOfAccounts.ts`, whose `undo` had no such
check. Fixed: Architecture > Commands > Undo and the "One command, one
transaction, one undo" Design Decision now both state that `undo`
checks the same two guards before soft-deleting, and refuses the whole
call (409, reusing `ledger.errors.accountHasPostedEntriesCannotDelete`
/ `ledger.errors.accountTypeStillInUseCannotDelete`) if either trips.
Added two new Testing Strategy cases covering both refusal paths.

### 2026-09-24 (cont. — Implementation Plan / API Contracts corrected post-implementation)

Two more stale-text findings, same class as the File Manifest gap
above, caught during a full re-verification of this document's scope
against the finished implementation and Jira (OM-16–OM-20):

- **Implementation Plan, step 3** still said "Register the new command
  in `ledger`'s module manifest" — the same auto-discovery correction
  already made to File Manifest, just never carried back to this
  section. Corrected.
- **API Contracts** still said "No new HTTP routes" and that
  `backend/ledger/accounts/page.tsx` "already has client-side access
  to `commandBus`" — both written before implementation, both checked
  directly against the real page code (`apiCall` to a REST route, not
  `commandBus.execute`) and confirmed false. Corrected to describe the
  route that was actually added, resolving the open validation point
  this section itself raised.

No scope change — both are wording corrections to match work already
completed and already closed in Jira, not new requirements.

### 2026-09-24 (cont. — File Manifest gap found and fixed during OM-18 implementation)

- While implementing OM-18 (the backend-page button), resolved this
  document's own "Open validation point for implementation" (API
  Contracts) by adding one new thin route,
  `api/accounts/import-default-chart-of-accounts/route.ts`, following
  the same pattern `api/fiscal-periods/[id]/lock/route.ts` already
  established in this codebase for a non-CRUD, button-triggered
  command. The File Manifest never anticipated this file at all — it
  only listed `backend/ledger/accounts/page.tsx` (modified) and
  "Module manifest (modified)" — even though the API Contracts section
  itself already flagged that a new route might be needed. Added the
  route file to the File Manifest.
- Also checked the File Manifest's "Module manifest (modified)" bullet
  directly against the real codebase (per
  `financial-spec-citation-check`) rather than accepting it at face
  value: `ledger`'s commands are registered by the `module-registry.ts`
  generator scanning each module's `commands/` directory automatically
  (confirmed by the absence of any file that imports
  `commands/ledgerAccountTypes` or similar commands by hand, besides
  test/validator files) — no module manifest file exists to hand-edit
  for this. The bullet was inaccurate from the first draft; corrected
  to say so explicitly instead of removing it silently.
### 2026-09-24 (cont. — arithmetic error in the totals corrected before OM-16 implementation)

- While starting implementation (OM-16, `lib/defaultChartOfAccounts.ts`),
  counted every row in the Data Models tables directly rather than
  trusting the document's own summary numbers (per
  `financial-spec-citation-check`'s verification standard) and found a
  real, one-off arithmetic error: File Manifest, Testing Strategy, and
  the previous Changelog entry all stated 38 `LedgerAccountType` / 42
  `LedgerAccount` rows, but the Data Models section's own "Totals:" line
  already correctly said 39/43 — and a direct recount of every zespół's
  own table (zespoły 0 through 8) confirms 39/43 is the number that
  actually matches the template as specified, not 38/42.
- The error predates the 070/071/072 split fix, not just this document's
  arithmetic after it: the previous Changelog entry claimed that fix
  moved the totals "from 36/40 to 38/42," but recomputing the pre-split
  template (070 combined, no 072) gives 37/41, not 36/40 — the same
  off-by-one existed before that fix and was carried through it
  unnoticed.
- Fixed File Manifest, Testing Strategy, and the previous Changelog
  entry's numbers (now 37/41 to 39/43) to match the Data Models table,
  which was correct all along and needed no change itself.

### 2026-09-15 (cont. — cross-spec consistency pass against every sibling spec; one real defect found and fixed)

- Per the user's own request to check whether any other spec in this
  family needed updating relative to this new document (and vice
  versa), read every sibling spec directly (GL core engine, JELD,
  Posting Rules Engine, Accounts Payable, GL account balances, AR
  sales-invoice-GL-posting, Fixed Assets) rather than relying on the
  knowledge base's summary of them, per `financial-spec-citation-check`.
- **Found and fixed a real defect in this document, not in a sibling
  spec**: the original Data Models draft modeled `070` as one combined
  "Umorzenie środków trwałych oraz wartości niematerialnych i prawnych"
  account and had no `072` account at all. Fixed Assets'
  own 2026-09-09 Changelog entry ("dedicated accumulated-impairment
  account, corrected against a reference chart of accounts") already
  established, against a real accounting-team-supplied wzorcowy plan
  kont, that Polish practice keeps `070` (Umorzenie środków trwałych),
  `071` (Umorzenie wartości niematerialnych i prawnych), and `072`
  (Odpisy aktualizujące — impairment) as three genuinely separate
  accounts — and `FixedAsset.ledgerAccumulatedImpairmentAccountId`
  already expects `072` to exist as a real, importable account. Split
  `070`/`071` and added `072`; totals updated from 37/41 to 39/43
  `LedgerAccountType`/`LedgerAccount` rows throughout (Data Models,
  Testing Strategy, File Manifest). This is exactly the kind of
  external-reference correction Fixed Assets' own Changelog entry
  flagged as uncatchable by reading either spec alone — only surfaced
  by actually cross-checking the two documents' account-numbering
  claims against each other.
- **Posting Rules Engine** (#6015) — its own Out of Scope already names
  "a general chart-of-accounts import mechanism... a distinct,
  `ledger`-owned feature this module depends on existing... but does
  not itself build," added 2026-09-14. Added an **Update (2026-09-15)**
  annotation there pointing to this document, while explicitly
  recording that this document is *narrower*, not a full match: that
  bullet describes bulk-loading a *tenant's own arbitrary* numbering
  (e.g. from an Excel "plan kont"), while this document ships exactly
  one fixed, hardcoded template — the general "import your own
  existing chart" capability that bullet describes remains unbuilt and
  still out of scope everywhere in this project.
- **GL core engine** (#5663) — its Module Setup section states "no
  default chart of accounts... is seeded; tenants build their own" as
  a plain architecture fact, not a flagged deferred item, so no
  correction was needed there; added a one-line forward-pointer to
  this document for discoverability, matching that document's existing
  convention of annotating related follow-up specs in place.
- **JELD, Accounts Payable, GL account balances, AR sales-invoice-GL-
  posting** — read in full; none make an account-numbering or
  seeding claim this document's template contradicts or duplicates
  (AP/AR both confirm the existing "accountant configures via Module
  Config, no auto-picked account" pattern this document is fully
  compatible with — it only makes more accounts available to pick
  from). No changes needed to any of the four.

### 2026-09-15 (initial draft)

- New document, `financial-spec-writing-process` applied from the
  start (unlike every prior document in this family, which received
  Literature & Prior Art / real-system comparison as a later
  enrichment pass — this is the first document in this family to carry
  both from its very first draft).
- Step 1 (cross-spec consistency): confirmed no existing spec, branch,
  or PR already covers this; found GL core engine's own explicit,
  load-bearing "no default chart of accounts is seeded; tenants build
  their own" Phase 1 decision, and SPEC-024's aspirational, since-
  diverged-from `IChartOfAccountsTemplate` plugin contract — surfaced
  both to the user as genuine, consequential Open Questions rather than
  guessed: (1) scope — PL-only hardcoded template vs. a pluggable
  multi-country framework, resolved as PL-only hardcoded; (2) seeding
  model — resolved as Phase 1 opt-in command + button on the existing
  backend page (no change to GL core engine's `onTenantCreated`
  behavior), with the onboarding-wizard-integration alternative
  explicitly tracked in Phase 2/Out of Scope rather than dropped, per
  the user's own explicit instruction to keep it visible.
- Step 2 (literature grounding): confirmed Kieso Illustration 3.9 (ch.
  3, pp. 3-12–3-13, deliberate numbering gaps); confirmed Hay ch. 7,
  p. 119 ("wide latitude" in setting up account types); confirmed
  Fowler has zero "chart of accounts" mentions anywhere.
- Step 3 (real-system comparison): ERPNext recorded as a genuine,
  honestly-documented divergence (auto-seed-then-replace, the opposite
  of this document's design); enova365 and Symfonia both confirmed as
  close matches to this document's opt-in/template/customizable-after
  design; Comarch recorded as inconclusive.
- Step 4 (`om-spec-writing` structure): full document drafted following
  the standard section order, Open Questions gate satisfied via
  explicit user confirmation on both questions raised in Step 1.
- Step 5: this document's own entry added to
  `2026-09-08-financial-module-knowledge-base.md` (module map row, new
  Tier 2/Tier 3 citation entries for Kieso Illustration 3.9 and Hay p.
  119, new Tier 4 real-system entry, dated Changelog entry) — see that
  document's own Changelog for the mirrored entry.
