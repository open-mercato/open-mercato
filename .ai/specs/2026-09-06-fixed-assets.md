# Fixed Assets — asset register, depreciation, OT, RMK

**Related:** [General Ledger core engine](2026-08-18-general-ledger-core-engine.md)
(the posting engine this spec books into — not yet merged, PR #5663;
`LedgerAccount.parentAccountId` is defined there for the chart-of-accounts
hierarchy), [Accounts Payable](2026-09-06-accounts-payable.md)
(the usual asset-entry source — purchase from a vendor; PR #5962), [Journal Entry Line Dimension](2026-09-06-journal-entry-line-dimension.md)
(a Phase 2 prerequisite for `transferAsset`/MPK — built as a separate,
earlier document, not part of this spec; PR #5972), [Posting Rules Engine](2026-09-06-posting-rules-engine.md)
(an independent downstream consumer of the same `ledger.journal_entry.posted`
event this spec's depreciation postings emit — see Architecture → Events; PR #6015)

> **Review status (2026-11-20).** This is a design-only revision.
> Implementation still requires the accounting, financial and security
> decisions and ledger prerequisites recorded below, plus independent
> review and human QA where required.

## TLDR

**Key Points:**
- An asset register, a depreciation schedule, an OT document (asset
  acceptance/put-into-service), an LT document (asset disposal/retirement),
  and monthly depreciation accrual + RMK (rozliczenia międzyokresowe kosztów
  — accrued/deferred costs), posting to GL.
- Identified as new scope from the event-storming wall (HS-05), outside
  #5663's original Month 1-3 categorization. Closes two High-priority gaps
  SPEC-024's feature matrix flags against the pre-existing draft:
  capitalization thresholds (low-value assets) and disposal/retirement.

**Scope:**
- Asset register (`FixedAsset`) with its own acquisition, depreciation and
  ledger-account fields — not just a tag on `LedgerAccount.parentAccountId`.
- Straight-line depreciation, materialized as a schedule, accrued through a
  manual trigger, over the acquisition value net of an optional
  salvage/residual value.
- Low-value asset one-time write-off (art. 32 ust. 6 Ustawy o rachunkowości),
  threshold configurable per organization, defaulting to the 10 000 PLN tax
  threshold (art. 22f ust. 3 ustawy o PIT).
- Disposal (LT document) removing an asset's gross value and accumulated
  depreciation from the ledger and booking the resulting gain/loss.
- Manual and AP-linked asset entry.
- Impairment (odpis aktualizujący z tytułu trwałej utraty wartości) and
  its mandatory reversal when the cause ceases — art. 32 ust. 4 and art.
  35c Ustawy o rachunkowości.

**Concerns (if any):**
- **Impairment reversal is mandatory under Polish law, unlike US GAAP.**
  Art. 35c UoR requires reversing a write-down once its cause ceases; a
  design lifted from Kieso's *Intermediate Accounting* (which prohibits
  restoration for an asset held for use) would be legally wrong here — see
  Design Decisions, Impairment.
- Tax depreciation (a second, CIT/PIT schedule diverging from book
  depreciation) is deliberately deferred to Phase 2 — this spec's schedule
  is book-only. See Out of Scope.
- `transferAsset` (MPK reassignment) and `revalueAsset` both wait on the
  `journal_entry_line_dimensions` table (a separate, earlier document) and
  are Phase 2.

## Overview

Module id: `fixed_assets`.

Every organization that owns machinery, vehicles, computers, or office
equipment needs to track what it owns, what it's worth net of use, and when
it stops owning it. Today nothing in Open Mercato models this: `ledger`
(#5663) gives every module a place to post double-entry transactions, but it
has no concept of an asset with an acquisition date, a useful life, and a
depreciation schedule — `LedgerAccount.parentAccountId` only models where an
account sits in the chart-of-accounts hierarchy, not what a specific physical
asset is worth today. `accounts_payable` records what a vendor invoice owes,
not what was bought with it.

This spec builds the missing register and its lifecycle: acquire (`OT` —
przyjęcie środka trwałego do używania), depreciate on a schedule, and dispose
(`LT` — likwidacja środka trwałego), each producing the journal entries
`ledger` expects. Depreciation expense lands in zespół 4 (costs by nature)
the same account-group check Posting Rules Engine already uses for
Accounts Payable's cost lines, so mechanically it reclassifies to zespół 5
the same way — with one caveat worth stating plainly, not glossing over:
Posting Rules Engine's own spec scopes its Phase 1 explicitly to
"AP only as the cost source," naming Fixed Assets' *own* Phase 2 as when
that integration is expected to be exercised — see Architecture → Events
for the full reasoning and what Phase 1 actually commits to here.

> **Market Reference**: GnuCash's business-accounts module and Odoo's
> `account_asset` were both consulted for the asset-lifecycle shape
> (register → depreciation schedule → disposal). Adopted: a materialized
> depreciation schedule generated at acceptance rather than computed on
> read (matches this codebase's own `JournalEntry` append-only philosophy
> more closely than either reference implementation, which both allow
> schedule rows to be regenerated in place). Rejected: Odoo's single
> `account.asset` model that also serves as the depreciation *method*
> configuration object — this spec keeps the asset register
> (`FixedAsset`) and the depreciation calculation strategy
> (`DepreciationCalculator`, SPEC-024) separate, so a Phase 2
> declining-balance method is an additional strategy, not a rewrite of
> the entity.

## Prerequisites

This document assumes two sibling modules that do not yet exist in
`main`; both are open as their own specs on separate branches (PR #5663
for `ledger`, PR #5962 for `accounts_payable`; `journal_entry_line_dimensions`
is PR #5972 and `posting_rules` PR #6015). Treat every reference below as a
planned dependency, not an established repository contract — the header's
`LedgerAccount.parentAccountId` "already exists" means defined by #5663's
design, not present in `main`. Required merge order: #5663 first, because
every command here depends on its commands and entities; #5962 before any
`AP_LINKED` end-to-end test, but not before Phase 1 starts.

- **`ledger` (hard dependency).** Every posting in this module --
  `acceptFixedAsset`'s capitalization entry, `accrueDepreciation`'s
  per-period entries, `disposeAsset`'s write-off, `recognizeImpairment`/
  `reverseImpairment`'s impairment entries — calls
  `ledger.postJournalEntry` against `ledger.LedgerAccount` and checks
  `ledger.FiscalPeriod.isLocked`. None of this module's commands can
  be implemented, let alone tested end-to-end, before `ledger`
  merges — the same standing dependency the sibling GL-adjacent
  specs (general-ledger-account-balances,
  general-ledger-bulk-read-service) already declare.
- **`accounts_payable` (soft dependency).** `AP_LINKED` is one of
  four `entrySource` values and credits the linked
  `accounts_payable.VendorInvoiceLine.accountId` at capitalization;
  this degrades gracefully via a `try/catch container.resolve` when
  the module isn't installed (see Migration & Compatibility, Risk
  Register) rather than hard-failing, so this module can ship and be
  tested (for the `MANUAL`/`OPENING_BALANCE`/`IN_KIND_CONTRIBUTION`
  entry sources) before `accounts_payable` merges — but the
  `AP_LINKED` path itself cannot be exercised until it does.

`journal_entry_line_dimensions` (MPK tagging for `transferAsset`) is
already scoped as a Phase 2, not Phase 1, dependency (see the header
above and Out of Scope) and needs no merge-order note here.

## Problem Statement

- No entity anywhere in `packages/core` represents a fixed asset, a
  depreciation schedule, or an asset disposal. Confirmed by searching for
  `asset`, `depreciation`, and `OT`/`LT` document semantics — the only
  existing hit is `LedgerAccount.parentAccountId`, which is structural
  chart-of-accounts placement, not an asset register (see
  `.ai/specs/2026-08-18-general-ledger-core-engine.md` → Design decisions,
  "Its own asset register, not just `parentAccountId`").
- `accounts_payable`'s `VendorInvoiceLine.accountId` is validated at the
  command level to a group 3 or group 4 account (`2026-09-06-accounts-payable.md`
  → Data Models) — a vendor invoice can never post directly to a
  fixed-asset account, so even a purchase clearly meant to become a fixed
  asset lands, at posting time, on a clearing or cost account with no
  register, no useful life, and no depreciation schedule attached to it.
- SPEC-024 (the financial-module epic) names two High-priority gaps in the
  feature matrix that the pre-existing Fixed Assets draft (9 Design
  Decisions, 2026-09-07) did not address: **capitalization thresholds**
  (auto-expensing below a threshold) and **disposal/retirement**. HS-05 on
  the event-storming wall independently flags "typ i kwota amortyzacji" —
  the *type* of depreciation is covered by the existing draft's
  `DepreciationCalculator` decision, but the *amount* ("kwota") half of
  that note was left unaddressed until this revision.
- Without a disposal flow, an asset sold, scrapped, or donated stays on the
  books forever at its last book value — Ustawa o rachunkowości's own
  asset definition (art. 3 ust. 1 pkt 12) ties an asset's balance-sheet
  presence to it still meeting that definition; once it doesn't, keeping it
  on the register misstates the balance sheet.

## Proposed Solution

A new module (`fixed_assets`) providing:

1. An **asset register** (`FixedAsset`): acquisition data, ledger-account
   assignments, and lifecycle status, entered either through a linked
   Accounts Payable invoice line or manually.
2. A **depreciation schedule** (`DepreciationScheduleEntry`), materialized
   in full at acceptance (`OT`), straight-line in Phase 1, computed over
   the acquisition value net of an optional `salvageValue` (see Design
   Decisions), with a `reviseDepreciationParameters` command applying a
   periodic useful-life/salvage-value re-verification prospectively — art.
   32 ust. 3 Ustawy o rachunkowości.
3. A **manual accrual trigger** (`accrueDepreciation`) that posts due,
   unposted schedule entries to `ledger`, pre-checking the covering fiscal
   period's lock state.
4. A **low-value one-time write-off path**: an asset at or below a
   configurable threshold (`FixedAssetSettings.lowValueThresholdAmount`,
   defaulting to 10 000 PLN) is expensed in full at acceptance instead of
   scheduled — art. 32 ust. 6 Ustawy o rachunkowości.
5. A **disposal flow** (`AssetDisposal`, `disposeAsset`), removing the
   asset's gross value and accumulated depreciation from the ledger and
   booking the net-book-value gain/loss to pozostałe koszty/przychody
   operacyjne — art. 3 ust. 1 pkt 32 lit. b) Ustawy o rachunkowości.
6. An **impairment flow** (`AssetImpairment`, `recognizeImpairment`,
   `reverseImpairment`), writing an asset's carrying value down to its
   recoverable amount when a trigger event occurs, and — unlike
   impairment under US GAAP — reversing that write-down when its cause
   ceases, since art. 35c Ustawy o rachunkowości makes reversal mandatory,
   not optional (see Design Decisions, Impairment).

### Design Decisions (2026-09-07 — resolved, unless marked otherwise)

**Asset entry: both through AP (linked) and manually.** An opening
balance, an in-kind contribution, and migrating existing fixed assets all
need a path independent of AP — Fixed Assets has no hard dependency on AP
being built first. `FixedAsset.entrySource` (`AP_LINKED` / `MANUAL` /
`OPENING_BALANCE` / `IN_KIND_CONTRIBUTION`) records which; only
`AP_LINKED` carries a `sourceReferenceId` (a plain FK-id to
`accounts_payable.VendorInvoiceLine.id` — no ORM relation, per
`AGENTS.md`'s cross-module rule).

**AP-linked entry is a manual cross-reference, not an event-driven
capitalization pipeline — and `acceptFixedAsset` always posts the
capitalization entry itself, even for `AP_LINKED` assets (corrected
2026-09-09).** An earlier revision of this decision assumed
`VendorInvoiceLine.accountId` could point directly at an asset account
(e.g. `010`), so that AP's own posting would already capitalize the
purchase and `acceptFixedAsset` would only need to skip posting for that
source. Checked against `accounts_payable`'s actual command-level
validation and found wrong: `VendorInvoiceLine.accountId` is "expected in
group 3 [account 300] or group 4 — validated at the command level"
(`2026-09-06-accounts-payable.md` → Data Models,
`VendorInvoiceLine`) — group 0 (fixed-asset accounts) is not a legal
value there. A vendor invoice for a fixed asset is therefore always
posted by AP to a clearing account (typically `300` — Rozliczenie
zakupu) or a cost account, never directly to the asset's own `0xx`
account; standard Polish practice reclassifies that value onto the asset
register at the moment of OT acceptance, not at invoice-posting time.
`acceptFixedAsset` reflects this: it **always** posts one capitalization
journal entry (debit `ledgerAssetAccountId` for `acquisitionValue`),
regardless of `entrySource` — for `AP_LINKED`, the credit side is the
linked `VendorInvoiceLine.accountId` itself (resolved by a soft,
try/catch lookup into `accounts_payable`, since that module is optional —
see Migration & Compatibility); for the other three sources, the credit
side is the caller-supplied `offsetAccountId`. The accountant still picks
the originating `VendorInvoiceLine` explicitly (see API Contracts,
`createFixedAsset`) — this spec does not subscribe to any AP event or
infer asset purchases automatically, only the *posting* behavior changed,
not the manual-linking posture.

**Depreciation method: straight-line in Phase 1, pluggable for a
declining-balance method later.** Straight-line covers the large majority
of real cases; `DepreciationCalculator` as a swappable strategy
(SPEC-024) leaves room to extend without a rewrite. `FixedAsset.
depreciationMethod` is an enum with three Phase 1 values —
`STRAIGHT_LINE`, `ONE_TIME` (see the low-value decision below), and a
reserved `DECLINING_BALANCE` value that Phase 1 rejects at the command
layer (kept in the enum now so Phase 2 doesn't need a data migration to
add it, the same empty-table-costs-nothing logic `ledger` used for
`referenceType`/`referenceId`).

**Salvage/residual value — optional, reduces the depreciable base — new,
resolved 2026-09-09.** `FixedAsset` gains `salvageValue` (`numeric(19,4)`,
defaults to `0`) — the amount the organization expects to recover from
the asset at the end of its useful life. Art. 32 ust. 2 Ustawy o
rachunkowości lists "przewidywaną przy likwidacji cenę sprzedaży netto
istotnej pozostałości" among the factors an organization may take into
account when setting an asset's useful life/depreciation rate — unlike
Kieso's *Intermediate Accounting* (Ch. 11), where a salvage value is a
standard, always-present input to the depreciation formula (depreciable
base = cost − salvage value, Illustration 11.1), Polish law treats it as
optional: an organization may factor it in, or not. Most Polish
organizations set it to zero and depreciate the full `baseAcquisitionValue`
to zero — also the Phase 1 default here. When a non-zero value is set,
`acceptFixedAsset`'s straight-line schedule generation divides
`(baseAcquisitionValue - baseSalvageValue)` by `usefulLifeMonths` instead of
`baseAcquisitionValue` alone; the residual amount itself is never
depreciated (a residual value, once set, cannot be depreciated away).
`salvageValue` joins the existing immutable-once-`ACTIVE` field set for
ordinary CRUD; the revision command is the sanctioned exception (see
"Its own asset register" and Data Models) — changing it after schedule
generation would silently reinterpret already-materialized entries.
`createFixedAsset`/`updateFixedAsset` reject a `salvageValue >=
acquisitionValue` at the zod-validation layer (a zero or negative
depreciable base). `salvageValue` has no effect on a `ONE_TIME`
(low-value) asset — that path always writes off the full
`acquisitionValue` in one entry (see Commands, `acceptFixedAsset`), since
an asset immaterial enough to qualify for one-time write-off has, by the
same logic, an immaterial residual value not worth tracking separately.

**The depreciation schedule is a materialized entity, not an on-the-fly
calculation.** Consistent with GL's own philosophy (`JournalEntry`
append-only/immutable) — historical depreciation entries must not change
retroactively when someone edits the asset's parameters later; an audit
requirement. `DepreciationScheduleEntry` rows for the asset's entire
useful life are generated in one batch by `acceptFixedAsset` (see
Architecture → Commands); editing `usefulLifeMonths`/`acquisitionValue`
after acceptance is rejected (`FixedAsset` fields affecting the schedule
become immutable once `status != 'DRAFT'`, the same immutability class
`ledger.LedgerAccount.accountTypeId` uses once posted entries exist).

**Depreciation accrual: a manual trigger in Phase 1.** An automated
scheduler is Phase 2 — this reduces operational risk, matching how #5663
itself deferred automated year-end closing.

**Locked-`FiscalPeriod` rejection on accrual — resolved (2026-09-09,
supersedes the prior "not yet designed" note).** `accrueDepreciation`
checks `FiscalPeriod.isLocked` for the schedule entry's period *before*
calling `ledger.postJournalEntry`, the same pre-check pattern Posting
Rules Engine's period-close guard uses (`2026-09-06-posting-rules-engine.md`
→ Design Decisions, "Period-close guard") rather than only catching
`postJournalEntry`'s own rejection after the fact. A locked period is
skipped, not treated as an error — see Architecture → Commands,
`accrueDepreciation`, and Risk Register.

**Low-value asset one-time write-off — new, resolved 2026-09-09.**
Art. 32 ust. 6 Ustawy o rachunkowości lets a unit depreciate
"środków trwałych o niskiej jednostkowej wartości początkowej" in a
simplified way (grouped write-offs for groups of similar assets, or a
one-time write-off of their value) rather than through a multi-period schedule.
Rather than inventing an arbitrary policy amount, Phase 1 defaults the
threshold to the 10 000 PLN initial value (wartość początkowa) already established by tax law
(art. 22f ust. 3 ustawy o PIT, mirrored for CIT taxpayers by art. 16f
ust. 3 ustawy o CIT) — the amount at or below which a taxpayer may, optionally, write off an
asset's full value in the month put into use or the following month.
Aligning the accounting-policy threshold to the tax threshold by default
avoids a permanent book-tax difference for the common case, while
`FixedAssetSettings.lowValueThresholdAmount` stays organization-editable
for units whose accounting policy sets a different figure. Art. 32 ust. 7–8 let micro and small units apply the tax-law depreciation rules (except, among others, capital companies), so for those units the alignment is the statutory route, for others only a default. An asset whose
`acquisitionValue` is at or below the threshold in effect at acceptance
gets `depreciationMethod: 'ONE_TIME'`; `acceptFixedAsset` posts its full
value to depreciation expense — a second, separate journal entry from the
capitalization entry above (debit `ledgerDepreciationExpenseAccountId`,
credit `ledgerAccumulatedDepreciationAccountId`) — in the same
transaction as acceptance, and generates a single, already-accrued
`DepreciationScheduleEntry` (so the schedule view stays the one place
that explains "why is this asset's net book value zero" — no
special-cased UI path for one-time assets). `FixedAsset.
lowValueThresholdSnapshot` (nullable numeric, always in the threshold's
own currency) records the threshold actually applied at acceptance time,
so a later change to `FixedAssetSettings` never retroactively
reclassifies an already-accepted asset — the same point-in-time-snapshot
reasoning `JournalEntryLine.contractorSnapshot` already established in
`ledger`. **Currency conversion (added 2026-09-09):** `FixedAsset.
currencyId` and `FixedAssetSettings.lowValueThresholdCurrencyId` are
independent — an asset acquired in EUR must not be compared raw against
a PLN-denominated threshold. `FixedAsset` gains an `exchangeRate` field
(nullable, mirroring `ledger.JournalEntry.exchangeRate`) recording the
rate to the organization's base currency for the booking day before
`acquisitionDate` (Multi-Currency Design decision 9f);
`acceptFixedAsset` converts `acquisitionValue` to the threshold's
currency via that rate (resolved from `currencies.ExchangeRate` the same
way `ledger` resolves rates for `JournalEntry`) before comparing against
`lowValueThresholdAmount`. If no rate is resolvable (the threshold's
currency and the asset's currency share no recorded exchange rate for
that date), `acceptFixedAsset` rejects rather than silently skipping the
comparison.

**Currency of the ledger lines (added 2026-10-23; decided by the team, not yet reviewed by a maintainer).** Since #5663 every ledger line carries its own currency, rate and original amount, so the entries this module posts say which currency they are in. An asset in the base currency posts exactly as before (header currency = base, no rate needed, each line takes the header's values). A foreign-currency asset's capitalization entry (`acceptFixedAsset`) is posted with the header `currencyId` = `FixedAsset.currencyId` and `exchangeRate` = `FixedAsset.exchangeRate` (the booking-day rate of Multi-Currency decision 9f); both lines carry `amountCurrency` = `acquisitionValue` and the base amount `acquisitionValue` × rate rounded half up, so the asset account is debited with the złoty value fixed at acquisition. The initial value of the asset in the base currency is that figure and is not revalued (a fixed asset is not a monetary item; basis of this team decision: art. 28 ust. 1 pkt 1 UoR values fixed assets "według cen nabycia lub kosztów wytworzenia, lub wartości przeszacowanej (po aktualizacji wyceny środków trwałych), pomniejszonych o odpisy amortyzacyjne lub umorzeniowe, a także o odpisy z tytułu trwałej utraty wartości" — consolidated text Dz.U. 2026 poz. 522 — so the złoty value fixed at acquisition is the carrying amount; **⚠ NEEDS HUMAN CONFIRMATION (decided by the team, not yet reviewed by a maintainer)** only on what the text does not settle: art. 30 ust. 1 pkt 1 requires the balance-sheet valuation of "składniki aktywów … wyrażone w walutach obcych" at the NBP average rate and does not say whether an asset carried at cost under art. 28 ust. 1 pkt 1 counts as one; the act defines "aktywa pieniężne" (art. 3 ust. 1 pkt 25) but art. 30 ust. 1 does not use that term); the depreciation schedule, the depreciation entries, impairment and disposal are therefore computed on and posted in the base currency (rate `1`). **The base-currency basis is persisted, not re-derived (completed 2026-11-17 — closes the data-model gap this paragraph previously carried).** `FixedAsset` gains two base-currency snapshots alongside the transaction-currency inputs, both `numeric(19,4)` and initialized by `acceptFixedAsset`: `baseAcquisitionValue = ROUND(acquisitionValue × exchangeRate, 2)` and `baseSalvageValue = ROUND(salvageValue × exchangeRate, 2)`, rounded half up; for an asset already in the base currency both equal their transaction-currency counterparts (rate `1`). Every downstream figure uses the snapshots, never `acquisitionValue`/`salvageValue` directly: the generated schedule sums to `baseAcquisitionValue - baseSalvageValue`; `reviseDepreciationParameters` spreads `baseAcquisitionValue - baseSalvageValue - accruedDepreciationTotal - netImpairmentTotal`; `recognizeImpairment`/`reverseImpairment` read `carryingAmountBefore = baseAcquisitionValue - accruedDepreciationTotal - netImpairmentTotal` and regenerate the tail from `recoverableAmount - baseSalvageValue`; `disposeAsset` credits the asset account for `baseAcquisitionValue`. `baseAcquisitionValue` and `exchangeRate` are immutable after acceptance; `baseSalvageValue` is the current base-currency estimate, changed only by `reviseDepreciationParameters` together with `salvageValue`, using the stored acquisition rate and half-up rounding to two decimals. The revision audit records previous and new transaction- and base-currency values. A foreign-currency asset without a stored `exchangeRate` is rejected at acceptance (the existing `exchange_rate_unavailable`). All monetary API inputs other than `acquisitionValue`/`salvageValue` — `recoverableAmount`, `reversalAmount`, `proceedsAmount`, and the settings' `lowValueThresholdAmount` in its own configured currency — are documented and validated in **base currency** (see API Contracts); a caller holding a proceeds figure in another currency converts it before submission. The capitalization entry keeps the transaction currency on its lines (`amountCurrency = acquisitionValue`, `exchangeRate` = the stored rate) while its base debit equals `baseAcquisitionValue`, so `ledger` records both; depreciation, impairment and disposal entries post in base currency (rate `1`, `amountCurrency` equal to the base amount). The legal question below remains a maintainer decision and is unchanged by this data-model completion.

**Disposal / retirement — new, resolved 2026-09-09.** Modeled as its own
entity, `AssetDisposal`, plus a dedicated command, `disposeAsset` — not a
status flag alone, because a disposal is itself an accounting event with
its own document (`LT` — likwidacja środka trwałego) and its own journal
entry, not merely a UI state change. `disposeAsset` computes the asset's
net book value at the disposal date from its actual accrued
`DepreciationScheduleEntry` rows (not the original schedule's plan — an
asset disposed mid-schedule has fewer accrued periods than planned), then
posts one journal entry that: debits the accumulated-depreciation account
for the total accrued so far, debits or credits "pozostałe koszty/
przychody operacyjne" for the resulting gain or loss (and, for a `SALE`,
debits the organization's configured proceeds account,
`FixedAssetSettings.saleProceedsAccountId` — see Data Models — for the
proceeds), and credits the asset account
for the full original `acquisitionValue`. Legal basis: an asset ceasing
to meet art. 3 ust. 1 pkt 12's definition (no longer expected to bring
future economic benefit to the unit) is derecognized, and the resulting
gain/loss falls under art. 3 ust. 1 pkt 32 lit. b) Ustawy o rachunkowości
(pozostałe koszty/przychody operacyjne) — there is no single dedicated
"disposal article"; the mechanics come from applying the asset
definition and the operating-result classification together, as
confirmed by the LT document's standard account set (01/07/09/75/76)
used in Polish practice. `AssetDisposal.disposalType` covers `SALE`,
`LIQUIDATION`, `DONATION`, and `SHORTAGE` (niedobór) — all four share the
same core mechanic (remove gross value + accumulated depreciation, book
the NBV difference to pozostałe koszty/przychody operacyjne); `SALE`
additionally records `proceedsAmount`. `disposeAsset` sets `FixedAsset.
status = 'DISPOSED'`; a disposed asset accepts no further accrual
(`accrueDepreciation` skips it) and cannot be re-disposed.

**Disposal always catches up due-but-unposted depreciation through the
disposal date first — added 2026-09-09.** Net book value is only correct
if every schedule entry due on or before `disposalDate` has actually been
accrued; since accrual is a manual trigger (see above), an asset disposed
mid-month simply because nobody ran that month's accrual yet would
otherwise understate accumulated depreciation and misstate the
disposal's gain/loss — a live failure mode distinct from (and not covered
by) the already-mitigated planned-vs-actual basis risk. `disposeAsset`
closes this by preflighting every account the disposal will need (the
applicable operating account, plus `saleProceedsAccountId` for `SALE`)
and the covering period lock **before** any catch-up entry is posted, then
running the same due-entry accrual logic `accrueDepreciation` uses —
scoped to this one asset, up to `disposalDate` — as its own first step,
before computing `netBookValueAtDisposal`. The catch-up entries keep
`accrueDepreciation`'s per-entry transaction boundary (they commit
individually and cannot be rolled back by a later disposal failure), and
the disposal posting itself is a separate transaction; the preflight is
what prevents a missing account from being discovered only after real
accrual entries have already committed. A confirmed catch-up failure or
an unresolved catch-up commit stops disposal before its final transaction.
The response reports the disposal as not performed and preserves the known
catch-up results (see API Contracts). A due entry whose covering
`FiscalPeriod` is locked is skipped exactly as `accrueDepreciation` would
skip it; `disposeAsset` then proceeds using whatever accrued total
actually exists at that point (the same actual-not-planned basis as
always), reported to the caller so a locked-period gap isn't silently
absorbed into the disposal figures (see API Contracts).

**Correcting a mis-accepted asset: `reopenFixedAsset`, reversal-based,
permitted only before any accrual — added 2026-09-09.** Making the
financial fields immutable once `status != 'DRAFT'` (see "Its own asset
register" below and Data Models) protects posted history, but a
mis-keyed OT — wrong `usefulLifeMonths`, wrong ledger account — is a
routine data-entry error, not an edge case, and disposing a wrongly
-accepted asset just to fix a typo would falsely record a real disposal
event that never happened. `reopenFixedAsset` reverts `ACTIVE` → `DRAFT`,
permitted only while **zero** `DepreciationScheduleEntry` rows for the
asset have `accruedAt` set (any completed schedule period, including a
zero-value completion, makes reopen ineligible) and no `AssetImpairment`
history exists for the asset, including fully reversed losses. It calls `ledger.
reverseJournalEntry` against the capitalization entry (never mutating or
deleting it — the "reversal, not undo" posture #5663 established),
deletes the still-unaccrued `DepreciationScheduleEntry` rows, and clears
`otDocumentNumber`/`otDate`/`lowValueThresholdSnapshot`/`exchangeRate`/`baseAcquisitionValue`/`baseSalvageValue` so
a corrected `acceptFixedAsset` call regenerates them cleanly. Requires
`fixed_assets.assets.manage` — the same feature as acceptance itself,
since this is acceptance's own correction path, not a distinct
capability.

**Useful-life/salvage-value revision: `reviseDepreciationParameters`,
prospective-only, no catch-up entry — new, resolved 2026-09-09.** Art. 32
ust. 3 Ustawy o rachunkowości states (the Polish wording is "powinna być ... weryfikowana", i.e. "should be verified") that "the
correctness of the periods and rates of depreciation applied to fixed
assets should be periodically verified by the entity, causing an
appropriate correction of the depreciation write-offs made in subsequent
fiscal years" (confirmed via ksiegowosc.infor.pl, quoting the article;
isap.sejm.gov.pl and lexlege.pl unreachable). "W następnych latach
obrotowych" (in subsequent fiscal years) is the operative phrase: the
correction is prospective only. This matches Kieso's *Intermediate
Accounting* (Ch. 11) treatment of a useful-life change as a "change in
accounting estimate" — no catch-up entry against periods already
depreciated, the revised remaining depreciable base is simply spread over
the revised remaining useful life. This is one of the few points in this
spec where Polish law and US GAAP agree on direction, unlike the
impairment-reversal question below. `reviseDepreciationParameters` takes
`assetId`, `remainingUsefulLifeMonths` (the number of months of useful
life the organization now believes remain, counted from the revision
date — not a new total, so the command never needs to reconstruct how
many months have already elapsed), an optional revised `salvageValue` in the asset transaction currency,
and a required free-text `reason` (audit trail for why the estimate
changed — plain business text, not declared PII since it describes an
asset/estimate, not a person, matching the reasoning already used for
`AssetDisposal.notes`'s opposite conclusion). Permitted only on an
`ACTIVE`, non-`ONE_TIME` asset with at least one future (unaccrued)
period remaining — rejected for `DRAFT` (nothing to revise yet; edit the
asset directly), `DISPOSED`, or `FULLY_DEPRECIATED` (no future periods to
adjust), and rejected if `remainingUsefulLifeMonths <= 0`. Compute the
proposed `baseSalvageValue` from revised transaction-currency salvage at
the stored acquisition rate (rate 1 for base currency), rounded half up
to two decimals; if omitted, retain both current estimates. Reject a
negative transaction-currency value or one at or above acquisition value,
and reject if the resulting remaining depreciable base (`baseAcquisitionValue - baseSalvageValue -
accruedDepreciationTotal - netImpairmentTotal` — the same two
accumulated-total aggregates `disposeAsset`/`recognizeImpairment` compute,
so a revision on a previously-impaired asset correctly starts from its
already-reduced carrying value, not a stale pre-impairment figure; zero
for an asset that was never impaired) would be negative. Deletes every
`accruedAt IS NULL` `DepreciationScheduleEntry` row for the asset (the
same delete-and-regenerate mechanism already established for an
unaccrued schedule tail — see Data Models) and generates
`remainingUsefulLifeMonths` new rows starting the period immediately
after the latest completed entry, after the shared pending-period guard
passes (or from `depreciationStartDate` if none
has accrued yet), each `plannedAmount = (baseAcquisitionValue - baseSalvageValue -
accruedDepreciationTotal - netImpairmentTotal) / remainingUsefulLifeMonths`,
with the same final-row rounding-remainder rule `acceptFixedAsset` uses. Updates
`FixedAsset.usefulLifeMonths`/`salvageValue`/`baseSalvageValue` to the revised figures — the
sanctioned exception to their post-`DRAFT` immutability, the same class
of exception `reopenFixedAsset` already is for the capitalization fields.
Posts **no** journal entry itself: a change in accounting estimate is not
in itself an accounting event, only the future accrual postings
(`accrueDepreciation`) reflect the new estimate when their period
arrives — consistent with "no catch-up entry" above. Requires
`fixed_assets.assets.manage` — the same correction-path reasoning as
`reopenFixedAsset`.

**RMK shares a mechanism with the future Revenue Recognition module —
stays inside Fixed Assets for now, as a deliberate architectural debt.**
Structural symmetry: both capabilities are "an amount recognized
gradually on a schedule" — the strongest signal, of everything considered
in this review round, for extracting a generic mechanism. Even so, it
stays here in Phase 1: Revenue Recognition is, for now, only the name of
a future module, with no skeleton of its own — extracting a shared
scheduling mechanism now, with no second, real consumer in view, risks
designing the wrong abstraction (guessing an API's shape from a single
use case). This deliberately accepts the risk of rewriting RMK once
Revenue Recognition actually exists and reveals whether a shared
mechanism genuinely fits both cases — safer than designing a generic
abstraction blind. Concretely in Phase 1, `DepreciationScheduleEntry` *is*
the RMK mechanism for depreciation — there is no separate RMK entity;
"RMK" in this spec names the accounting concept the schedule implements,
not a distinct table.

**Update (2026-09-17):** the second real consumer arrived —
`2026-09-17-deferred-revenue.md` (Deferred Revenue, PR #6193) needed
"an amount recognized gradually on a schedule" for revenue instead of
depreciation, and its `RevenueRecognitionScheduleEntry`/
`accrueRevenueRecognition` mirror `DepreciationScheduleEntry`/
`accrueDepreciation` closely (paged batch, per-entry transaction,
idempotent via a nullable `accruedAt`, fiscal-period-lock aware,
`referenceType`/`referenceId` tagging). The shape transferred cleanly,
confirming the bet this decision made. Extraction is still
deliberately not done: Deferred Revenue's own Design decisions reach
the identical conclusion independently — two small, working
implementations that happen to share a shape is a weaker case for a
shared abstraction than it might first appear, and forcing one now
would still be guessing at an API from exactly two data points. Left
as two duplicated schedule mechanisms on purpose; a future pass may
revisit this once a third consumer appears or the duplication itself
becomes the actual pain point.

**Its own asset register, not just `parentAccountId`.** A fixed asset
needs far more data than a position in the account hierarchy (acquisition
date, value, rate, accumulated depreciation) — `parentAccountId` is only
an optional reporting link to an analytic account in GL.

**Tax depreciation: deliberately outside Phase 1, but designed for
extension.** Book and tax depreciation can differ under Polish law
(CIT/PIT vs. UoR — the Accounting Act) — Phase 1 handles only book
depreciation, with the gap explicitly flagged and the architecture ready
for a second schedule. Note the low-value threshold decision above
already reuses the tax-law figure as the *default* book threshold purely
for practical alignment — it does not imply Phase 1 tracks a separate tax
depreciation schedule; an organization whose accounting policy diverges
from the tax threshold simply edits `FixedAssetSettings`.

**`revalueAsset` and `transferAsset` — both Phase 2.** Revaluation is a
rare, annual event (wycena majątku — asset appraisal); transfer to a cost
centre (MPK) is waiting on the dimension table
(`2026-09-06-journal-entry-line-dimension.md`) anyway, which is itself
being built as a separate, earlier step ahead of Fixed Assets Phase 2.
Phase 2's `transferAsset` will declare `requires: ['ledger_dimensions']`
and write through that module's own `ledger_dimensions.dimensions.set` command — the same integration shape
`posting_rules` already documents for the same table
(`2026-09-06-posting-rules-engine.md` → Design Decisions) — not by
reading its entities directly. `transferAsset` writes with `writer: 'fixed_assets'`. The dimension
command rejects a write when the line's `CostCenter` tag is already owned
by another writer, so a transfer can re-tag only lines that `fixed_assets`
itself tagged (lines of entries it posted), never lines tagged by Posting
Rules — the ownership rule of the `journal_entry_line_dimensions` spec
(#5972, Design Decisions, "Writers and line ownership"). The same command
rejects writes in a locked fiscal period, so a transfer into a closed
period is a correcting entry with its own tags, not a re-tag. **Impairment (below) is a distinct
mechanism from `revalueAsset`**, not a Phase 1 preview of it:
`revalueAsset` is a periodic, appraisal-based restatement of an asset's
carrying value (wycena majątku, Phase 2, still waiting on the dimension
table for its MPK-tagged posting); impairment is a trigger-based,
required-now write-down with its own, narrower legal basis (art. 32 ust.
4/art. 35c) and does not depend on `journal_entry_line_dimensions` at all.

**Impairment (odpis aktualizujący z tytułu trwałej utraty wartości) — new,
resolved 2026-09-09.** Modeled as its own entity, `AssetImpairment`, with
two commands, `recognizeImpairment` and `reverseImpairment` — the same
"accounting event needs its own document and journal entry, not a status
flag" reasoning already applied to disposal above. **Triggers** (art. 32
ust. 4 Ustawy o rachunkowości, confirmed via arslege.pl; isap.sejm.gov.pl
and lexlege.pl unreachable): wycofanie środka trwałego z użytkowania,
trwałe uszkodzenie lub zniszczenie, zmiana technologii, or pogorszenie
sytuacji finansowej jednostki — `AssetImpairment.triggerCategory` is an
enum over these four, required, free-text-augmented via `reason`.
**Recognition and measurement**: Phase 1 does not implement a formalized,
two-step recoverability test (undiscounted cash flows vs. carrying
amount, then carrying amount vs. fair value) the way Kieso's
*Intermediate Accounting* (Ch. 11) describes it for US GAAP/MSR 36 — the
Ustawy o rachunkowości text itself does not formalize one either, relying
instead on the general prudence principle (art. 7) and the trigger list
above. `recognizeImpairment` takes a caller-supplied `recoverableAmount`
(the accountant's own determination, documented via `reason`) and
computes `lossAmount = carryingAmountBefore - recoverableAmount`, where
`carryingAmountBefore` is read from the asset's current net book value
(`baseAcquisitionValue - accruedDepreciationTotal - netImpairmentTotal`, the
same two aggregates `disposeAsset` already computes — see Architecture →
Commands for both) — not from a `ledger` balance
query (`getAccountBalance` was cut from #5663's Phase 1; this module
already avoids depending on it, per its own materialized-schedule
design). **Booking** (art. 32 ust. 4, confirmed via bakertilly-tpa.pl,
cross-checked against Kieso's "Other expenses and losses" classification
— the two converge despite being independent sources): the loss debits
`FixedAssetSettings.otherOperatingExpenseAccountId`, credits
`FixedAsset.ledgerAccumulatedImpairmentAccountId` — its own, dedicated
contra-asset account, **not** `ledgerAccumulatedDepreciationAccountId`.
**Revised 2026-09-09 (cont. — corrected against a reference chart of
accounts).** An earlier draft of this decision reused the
accumulated-depreciation account for impairment too, reasoning that both
are contra-asset "reduction from gross value" postings and that a fourth
ledger-account field would add a reporting dimension with no Phase 1
consumer. A wzorcowy plan kont (model chart of accounts, zespół 0–8,
supplied by the accounting team) shows this was wrong: real Polish
practice keeps these on genuinely separate synthetic accounts — `070`/
`071` ("Umorzenie środków trwałych"/"...wartości niematerialnych i
prawnych", planned depreciation) versus `072` ("Odpisy aktualizujące
środki trwałe oraz wartości niematerialne i prawne", one-off impairment
write-downs), each with its own analytics. Conflating them into one
account would misstate what the balance represents to anyone reading the
trial balance and would make it impossible to distinguish "how much of
this asset's value is planned wear" from "how much was a one-off
write-down" — a real reporting loss, not merely a hypothetical one, now
that a concrete reference chart of accounts confirms the distinction is
actually drawn in practice. `FixedAsset` therefore gains a fourth
required ledger-account field, `ledgerAccumulatedImpairmentAccountId`
(FK-id to `ledger.LedgerAccount.id`), in the same required/immutable
class as the other three (`ledgerAssetAccountId`,
`ledgerAccumulatedDepreciationAccountId`,
`ledgerDepreciationExpenseAccountId` — see Architecture → Entities). A
`ONE_TIME` asset still never posts to it in practice (its
`carryingAmountBefore` is already `0`, so `recognizeImpairment`'s
non-positive-`lossAmount` rejection excludes it — see Commands), but the
field is still required at creation for consistency with the other
three and so the account is ready if an organization later reclassifies
a `ONE_TIME` asset's method. This is a correction to the field, not a
new design axis: `disposeAsset`'s write-off of the accumulated balances
(see below) now posts two separate debit lines instead of one combined
figure, since the two balances live on two different accounts. **New
settings fields**:
`FixedAssetSettings` gains `otherOperatingExpenseAccountId` and
`otherOperatingIncomeAccountId` (both FK-ids to `ledger.LedgerAccount.id`,
nullable — no sensible default the way the low-value threshold has one,
since it depends on the organization's own chart of accounts;
`recognizeImpairment`/`reverseImpairment` reject if unset). These two
fields are not new surface for impairment alone: `disposeAsset` (see
above) already books its gain/loss to "the org's configured pozostałe
koszty/przychody operacyjne account," a reference that named no actual
settings field anywhere in this document until now — a real, pre-existing
gap this addition also closes, rather than a second, redundant pair of
fields. A third field closes the same kind of gap for the other side
of `disposeAsset`'s `SALE` posting: `saleProceedsAccountId` (same
nullable, no-default posture) replaces what was, until this revision,
only ever described as "a cash/receivable account" with no settings
field backing it — a real gap this document carried since its first
draft, not something the impairment work introduced. **Status guards.** `recognizeImpairment` rejects unless
`FixedAsset.status` is `ACTIVE` or `FULLY_DEPRECIATED` — a `DRAFT` asset
has no carrying value to impair (it hasn't been accepted, so it isn't on
the books yet) and a `DISPOSED` asset is already off the books; the same
status-guard discipline `reviseDepreciationParameters` already applies,
and `disposeAsset` now applies too — its own `status == 'DISPOSED'`-only
check was a real gap (a `DRAFT` asset has neither a capitalization
posting to reverse nor a schedule to catch up), corrected in Commands.
`ONE_TIME` needs no separate guard the way
`reviseDepreciationParameters` has one: a `ONE_TIME` asset's single
schedule row is accrued in full at acceptance, so `carryingAmountBefore`
is already `0` and the non-positive-`lossAmount` rejection below excludes
it naturally — adding a redundant `ONE_TIME` check would just duplicate a
rejection that already happens. `reverseImpairment` rejects if the
asset's status is `DISPOSED` (`DRAFT` is already impossible, since an
`AssetImpairment` row can only exist against a previously-accepted
asset). **Schedule regeneration — the unaccrued tail must reflect the new
carrying value.** Without this, the existing unaccrued
`DepreciationScheduleEntry` rows keep summing to the original
`baseAcquisitionValue - baseSalvageValue`, so once that schedule finishes
accruing the impairment loss is double-counted on top of it, driving net
book value below `salvageValue` (or negative) for any unreversed
impairment — a real correctness bug caught during drafting, not a
theoretical one (see Risk Register, "Schedule regeneration applied to
already-closed periods," extended below to cover this). `recognizeImpairment`
therefore applies the same delete-and-regenerate mechanism
`reviseDepreciationParameters` already uses (see above and Data Models →
`DepreciationScheduleEntry`): if the asset has any `accruedAt IS NULL`
rows, regeneration first checks for a pending period before a completed
one (see Commands). If the guard passes, they are deleted and replaced
with the same count of new rows (impairment does not change `usefulLifeMonths`, so the period count is
preserved, not caller-supplied), each `plannedAmount = (recoverableAmount
- baseSalvageValue) / remainingPeriodCount`, final row absorbing the rounding
remainder, starting the period immediately after the latest accrued
entry — inside the same transaction as the impairment posting, for the
same concurrency reason `reviseDepreciationParameters` does it
transactionally. This is also why `recoverableAmount < baseSalvageValue` is
rejected above, for a non-`FULLY_DEPRECIATED` asset: the regenerated
schedule cannot depreciate below the asset's own salvage value. A
`FULLY_DEPRECIATED` asset has no unaccrued
rows — the write-down is booked with no schedule change, which is correct
since no future accrual was ever going to happen — and precisely
because there is no schedule left to protect, the `salvageValue`
floor does not apply to it either (real bug caught during review: for
any `FULLY_DEPRECIATED` asset, `carryingAmountBefore` is already at or
below `salvageValue`, so applying the floor unconditionally made a
positive `lossAmount` and the floor mutually exclusive, and the whole
`FULLY_DEPRECIATED` branch unreachable). The only bound that still
applies there is `recoverableAmount >= 0`, already guaranteed by the
non-negative zod validation on the field (see API Contracts). `reverseImpairment`
mirrors this exactly: if the asset has any unaccrued rows, they are
deleted and regenerated over the same remaining period count, this time
from the post-reversal carrying value
(`baseAcquisitionValue - baseSalvageValue - accruedDepreciationTotal -
netImpairmentTotal`, recomputed after the new reversal row is
inserted — the missing `- salvageValue` term was a real bug caught
during review: without it, the regenerated schedule would depreciate
the asset below its own salvage value, the same floor
`recognizeImpairment` and `reviseDepreciationParameters` both already
respect). This basis cannot go negative *below `salvageValue`* and
needs no separate defensive check the way `recognizeImpairment`'s
`recoverableAmount < baseSalvageValue` rejection is needed: the reversal
ceiling below (never restore above the original write-down) guarantees
`netImpairmentTotal` never goes negative, which in turn guarantees the
post-reversal carrying value never exceeds `baseAcquisitionValue -
baseSalvageValue - accruedDepreciationTotal` — a bound already at or below
what the schedule was generating against before any impairment
happened. **Mandatory reversal — the critical divergence from Kieso/US
GAAP.** Kieso prohibits restoring an impairment loss for an asset held
for use (only assets held for disposal may be written back up, bounded by
the pre-impairment carrying amount). Art. 35c Ustawy o rachunkowości
takes the opposite position and makes it mandatory, not optional
(confirmed via bakertilly-tpa.pl, independently corroborated by a
gofin.pl-sourced search snippet quoting the same text; isap.sejm.gov.pl
and lexlege.pl unreachable): "W przypadku ustania przyczyny, dla której
dokonano odpisu aktualizującego wartość aktywów... równowartość całości
lub odpowiedniej części uprzednio dokonanego odpisu aktualizującego
zwiększa wartość danego składnika aktywów i podlega zaliczeniu
odpowiednio do pozostałych przychodów operacyjnych lub przychodów
finansowych." Porting Kieso's one-way treatment here would have been
legally wrong, not merely a simplification — `reverseImpairment` is
therefore a first-class Phase 1 command, not deferred. It takes
`assetId`, the original `AssetImpairment.id` being reversed (via
`reversalOfImpairmentId`), a `reversalAmount`, and a `reason`; rejects if
`reversalAmount` would exceed the original `lossAmount` net of any prior
partial reversals of the same impairment (the same "never restore above
the pre-impairment carrying value" ceiling Kieso applies to its own,
narrower held-for-disposal case — the bound is sound regardless of which
regime mandates the reversal). Books the reverse of the original entry:
debits `FixedAsset.ledgerAccumulatedImpairmentAccountId`, credits
`otherOperatingIncomeAccountId` — the same dedicated impairment account
`recognizeImpairment` credited, not `ledgerAccumulatedDepreciationAccountId`
(see "Revised 2026-09-09 (cont.)" above). **Tax treatment**: an impairment
write-down is ordinarily not tax-deductible when recognized (CIT/PIT
follow realized loss, not a book provision) — Phase 1 does not track this
as a separate deferred-tax entry, consistent with tax depreciation
already being deferred to Phase 2 wholesale (see "Tax depreciation"
above); flagged in Risk Register rather than silently ignored. **Locked
periods**: both commands reject if the `FiscalPeriod` covering the
impairment/reversal date is locked — the same pre-check
`accrueDepreciation`/`disposeAsset` already use, not a new pattern.
Requires new ACL features (see Access Control) rather than folding into
`fixed_assets.assets.manage`, since impairment recognition/reversal is a
distinct capability an organization may want to grant separately from
day-to-day asset registration.

### Alternatives Considered

| Alternative | Why Rejected |
|-------------|-------------|
| Auto-detect AP-linked assets by matching `VendorInvoiceLine.account_id` against known asset accounts | `VendorInvoiceLine` carries no marker distinguishing "this line is an asset purchase" from an ordinary cost posted to the same account by coincidence; guessing risks silently registering the wrong lines as assets. Manual linking, chosen instead, costs the accountant one extra click and is unambiguous. |
| A single status flag (`isDisposed: boolean`) instead of `AssetDisposal` + `disposeAsset` | A disposal is itself an accounting event with its own document (LT), date, type, and journal entry — a boolean can't carry that, and SPEC-024 explicitly scores this a High-priority, not cosmetic, gap. |
| Hardcoding the low-value threshold at 10 000 PLN with no settings entity | Ties Phase 1 to one jurisdiction's current tax figure with no path to change it if the law changes or an organization's accounting policy differs from the tax minimum — `FixedAssetSettings` costs one small table and keeps the number editable, matching how `LedgerAccountGroup` avoided hardcoding zespoły into an enum. |
| Computing net book value at disposal from the *planned* schedule rather than actual accrued entries | Silently wrong for any asset disposed before its schedule completes (the common case) — would overstate accumulated depreciation and misstate the disposal gain/loss. |

## User Stories

- An accountant registers a fixed asset purchased through Accounts
  Payable, linking it to the vendor invoice line that recorded the
  purchase; accepting it (OT) reclassifies that value from wherever AP
  posted it onto the asset's own ledger account, the same capitalization
  moment Polish practice already expects.
- An accountant registers a fixed asset with no AP invoice — an opening
  balance carried over from a prior system, an in-kind contribution, or a
  migration — and Fixed Assets posts its initial value to GL directly.
- An accountant accepts an asset into use (`OT`), which generates its full
  depreciation schedule (or, for a low-value asset, expenses it in full
  immediately) and assigns the ledger accounts it will post to.
- An accountant runs the monthly depreciation accrual for a period and
  sees exactly which assets were posted, which were skipped because their
  period is locked, and can re-run the skipped ones once the period
  reopens.
- An accountant disposes of an asset — sold, scrapped, donated, or written
  off as a shortage — and sees the resulting gain/loss booked to GL, with
  the asset's net book value at the moment of disposal, not its original
  cost.
- A financial controller reviewing the trial balance sees depreciation
  expense reclassified from zespół 4 to zespół 5 by Posting Rules Engine
  the same way an Accounts Payable cost line would be — mechanically
  automatic, with the caveat about that module's own Phase 1 scoping
  language noted in Architecture → Events.

## Literature & Prior Art

Per the project's financial-spec-writing-process, this section grounds
this document's depreciation/impairment/disposal design against the
accounting/data-modeling literature and adds the real-system
comparison this document didn't have (the Overview's own "Market
Reference" callout compares only GnuCash and Odoo, and only for the
asset-lifecycle shape, not depreciation posting or impairment). This
document already cites Kieso extensively (Design Decisions,
Changelog) for salvage value, useful-life revision, and impairment —
those citations stand; this section adds Fowler and Hay, both
previously absent, and independently re-verifies two Hay findings a
2026-09-12 knowledge-base pass had already flagged as promising but
never written into this document. All citations verified against full
extracted text; see `financial-module-knowledge-base.md` §3 for the
verification method.

**The depreciation posting itself matches Hay's description of
depreciation — with one precise refinement: Hay's text describes the net
method, this document (like Kieso) uses the gross method.** The reading rests
on the text of p.135 (DEPRECIATION EXPENSE = debits to the expense account +
ASSET CREDITS on the depreciated asset's own account, e.g. MACHINE A); Figure
7.10 itself is on p.136, which our copy of Hay does not contain (partial
scan). Hay, *Data Model
Patterns*, ch.7 "Accounting," "Depreciation" section, p.135 (description of
Figure 7.10, p.136): "a
DEPRECIATION EXPENSE must be composed of one or more EQUITY (EXPENSE)
DEBITS, each of which is a decrement in an EQUITY ACCOUNT of ACCOUNT
TYPE DEPRECIATION EXPENSE... Each DEPRECIATION EXPENSE must also be
composed of one or more ASSET CREDITS, each of which is a decrement in
the ASSET ACCOUNT for the asset which is being depreciated." That
"credit the asset's own account" detail is Hay's simplified net
method — this document's `accrueDepreciation` instead debits
`ledgerDepreciationExpenseAccountId` and credits
`ledgerAccumulatedDepreciationAccountId`, a separate contra-asset
account, matching Kieso's own explicit treatment instead ("the contra
asset Accumulated Depreciation—Equipment is increased... Accumulated
Depreciation—Equipment is a contra asset account [that] offsets the
Equipment account on the balance sheet," ch.3, "Adjusting Entries,"
p.3-23).
Both books independently confirm the DEBIT-expense/CREDIT-asset-side
mechanic; Kieso, not Hay, is the accurate citation for *which* account
gets credited.

**Hay's own "Ideal vs. Real" asset/account modeling progression is
real and on point — but this document's actual design is a third
variant, not quite either of Hay's two named ones, a refinement worth
recording precisely.** Hay, ch.7, Figure 7.18 "Assets," pp.149-150:
the "Ideal" case is a straight one-to-one ASSET-to-ASSET-ACCOUNT
mapping; "In a real company, however, an ASSET ACCOUNT may be an
accounting of one or more ASSETS... and an ASSET might be accounted
for in one or more ASSET ACCOUNTS. This requires an ASSET ASSIGNMENT
of an ASSET to an ASSET ACCOUNT" — a general many-to-many join. A
2026-09-12 knowledge-base pass flagged this as "confirmed, and a
strong validation" of this document's own asset-register design
without checking the specific cardinality: `FixedAsset` actually links
to *four* distinctly-named, fixed 1:1 account roles
(`ledgerAssetAccountId`, `ledgerAccumulatedDepreciationAccountId`,
`ledgerAccumulatedImpairmentAccountId`,
`ledgerDepreciationExpenseAccountId` — Architecture → Entities), not
Hay's general many-to-many ASSET ASSIGNMENT join table that would let
an arbitrary number of accounts attach to one asset. This document's
shape is a third variant between Hay's two: richer than the "Ideal"
single account per asset, but a fixed, named schema rather than Hay's
flexible "Real" join — worth citing as "the same problem Hay
identifies, solved with a fixed small n-tuple of typed roles instead
of an open join," not as a direct implementation of either of Hay's
two named patterns.

**Fowler's Specialized Account Model (§6.14) is exactly the
alternative this document's own architecture explicitly rejected — a
confirmed "road not taken," not a gap.** Fowler, *Analysis Patterns*,
§6.14 "Specialized Account Model," pp.125-126: "With the accounting
models it is usual to subtype to provide the information for the
particular domain" — his own example subtypes the whole
Account/Transaction pattern into whiskey-bottle "holdings" per
location × goods-type, a non-monetary specialization of the ledger's
own Account concept. This document's Problem Statement already states
the alternative it rejected: `LedgerAccount.parentAccountId` is
"structural chart-of-accounts placement, not an asset register," and
Proposed Solution builds `FixedAsset` as its own entity with plain
FK-ids into `ledger.LedgerAccount`, never a subtype of `LedgerAccount`
itself. Fowler's §6.14 is the named pattern that alternative — an
asset register modeled as a specialized Account subtype — would have
followed; this document chose a separate register instead, for
reasons Architecture and Design Decisions already give (a physical
asset has depreciation/impairment/disposal lifecycle fields no ledger
account has). Worth citing as confirmation this was a real fork in
the literature, not an unconsidered default.

**Confirmed absence: neither book has anything on disposal,
retirement, or impairment as an accounting pattern.** Full-text search
of both PDFs for "disposal," "retirement," and "impair" returns zero
on-topic matches in either book's accounting chapters (Hay's only
"disposal" hits are in an unrelated hazardous-materials chapter). This
document's disposal and impairment design (Design Decisions,
Architecture → Commands) has no literature precedent to check against
in either book — recorded as a genuine gap in the literature, not a
missed citation.

**Real-system comparison.**

- **ERPNext** (docs.frappe.io Asset Depreciation documentation,
  verified 2026-09-15): generates the full depreciation schedule
  upfront at asset creation (once "Calculate Depreciation" is enabled
  and a Finance Book row exists) — a third real system agreeing with
  this document's own "materialized in full at acceptance" choice,
  strengthening the Overview's existing Market Reference finding
  beyond GnuCash/Odoo alone. Each depreciation run posts exactly this
  document's own entry shape: "a submitted depreciation entry debits
  Depreciation Expense and credits Accumulated Depreciation." ERPNext
  offers four depreciation methods (Straight Line, Double Declining
  Balance, Written Down Value, Manual) against this document's one
  (Straight Line, Phase 1) plus a reserved Declining Balance value for
  Phase 2. Public documentation does not describe an impairment
  feature at all — this document's impairment flow (Design Decisions,
  Impairment) goes further than a mature open-source ERP's documented
  feature set, not merely matching it. Disposal ("Selling an Asset,"
  "Scrapping an Asset") exists as a documented feature, but the
  specific gain/loss posting mechanics aren't detailed in public docs
  — recorded as unverified, not confirmed either way.
- **Comarch ERP Optima** (`pomoc.comarch.pl`, "Ewidencja środków
  trwałych" documentation, verified 2026-09-15) — a genuine, useful
  divergence from both this document and ERPNext: Optima generates its
  depreciation plan **on demand** ("oblicza plan amortyzacji dla
  wybranych środków trwałych" for a chosen date range, via a
  dedicated command), not upfront at acceptance — closer to Odoo's
  "computed on read" posture (already named and rejected in the
  Overview's Market Reference) than to this document's or ERPNext's
  upfront materialization. Confirms a real market split on this exact
  design question, not a consensus this document simply followed.
  Optima explicitly tracks separate "amortyzacja bilansowa i
  podatkowa" (book and tax depreciation) as a named dual-track
  feature — real-system confirmation that book/tax depreciation is a
  materially separate capability worth deferring to Phase 2 (Out of
  Scope), not a corner this document is cutting. Liquidation states
  ("zlikwidowane," "zbyte") exist in the documented asset lifecycle,
  and a "value revaluation" (rewaluacja) document exists, but neither
  the liquidation gain/loss mechanics nor whether revaluation covers
  impairment specifically are detailed in public documentation —
  recorded as unverified.
- **enova365** (`enova.pl`, Księga Inwentarzowa product page, verified
  2026-09-15) — the strongest real-system validation found for this
  document's impairment flow specifically: enova365 ships a dedicated
  **"Odpis aktualizujący"** document, described as separate from
  ordinary depreciation and used specifically to record an asset's
  loss of value — the same shape as this document's `AssetImpairment`
  entity and `recognizeImpairment` command, in a mainstream Polish
  ERP, not just this document's own reading of art. 32 ust. 4 UoR.
  Also confirms "amortyzacja bilansowa i podatkowa" as a named
  dual-track feature, the same Phase-2-worthy split Comarch shows, and
  documents "Likwidacja ŚT (LT)" as a named disposal document type
  matching this document's own OT/LT naming convention directly, not
  merely a similar concept under different names.

Together, the three systems confirm this document's naming convention
(OT/LT) and posting shape (Depreciation Expense debit, Accumulated
Depreciation credit) are exactly what the target market already
expects, while splitting on schedule timing (ERPNext upfront like this
document; Optima on-demand like Odoo) — a real design choice with
real-system precedent on both sides, not a default nobody else
considered. enova365's dedicated impairment document is the clearest
evidence yet that this document's impairment flow, which neither
ERPNext nor the accounting-pattern literature covers, is solving a
real, market-recognized requirement rather than adding scope the
market doesn't need.

## Architecture

### Entities (`data/entities.ts`)

- `AssetClass` — `code`, `name`, `suggestedUsefulLifeMonths` (nullable),
  `suggestedAnnualRatePercent` (nullable), tenant/org scoped,
  user-editable (`updatedAt`, `deletedAt` — soft delete, blocked once any
  `FixedAsset` references it). A KŚT-equivalent reference list
  (SPEC-024's `AssetClass`); unlike `LedgerAccountGroup`, this is
  user-manageable rather than system-seeded, since KŚT rates are
  starting points an organization commonly adjusts.
- `FixedAssetSettings` — one row per organization, `lowValueThresholdAmount`
  (`numeric(19,4)`), `lowValueThresholdCurrencyId` (FK-id to
  `currencies.Currency.id`), `otherOperatingExpenseAccountId`,
  `otherOperatingIncomeAccountId` (both nullable FK-ids to `ledger.
  LedgerAccount.id`, no default — see Design Decisions, Impairment; used
  by both `disposeAsset`'s gain/loss posting and `recognizeImpairment`/
  `reverseImpairment`), `saleProceedsAccountId` (nullable FK-id to
  `ledger.LedgerAccount.id`, no default — the "cash/receivable
  account" this document otherwise only ever described in prose,
  naming no actual field until now; used solely by `disposeAsset`'s
  `SALE` debit, which rejects if it is unset the same way the other
  two operating accounts are guarded), `updatedAt`. Not
  user-creatable — upserted
  via `updateFixedAssetSettings`, seeded on organization creation (see
  Module Setup).
- `FixedAsset` — `name`, `description`, `assetClassId` (FK-id to
  `AssetClass`), `acquisitionDate`, `acquisitionValue` (`numeric(19,4)`),
  `salvageValue` (`numeric(19,4)`, defaults to `0` — see Design
  Decisions), `currencyId` (FK-id to `currencies.Currency.id`), `exchangeRate`
  (nullable — rate to the organization's base currency for the booking day before `acquisitionDate` (Multi-Currency Design decision 9f), mirroring `ledger.JournalEntry.exchangeRate`; see
  Design Decisions, low-value threshold currency conversion),
  `baseAcquisitionValue` / `baseSalvageValue` (both `numeric(19,4)`,
  initialized by `acceptFixedAsset` as the rounded base-currency
  equivalents of `acquisitionValue`/`salvageValue`; `baseSalvageValue`
  changes only with a sanctioned estimate revision — the basis every
  schedule, impairment and disposal figure uses; see Design Decisions,
  "Currency of the ledger lines"),
  `entrySource` (`AP_LINKED` / `MANUAL` / `OPENING_BALANCE` /
  `IN_KIND_CONTRIBUTION`), `sourceReferenceId` (nullable FK-id to
  `accounts_payable.VendorInvoiceLine.id` — only set when `entrySource:
  'AP_LINKED'`), `depreciationMethod` (`STRAIGHT_LINE` / `ONE_TIME` /
  `DECLINING_BALANCE` reserved — see Design Decisions),
  `usefulLifeMonths` (nullable — unused for `ONE_TIME`),
  `depreciationStartDate`, `lowValueThresholdSnapshot` (nullable
  `numeric(19,4)` — see Design Decisions), `ledgerAssetAccountId`,
  `ledgerAccumulatedDepreciationAccountId`,
  `ledgerAccumulatedImpairmentAccountId`,
  `ledgerDepreciationExpenseAccountId` (four FK-ids to `ledger.
  LedgerAccount.id` — no ORM relation; all four are used for every
  `entrySource`, including `AP_LINKED` — see Design Decisions,
  "`acceptFixedAsset` always posts the capitalization entry"). The fourth,
  `ledgerAccumulatedImpairmentAccountId`, is a dedicated contra-asset
  account for impairment write-downs, kept separate from
  `ledgerAccumulatedDepreciationAccountId` — see Design Decisions,
  Impairment, "Revised 2026-09-09 (cont.)" for why reusing the
  depreciation account was corrected. `otDocumentNumber`, `otDate` (both
  nullable until accepted), `status`
  (`DRAFT` / `ACTIVE` / `FULLY_DEPRECIATED` / `DISPOSED`), tenant/org
  scoped, `updatedAt`, `deletedAt` (soft delete, blocked once `status !=
  'DRAFT'`). `acquisitionValue`, `salvageValue`, `exchangeRate`,
  `baseAcquisitionValue`, `baseSalvageValue`, `depreciationMethod`,
  `usefulLifeMonths`, `depreciationStartDate`, and the four ledger-account
  fields become immutable once `status != 'DRAFT'` (enforced by `updateFixedAsset` —
  same immutability class as `ledger.LedgerAccount.accountTypeId`);
  `reviseDepreciationParameters` alone may update useful life and both
  salvage estimates; `reopenFixedAsset` is the one documented path back to `DRAFT` (see
  Design Decisions, Commands).
- `DepreciationScheduleEntry` — `assetId` (FK-id to `FixedAsset`),
  `periodStartDate`, `periodEndDate`, `plannedAmount` (`numeric(19,4)`),
  `accruedAt` (nullable — null until the row completes), `journalEntryReferenceId`
  (nullable FK-id to `ledger.JournalEntry.id`, set atomically with
  `accruedAt` for a positive posting), tenant/org scoped. A completed
  zero-value row has `accruedAt` set and a null journal reference.
  Generated in full by `acceptFixedAsset`;
  rows with `accruedAt IS NULL` may be deleted and regenerated only while
  the asset is still `ACTIVE` and unposted (e.g. after a correction to a
  not-yet-effective schedule) — never after `accruedAt` is set, matching
  `JournalEntry`'s own append-only posture.
- `AssetDisposal` — `assetId` (FK-id to `FixedAsset`), `disposalDate`,
  `disposalType` (`SALE` / `LIQUIDATION` / `DONATION` / `SHORTAGE`),
  `proceedsAmount` (nullable `numeric(19,4)` — `SALE` only; a
  base-currency amount, converted by the caller before submission when
  the sale was denominated in another currency — see Design Decisions,
  "Currency of the ledger lines"), `netBookValueAtDisposal` (`numeric(19,4)`,
  a base-currency snapshot computed from `baseAcquisitionValue` — see Design
  Decisions), `documentNumber` (`LT-` prefixed, sequential per
  organization — same numbering posture as `JournalEntry.sequenceNumber`,
  a separate counter scoped to this document type), `notes` (nullable —
  free text; a `SHORTAGE`/niedobór note or a `SALE` note can plausibly
  name a person, so it is declared in `fixed_assets/encryption.ts`
  preemptively rather than asserted PII-free — see Final Compliance
  Report), `journalEntryReferenceId` (FK-id to `ledger.JournalEntry.id`), tenant/org
  scoped. No `updatedAt` — immutable once created, matching `JournalEntry`
  (correcting a disposal means posting a `ledger` reversal against its
  `journalEntryReferenceId`, the same "reversal, not undo" posture #5663
  established; the `AssetDisposal` record itself is never edited).
- `AssetImpairment` — one row per impairment event, of two kinds
  distinguished by `reversalOfImpairmentId`. `assetId` (FK-id to
  `FixedAsset`), `impairmentDate` (the event date for either kind of row —
  `recognizeImpairment`'s `impairmentDate` on an original loss row,
  `reverseImpairment`'s `reversalDate` on a reversal row; one column, not
  two, since exactly one event date ever applies to a given row),
  `reversalOfImpairmentId` (nullable,
  self-referencing FK-id — null on an original loss row; set on a
  reversal row, pointing at the original `AssetImpairment` it partially or
  fully reverses). On an original loss row (`reversalOfImpairmentId:
  null`): `triggerCategory` (`WITHDRAWAL_FROM_USE` / `PERMANENT_DAMAGE` /
  `TECHNOLOGY_CHANGE` / `FINANCIAL_DETERIORATION` — art. 32 ust. 4 Ustawy
  o rachunkowości, see Design Decisions, required), `carryingAmountBefore`
  (`numeric(19,4)`, snapshot, required), `recoverableAmount`
  (`numeric(19,4)`, accountant-supplied, required), `lossAmount`
  (`numeric(19,4)`, computed — `carryingAmountBefore - recoverableAmount`,
  required); `reversalAmount` is `null`. All four amounts are
  base-currency figures (see Design Decisions, "Currency of the ledger
  lines"). On a reversal row
  (`reversalOfImpairmentId` set): `reversalAmount` (`numeric(19,4)`,
  required); `triggerCategory`/`carryingAmountBefore`/
  `recoverableAmount`/`lossAmount` are `null` — a reversal is not itself a
  new impairment determination, only a partial or full undo of a prior
  one. Both kinds carry `reason` (free text — one of the four
  `triggerCategory` values is `PERMANENT_DAMAGE`, and an incident
  narrative for that trigger can as plausibly name a person as a
  `SHORTAGE` disposal note does, so `reason` is declared in
  `fixed_assets/encryption.ts` on the same precedent as
  `AssetDisposal.notes`, not asserted PII-free) and
  `journalEntryReferenceId` (FK-id to `ledger.JournalEntry.id`),
  tenant/org scoped. No `updatedAt` — immutable once created, matching
  `AssetDisposal`/`JournalEntry`; a correction to an impairment is itself
  a new `AssetImpairment` row (a reversal), never an edit.
- `DepreciationRevision` — one row per `reviseDepreciationParameters`
  call (added so the command's required `reason` is an actual, durable
  audit record, not merely a request-body field with nowhere to land).
  `assetId` (FK-id to `FixedAsset`), `revisedAt`,
  `previousUsefulLifeMonths` (`FixedAsset.usefulLifeMonths` as it stood
  immediately before this call), `remainingUsefulLifeMonths` (the revised
  value applied), `previousSalvageValue`/`newSalvageValue`
  (`numeric(19,4)` each — `newSalvageValue` equals `previousSalvageValue`
  when the caller didn't change it, so the two are always both present
  and directly comparable, in the asset transaction currency),
  `previousBaseSalvageValue`/`newBaseSalvageValue` (both `numeric(19,4)`,
  base currency; equal when unchanged), `reason` (free text — declared in
  `fixed_assets/encryption.ts` on the same precedent as
  `AssetDisposal.notes`/`AssetImpairment.reason`), tenant/org scoped. No
  `updatedAt`, no `journalEntryReferenceId` — this command posts no
  journal entry (see Design Decisions), so this row's only purpose is the
  audit trail itself; immutable once created, matching every other
  event-record entity in this module.

### Access Control (`acl.ts`)

Following the `ledger`/`customers` module convention
(`<module>.<resource>.view` / `.manage`, `manage` depends on `view`):

```typescript
export const features = [
  { id: 'fixed_assets.assets.view', title: 'View fixed assets', module: 'fixed_assets' },
  { id: 'fixed_assets.assets.manage', title: 'Register and accept fixed assets', module: 'fixed_assets', dependsOn: ['fixed_assets.assets.view'] },
  { id: 'fixed_assets.depreciation.view', title: 'View depreciation schedules', module: 'fixed_assets' },
  { id: 'fixed_assets.depreciation.accrue', title: 'Run depreciation accrual', module: 'fixed_assets', dependsOn: ['fixed_assets.depreciation.view'] },
  { id: 'fixed_assets.disposals.manage', title: 'Dispose fixed assets', module: 'fixed_assets', dependsOn: ['fixed_assets.assets.view'] },
  { id: 'fixed_assets.impairment.manage', title: 'Recognize and reverse asset impairment', module: 'fixed_assets', dependsOn: ['fixed_assets.assets.view'] },
  { id: 'fixed_assets.classes.manage', title: 'Manage asset classes', module: 'fixed_assets' },
  { id: 'fixed_assets.settings.manage', title: 'Manage fixed asset settings', module: 'fixed_assets' },
]
```

`createFixedAsset`/`updateFixedAsset`/`acceptFixedAsset`/
`reopenFixedAsset`/`reviseDepreciationParameters` require
`fixed_assets.assets.manage`;
`accrueDepreciation` requires `fixed_assets.depreciation.accrue`;
`disposeAsset` requires `fixed_assets.disposals.manage`;
`recognizeImpairment`/`reverseImpairment` require
`fixed_assets.impairment.manage` (a distinct capability from routine
asset management — see Design Decisions, Impairment);
`createAssetClass`/`updateAssetClass` require `fixed_assets.classes.manage`;
`updateFixedAssetSettings` requires `fixed_assets.settings.manage`.

### Module Setup (`setup.ts`)

```typescript
defaultRoleFeatures: {
  admin: ['fixed_assets.*'],
  employee: [
    'fixed_assets.assets.view',
    'fixed_assets.depreciation.view',
  ],
},

async seedDefaults({ em, tenantId, organizationId }) {
  // Seeds one FixedAssetSettings row with the statutory PLN low-value
  // threshold (10 000 PLN — art. 22f ust. 3 ustawy o PIT). Organizations
  // whose accounting policy uses a different figure edit it afterwards;
  // this is a starting default, not a hardcoded rule (see Design
  // Decisions). Resolves the base-currency Currency for this org via
  // `currencies` the same way `ledger`'s own seeding resolves references
  // to already-seeded modules.
  await seedFixedAssetSettings(em, { tenantId, organizationId, defaultThreshold: 10000 })
},
```

Employees get read access to the register and schedules; registering,
accepting, accruing, and disposing stay admin-only by default, consistent
with `ledger`'s own `defaultRoleFeatures` posture.

### Migration (`migrations/`)

Standard MikroORM-generated tables for the entities above. Supporting
indexes: `(organization_id, status)` on `fixed_asset` backs the assets
list's status filter and the accrual command's "all `ACTIVE` assets"
scan; `(organization_id, asset_id, accrued_at)` on
`depreciation_schedule_entry` backs both the per-asset schedule view and
`accrueDepreciation`'s "find due, unposted entries" query
(`WHERE accrued_at IS NULL AND period_end_date <= :asOf`);
`(organization_id, asset_id)` on `asset_disposal` (at most one row per
asset, enforced at the application layer in `disposeAsset` by checking
`FixedAsset.status != 'DISPOSED'` before proceeding). A separate counter
table, `asset_disposal_sequence` (`tenant_id`, `organization_id`,
`next_value`), backs `AssetDisposal.documentNumber` — same
`INSERT ... ON CONFLICT DO UPDATE ... RETURNING` allocation pattern as
`journal_entry_sequence` in `ledger`, chosen for the identical
correctness reason (a failed disposal attempt must not burn a document
number). `(organization_id, asset_id)` on `asset_impairment` backs the
per-asset impairment history view and `reverseImpairment`'s lookup of the
original `AssetImpairment` row (and its prior reversals) to compute the
remaining reversible amount. `(organization_id, asset_id)` on
`depreciation_revision` backs the per-asset revision history view.

### Commands (`commands/`)

**Financial-write serialization.** All writers of an asset's financial
state or schedule, including draft update/delete, acceptance, reopen,
revision, accrual (including disposal catch-up), impairment recognition and
reversal, and disposal, acquire the same exclusive `(tenantId,
organizationId, assetId)` database lock before deciding or writing. Use a
session advisory lock on a pinned database connection, held through the
operation and released in `finally`; connection loss releases it. Every
transaction and the ledger command must use that connection and transaction
context, with no independent ledger commit. Disposal holds the lock across
its individually committed catch-up transactions and final disposal
transaction; its internal accrual helper reuses the held lock rather than
reacquiring it. Other accruals hold it for one entry at a time. Never hold
more than one asset lock at once in a batch. Follow ledger's fiscal-period
locking protocol inside each posting transaction, after the asset lock.
Use a stable, namespaced key shared by every worker and deployment version;
a pool or proxy must preserve the same physical session until unlock. A
timeout acquiring the lock fails without financial writes. The planned
ledger dependency must support joining the caller's transaction and deferring
events until commit; verify this seam before implementation and treat its
absence as an implementation prerequisite, not as permission for a separate
ledger commit.

An initial scan is only a candidate list. After acquiring the lock, re-read
the tenant/org-scoped asset, status, version, schedule row and relevant
history, totals, reversal cap, account and period state in the transaction
that uses them. An entry already accrued, deleted by regeneration, or no
longer eligible is skipped without posting. Serialize the ledger post and local
row/status changes in that same transaction; on failure roll both back.
Optimistic headers are checked after lock acquisition and before any
catch-up; disposal's own committed updates must not conflict with its own
header. A disposal re-reads its status, accounts and disposal period before
its final posting, because its preflight precedes separate committed transactions.
Timeouts or an unknown commit outcome require reconciliation by reading
persisted schedule/disposal and ledger references before retrying. For a
lost schedule-entry commit acknowledgement, stop processing that asset in
this request. If the server can respond, report the entry as `unresolved`
with its schedule ID and no journal ID. Keep the results of entries whose
commits were acknowledged. An accrual batch may continue on other assets
using a healthy connection. Disposal must return before computing final
amounts, allocating an LT number or attempting the final transaction.

Reconciliation on retry uses committed state from the primary under a
fresh scoped asset lock, after the interrupted session has released its
lock. As a write precondition, disposal verifies schedule/ledger consistency
for the asset's scoped schedule, including rows outside the new catch-up
date. Standalone accrual verifies the candidate before deciding whether to
post. Reconcile the schedule row and ledger linkage together. For a positive row, a completed row with its
matching scoped journal proves it has posted. For a zero row, a completed
row with no journal proves it completed without posting. A still-pending
row with no matching journal is eligible for normal processing once the
earlier transaction has settled. Use the persisted reference for
`ONE_TIME` rows and the scoped schedule-entry reference tuple to check
the straight-line posting. A non-unique or unverified journal match
fails reconciliation. A candidate removed while pending by a
legitimate regeneration is no longer eligible. Under the shared transaction
and completed-row immutability rules, a committed posting or completion
cannot disappear through regeneration. Refuse further writes if the
authoritative read or lock fails, the scope cannot be verified, or
schedule and ledger evidence disagree. Never infer rollback from an
unavailable, stale or empty read alone, or infer a particular attempt's
outcome from an intervening writer's successful result. Recheck normal
eligibility and all preflights before any fresh mutation.

- `createAssetClass` / `updateAssetClass` — standard CRUD. Requires
  `fixed_assets.classes.manage`.
- `updateFixedAssetSettings` — upserts the org's single
  `FixedAssetSettings` row. Requires `fixed_assets.settings.manage`.
- `createFixedAsset` — inserts a `FixedAsset` in `status: 'DRAFT'`. For
  `entrySource: 'AP_LINKED'`, requires `sourceReferenceId`; does not post
  anything to `ledger` (the purchase was already posted, or will be, by
  `accounts_payable` itself against whichever account the invoice line
  names). For `MANUAL` / `OPENING_BALANCE` / `IN_KIND_CONTRIBUTION`, no
  posting happens at this step either — capitalization is deferred to
  `acceptFixedAsset` (see below), so a `DRAFT` asset never has a
  half-posted GL footprint. Requires `fixed_assets.assets.manage`.
- `updateFixedAsset` — standard CRUD; rejects a change to
  `acquisitionValue`, `salvageValue`, `depreciationMethod`, `usefulLifeMonths`,
  `depreciationStartDate`, or any of the four ledger-account fields once
  `status != 'DRAFT'` (the invariant the Testing Strategy checks).
  Requires `fixed_assets.assets.manage`.
All write commands validate their input with a zod schema before any
business logic or persistence, per `packages/core/AGENTS.md` → Commands;
a validation failure returns the standard 400 shape (see API Contracts).

- `acceptFixedAsset` (OT) — transitions `DRAFT` → `ACTIVE`. Reads the
  org's current `FixedAssetSettings.lowValueThresholdAmount`/
  `lowValueThresholdCurrencyId`; converts `acquisitionValue` to that
  currency via `exchangeRate` when the currencies differ (rejecting if no
  rate is resolvable — see Design Decisions); if the converted value is
  `<= threshold`, sets `depreciationMethod: 'ONE_TIME'` (overriding a
  `DRAFT`-stage choice of `STRAIGHT_LINE`, since the policy is mandatory
  once the threshold applies, not optional per-asset) and records
  `lowValueThresholdSnapshot`. **Always** computes and persists the
  base-currency basis first — `baseAcquisitionValue =
  ROUND(acquisitionValue × exchangeRate, 2)` and `baseSalvageValue =
  ROUND(salvageValue × exchangeRate, 2)` (rate `1` for a base-currency
  asset) — and every posting and schedule figure below uses those
  snapshots, never the transaction-currency inputs (see Design Decisions,
  "Currency of the ledger lines"). **Always** posts one `ledger.
  postJournalEntry` call (type `NORMAL`, `referenceType: 'FixedAsset'`,
  `referenceId: asset.id`) debiting `ledgerAssetAccountId` for
  `baseAcquisitionValue`, crediting — for `AP_LINKED`, the linked
  `VendorInvoiceLine.accountId` (resolved via a soft, try/catch
  `container.resolve` into `accounts_payable`, per Migration &
  Compatibility); for the other three sources, the caller-supplied
  `offsetAccountId` (see Design Decisions, "always posts the
  capitalization entry"). Then either generates the full
  `DepreciationScheduleEntry` set for `STRAIGHT_LINE` (one row per month
  from `depreciationStartDate` for `usefulLifeMonths`, `plannedAmount =
  (baseAcquisitionValue - baseSalvageValue) / usefulLifeMonths`, a final row
  absorbing any rounding remainder so the schedule sums exactly to
  `baseAcquisitionValue - baseSalvageValue`),
  or, for `ONE_TIME`, posts a second, separate `ledger.postJournalEntry`
  call in the same transaction (debit `ledgerDepreciationExpenseAccountId`,
  credit `ledgerAccumulatedDepreciationAccountId`, for the full
  `baseAcquisitionValue`) and
  inserts one already-`accruedAt`-set `DepreciationScheduleEntry` row
  referencing that second posting. Sets `otDocumentNumber`/`otDate`.
  Rejects if the `FiscalPeriod` covering `acquisitionDate` (for the
  capitalization posting, always attempted) or `depreciationStartDate`
  (for a `ONE_TIME` posting only) is locked — the lock check now applies
  uniformly across all `entrySource` values, since the capitalization
  posting is no longer skipped for any of them. Requires
  `fixed_assets.assets.manage`.
- `reopenFixedAsset` — reverts `ACTIVE` → `DRAFT`. Rejects unless every
  `DepreciationScheduleEntry` for the asset has `accruedAt IS NULL` (see
  Design Decisions) and rejects if any original or reversal `AssetImpairment`
  row exists, even if fully reversed (`cannot_reopen_with_impairment_history`).
  Recheck both guards under the asset lock before reversing capitalization.
  The accrual condition is one a `ONE_TIME` asset can never satisfy,
  since `acceptFixedAsset` inserts its one schedule row already
  `accruedAt`-set (see above): `reopenFixedAsset` is therefore never
  available for a `ONE_TIME` asset, by construction rather than as a
  separately-enforced rule — the same "reversal, not undo" posture
  this document already takes once any real depreciation has posted,
  just reached immediately here instead of after the first accrual.
  Calls `ledger.reverseJournalEntry` against the
  capitalization entry, deletes the unaccrued schedule rows, clears
  `otDocumentNumber`/`otDate`/`lowValueThresholdSnapshot`/`exchangeRate`/
  `baseAcquisitionValue`/`baseSalvageValue`.
  Requires `fixed_assets.assets.manage`.
- **Schedule regeneration across pending periods.** After taking the
  common asset lock, revision, impairment recognition and impairment
  reversal must re-read the scoped schedule before a write that would
  regenerate it. If a pending row's `periodEndDate` is earlier than a
  completed row's `periodEndDate`, return 409
  `schedule_regeneration_pending_gap`. Use `accruedAt` to determine
  completion, including zero rows without journals. This check uses
  schedule period order. The separate posting-date check uses ledger
  operation dates. The refusal makes no asset, schedule, revision,
  impairment or ledger write. Preserve the pending row so ordinary
  accrual can complete it on unlock. Unlocking alone does not clear
  the gap. A later request rechecks the gap and other eligibility
  rules after the earlier row completes. Accounting approval is
  required before introducing any treatment that regenerates across
  a gap while the earlier period is pending.
- `reviseDepreciationParameters` — given `assetId`,
  `remainingUsefulLifeMonths`, an optional revised `salvageValue`, and a
  required `reason`: applies the shared pending-period guard and rejects unless
  the asset is `ACTIVE`, non-`ONE_TIME`,
  with at least one unaccrued schedule entry, and rejects a resulting
  negative remaining depreciable base (see Design Decisions). Deletes the
  unaccrued `DepreciationScheduleEntry` rows and regenerates them over
  `remainingUsefulLifeMonths` from the revised remaining base, updates
  `FixedAsset.usefulLifeMonths`/`salvageValue`/`baseSalvageValue`, inserts one
  `DepreciationRevision` row (the durable record `reason` is written to —
  see Data Models), and posts no journal entry
  (prospective-only, no catch-up — see Design Decisions). Requires
  `fixed_assets.assets.manage`.
- `accrueDepreciation` — given a target `asOf` date (and optionally a
  single `assetId` to scope to one asset), finds every `ACTIVE`,
  non-`ONE_TIME` asset's `DepreciationScheduleEntry` rows with
  `accruedAt IS NULL` and `periodEndDate <= asOf`, in pages of 500 (see
  Risk Register, "Unbounded accrual scan at scale"). Process each entry
  in its own transaction. Each earlier commit survives a later failure.
  Recheck `FiscalPeriod.isLocked` under the period lock before either
  kind of completion. A locked entry stays pending and is reported in
  `skippedLockedPeriod`.
  For a positive `plannedAmount`, call `ledger.postJournalEntry` (type
  `NORMAL`, `referenceType: 'FixedAssetDepreciationScheduleEntry'`,
  `referenceId: entry.id`) debiting `ledgerDepreciationExpenseAccountId`
  and crediting `ledgerAccumulatedDepreciationAccountId` for that amount.
  Store `accruedAt` and `journalEntryReferenceId` in that transaction. For an exactly zero
  `plannedAmount`, set `accruedAt` in the same per-entry transaction and
  leave `journalEntryReferenceId` null. Emit no journal or ledger-posted
  event, and report this as `completedWithoutPosting`. The pinned ledger
  requires a strictly positive debit or credit on each line
  ([line constraint](https://github.com/open-mercato/open-mercato/blob/61bc044f43c7d8db963849fc16c1734a9795dacf/.ai/specs/2026-08-18-general-ledger-core-engine.md#L335-L344)).
  A confirmed non-lock rollback goes in `failed`. An unacknowledged commit
  goes in `unresolved` and interrupts processing for this asset (see
  Financial-write serialization). Under the asset lock, set
  `FixedAsset.status = 'FULLY_DEPRECIATED'` in the transaction that
  completes the last pending row, including a zero row. Any pending row,
  including a locked earlier row, keeps the asset `ACTIVE`. Requires
  `fixed_assets.depreciation.accrue`.
- `disposeAsset` — given `assetId`, `disposalDate`, `disposalType`, and
  (for `SALE`) `proceedsAmount`: rejects unless `status` is `ACTIVE` or
  `FULLY_DEPRECIATED` — the status-guard discipline the "Status
  guards" Design Decision already describes `disposeAsset` as
  following (corrected here to actually match: a `DRAFT` asset has no
  capitalization posting to reverse and no schedule to catch up, so it
  must be excluded the same way `recognizeImpairment` excludes it).
  **First** rejects if the `FiscalPeriod` covering `disposalDate`
  itself is locked — checked before anything is posted, so a locked
  disposal period can never be discovered only after the catch-up step
  below has already posted real, individually-committed journal
  entries for earlier periods (see Design Decisions, "Disposal always
  catches up due-but-unposted depreciation" — those entries post one per
  transaction, the same way `accrueDepreciation` posts them, and so cannot
  be rolled back together with a disposal that is rejected afterwards).
  **Also preflights the required accounts** — `saleProceedsAccountId` for
  a `SALE`, and both `otherOperatingExpenseAccountId`/
  `otherOperatingIncomeAccountId` (the gain/loss side is only known after
  the catch-up, so both are required up front) — and rejects before the
  catch-up step begins, so a missing proceeds/operating account cannot
  leave already-committed catch-up accruals behind.
  **Posting-date preflight, also before any catch-up:** under the same
  exclusive `(tenantId, organizationId, assetId)` lock, re-read the
  authoritative committed history for this tenant/org/asset: the capitalization
  journal entry from the **current successful acceptance**, every
  journal-linked `DepreciationScheduleEntry` and every original or reversal
  `AssetImpairment` row, including fully reversed impairments. A completed
  zero row has no journal date. Resolve journal references to the same
  tenant/org's committed `ledger.JournalEntry` records and compare
  `disposalDate` with each
  `JournalEntry.operationDate` (`journal_entries.operation_date`). Resolve the
  current acceptance's capitalization entry using its existing scoped ledger
  linkage (`type: 'NORMAL'`, `referenceType: 'FixedAsset'`,
  `referenceId: asset.id`); a capitalization entry already reversed by
  `reopenFixedAsset` is historical, not the current acceptance. The pinned
  ledger preserves original entries and links a `REVERSAL` through
  `referenceType: 'journal_entry'`, `referenceId: originalEntry.id`
  ([reversal linkage](https://github.com/open-mercato/open-mercato/blob/61bc044f43c7d8db963849fc16c1734a9795dacf/.ai/specs/2026-08-18-general-ledger-core-engine.md#L819-L827)).
  The reference tuple is not unique. From those scoped, unreversed
  capitalization candidates, explicitly exclude every journal id referenced
  by this asset's accrued `DepreciationScheduleEntry.journalEntryReferenceId`,
  including the second posting created by `ONE_TIME` acceptance. Resolve the
  schedule rows under the same tenant/org/asset lock and scope; keep their
  linked entries in the depreciation posting-date checks above. Exactly one
  current capitalization must remain after both exclusions. If none or more
  than one remains, reject with 409 `capitalization_history_inconsistent`
  (translated through `fixed_assets.errors.capitalization_history_inconsistent`)
  before any catch-up, journal, disposal-number, disposal or status write.
  Do not choose the first row or an earliest/latest date, and do not create,
  retag, delete or rewrite ledger/schedule history to resolve the ambiguity.
  After reopening and reaccepting, resolve the new committed capitalization
  entry under the same asset lock; neither the old reversed acceptance nor
  `acquisitionDate`/`otDate` substitutes for that entry's `operationDate`.
  This capitalization floor applies even when no depreciation or impairment
  has posted. The
  ledger prerequisite defines this date field and gives each reversal its
  own `operationDate` ([PR #5663, pinned entity definition](https://github.com/open-mercato/open-mercato/blob/61bc044f43c7d8db963849fc16c1734a9795dacf/.ai/specs/2026-08-18-general-ledger-core-engine.md#L893-L905),
  [storage-column index](https://github.com/open-mercato/open-mercato/blob/61bc044f43c7d8db963849fc16c1734a9795dacf/.ai/specs/2026-08-18-general-ledger-core-engine.md#L1041-L1046),
  [accounting-date and reversal rules](https://github.com/open-mercato/open-mercato/blob/61bc044f43c7d8db963849fc16c1734a9795dacf/.ai/specs/2026-08-18-general-ledger-core-engine.md#L661-L686));
  `accruedAt`/`postedAt` timestamps, schedule boundaries and cached
  history/totals are not substitutes for those committed posting dates.
  If `disposalDate` is earlier than any such `operationDate`, reject
  with 409 `disposal_precedes_existing_posting` (translated through
  `fixed_assets.errors.disposal_precedes_existing_posting`) before any
  new catch-up or disposal write, including disposal-number allocation or
  asset-status mutation. Retain all existing schedule rows, impairment and
  reversal history, journal entries and amounts unchanged; do not filter out,
  delete or rewrite later postings to allow the disposal. No retroactive
  reconciliation workflow is defined here. A date equal to or later than
  every existing posting date passes only this guard; all existing status,
  period, account, catch-up and amount rules still apply. Keep the asset
  lock held from this authoritative re-read through catch-up and disposal,
  so a competing financial writer cannot commit between preflight and use.
  **Only after these preflights**, the command runs
  `accrueDepreciation`'s own due-entry logic scoped to this asset,
  up to `disposalDate` (see Design Decisions, "always catches up
  due-but-unposted depreciation") — locked periods among the entries
  being caught up (as opposed to the disposal period itself, already
  cleared above) are skipped and reported back to the caller. If any
  catch-up entry is in `failed` or `unresolved`, return the catch-up
  summary without attempting final disposal. An unresolved commit also
  ends any further catch-up for this request. Reconcile under the asset
  lock before permitting a new attempt (see Financial-write serialization).
  Computes `accruedDepreciationTotal =
  SUM(journal-linked DepreciationScheduleEntry.plannedAmount for this asset)`
  (actual accrued total after the catch-up step, not the original planned
  schedule — see Design Decisions) and `netImpairmentTotal =
  SUM(AssetImpairment.lossAmount for this asset's original rows) -
  SUM(AssetImpairment.reversalAmount for this asset's reversal rows)` —
  zero for an asset that was never impaired, added here so a prior
  `recognizeImpairment` (which credits
  `ledgerAccumulatedImpairmentAccountId`, see below — its own account,
  not `ledgerAccumulatedDepreciationAccountId`, since the correction in
  Design Decisions) isn't silently dropped from the disposal figures (see
  Risk Register, "Disposal net book value computed from the wrong basis").
  `netBookValueAtDisposal = baseAcquisitionValue - accruedDepreciationTotal -
  netImpairmentTotal`. Build the disposal journal with separate debits to
  `ledgerAccumulatedDepreciationAccountId` and
  `ledgerAccumulatedImpairmentAccountId` for their respective totals, a
  credit to `ledgerAssetAccountId` for the full `baseAcquisitionValue`,
  a gain/loss line (net book value less proceeds for `SALE`, debited to
  `otherOperatingExpenseAccountId` for a loss or credited to
  `otherOperatingIncomeAccountId` for a gain), and a `SALE` proceeds
  debit to `saleProceedsAccountId`. Omit each line whose magnitude is exactly
  zero, including either accumulated balance, a break-even gain/loss and a zero
  proceeds debit if otherwise allowed by the input rules. The account
  preflights still run. Zero-line omission changes no amount or sign.
  Apply the ledger's existing line and balance validation to the remaining
  journal and route a definite rejection through the final-post failure
  contract. In the final transaction, insert the `AssetDisposal` row and
  allocate its document number via the counter table, call
  `ledger.postJournalEntry` with type `NORMAL`, `referenceType:
  'AssetDisposal'` and the disposal row ID as `referenceId`, and set
  `FixedAsset.status = 'DISPOSED'`. Requires `fixed_assets.disposals.manage`.
- **Impairment posting dates.** Both impairment commands check chronology
  under the common asset lock in the transaction that calculates carrying
  value or the reversal cap, posts and regenerates the tail. For
  `reverseImpairment`, first resolve the scoped original loss and its
  journal. Refuse a `reversalDate` earlier than that journal's
  `operationDate` with 409 `reversal_precedes_original_impairment`.
  For both commands, reuse the authoritative scoped capitalization,
  depreciation, loss and reversal date lookup described above. Refuse a
  date earlier than any of those committed `operationDate` values with
  409 `impairment_precedes_existing_posting`. This includes earlier
  partial reversals of the same original and losses that are fully
  reversed. A zero completion supplies no journal date. Propagate an
  inconsistent capitalization lookup as `capitalization_history_inconsistent`.
  If another required journal linkage cannot be verified, fail closed
  with 409 `impairment_history_inconsistent`. These refusals expose no
  journal IDs. A date equal to an applicable floor passes that check.
  Run the checks before any new journal, history or schedule write. Use
  booked rows and their amounts in the calculation and preserve completed
  schedule rows. Never drop later postings from totals or rewrite them
  to accept a backdate. A workflow to reconcile booked history or a rule
  for choosing the basis and date of a due-but-unposted period earlier
  than an impairment operation requires accounting approval before
  implementing those cases.
- `recognizeImpairment` — given `assetId`, `impairmentDate`,
  `triggerCategory`, `recoverableAmount`, and `reason`: rejects unless
  `FixedAsset.status` is `ACTIVE` or `FULLY_DEPRECIATED` — the same
  status-guard discipline `disposeAsset`/`reviseDepreciationParameters`
  apply (see Design Decisions, "Status guards"; a `ONE_TIME` asset needs
  no separate guard, since its `carryingAmountBefore` is already `0` and
  the non-positive-`lossAmount` rejection below excludes it naturally).
  Also rejects if the `FiscalPeriod` covering `impairmentDate` is locked,
  or if either `FixedAssetSettings.otherOperatingExpenseAccountId`/
  `otherOperatingIncomeAccountId` is unset. Computes
  `carryingAmountBefore = baseAcquisitionValue - accruedDepreciationTotal -
  netImpairmentTotal` (the same two aggregates `disposeAsset` computes,
  so a second impairment on an already-impaired asset correctly starts
  from the already-reduced carrying value rather than re-impairing from
  the original `acquisitionValue`) and `lossAmount = carryingAmountBefore
  - recoverableAmount`; rejects a
  non-positive `lossAmount` (a `recoverableAmount` at or above carrying
  value is not an impairment) and, for a non-`FULLY_DEPRECIATED` asset
  only, rejects `recoverableAmount < baseSalvageValue` (the regenerated
  schedule below cannot depreciate below salvage value — see Design
  Decisions; a `FULLY_DEPRECIATED` asset has no unaccrued schedule left
  to protect, so the floor there is `recoverableAmount >= 0` instead,
  already implied by the field's own non-negative validation). Posts
  one `ledger.postJournalEntry`
  (type `NORMAL`, `referenceType: 'AssetImpairment'`, `referenceId` set
  after the row is inserted) debiting `otherOperatingExpenseAccountId`,
  crediting `FixedAsset.ledgerAccumulatedImpairmentAccountId` — its own,
  dedicated contra-asset account, not `ledgerAccumulatedDepreciationAccountId`
  (see Design Decisions, "Revised 2026-09-09 (cont.)") — for `lossAmount`.
  Inserts the `AssetImpairment` row (`reversalOfImpairmentId: null`).
  Does not change `FixedAsset.status` — an impaired `ACTIVE` asset stays
  `ACTIVE` and a `FULLY_DEPRECIATED` one stays `FULLY_DEPRECIATED`.
  **Regenerates the unaccrued schedule tail** (see Design Decisions,
  "Schedule regeneration"): if the asset has any `accruedAt IS NULL`
  `DepreciationScheduleEntry` rows, deletes them and generates the same
  count of new rows starting the period immediately after the latest
  accrued entry, each `plannedAmount = (recoverableAmount - baseSalvageValue)
  / remainingPeriodCount`, final row absorbing the rounding remainder —
  the same delete-and-regenerate mechanism `reviseDepreciationParameters`
  uses, done inside the same transaction as the impairment posting. A
  `FULLY_DEPRECIATED` asset has no unaccrued rows to regenerate; the
  write-down is booked with no schedule change. Requires
  `fixed_assets.impairment.manage`.
- `reverseImpairment` — given `assetId`, the target `impairmentId` (an
  `AssetImpairment` row with `reversalOfImpairmentId: null`),
  `reversalDate`, `reversalAmount`, and `reason`: rejects if the asset's
  `FixedAsset.status` is `DISPOSED` (`DRAFT` is already impossible, since
  an impairment can only exist on a previously-accepted asset — see
  Design Decisions, "Status guards"). Also rejects if the `FiscalPeriod`
  covering `reversalDate` is locked, if `impairmentId`
  does not reference this asset, or if `reversalAmount` exceeds
  `lossAmount` minus the sum of `reversalAmount` on every existing row
  with `reversalOfImpairmentId: impairmentId` (never restore above the
  original write-down, matching the ceiling Kieso applies to its own,
  narrower held-for-disposal case — see Design Decisions). Posts one
  `ledger.postJournalEntry` (type `NORMAL`, `referenceType:
  'AssetImpairment'`) debiting `FixedAsset.ledgerAccumulatedImpairmentAccountId`
  (the same dedicated account `recognizeImpairment` credited),
  crediting `otherOperatingIncomeAccountId`, for `reversalAmount`.
  Inserts a new `AssetImpairment` row (`reversalOfImpairmentId:
  impairmentId`, `reversalAmount` set, `lossAmount: null`).
  **Regenerates the unaccrued schedule tail** the mirror-image way (see
  Design Decisions): if the asset has any `accruedAt IS NULL` rows,
  deletes and regenerates them over the same remaining period count from
  the post-reversal carrying value (`baseAcquisitionValue - baseSalvageValue -
  accruedDepreciationTotal - netImpairmentTotal`, recomputed after this
  reversal row is inserted), final row absorbing the rounding remainder,
  inside the same transaction as the reversal posting. A
  `FULLY_DEPRECIATED` asset has no unaccrued rows to regenerate. Requires
  `fixed_assets.impairment.manage`.
- *(Phase 2, not built in Phase 1 — see Design Decisions and Out of
  Scope)*: `revalueAsset`, `transferAsset`.

### Events (`events.ts`)

None in Phase 1. `fixed_assets` neither emits nor subscribes to any
event: AP-linking is a manual cross-reference the accountant sets
explicitly (Design Decisions), not something this module reacts to, and
every GL posting this module makes goes through `ledger.postJournalEntry`
directly (a downward call, consumer → dependency — the same shape
`posting_rules` already uses to call the same command).

**On the Posting Rules Engine interaction — stated honestly, not
assumed.** `postJournalEntry` emits `ledger.journal_entry.posted`
regardless of caller, and Posting Rules Engine's subscriber
(`PostingRulesEngineSubscriber`, `2026-09-06-posting-rules-engine.md` →
Design Decisions) reacts to *any* posted line whose account resolves to
`account.type.accountGroupId` → `jurisdiction: 'PL'`, `code: '4'` — the
check is account-based, not caller-based, so mechanically a
depreciation-expense posting against a zespół-4 account (e.g. `400`
Amortyzacja) is indistinguishable to that subscriber from an Accounts
Payable cost line. That said, `2026-09-06-posting-rules-engine.md`'s own
Design Decisions state its Phase 1 scope as **"AP only as the cost
source. Fixed Assets joins naturally once its own Phase 2 (`transferAsset`/
MPK) is ready"** — meaning the Posting Rules Engine author has not
targeted, and this spec's authors have not confirmed with them, the exact
scenario this module's Phase 1 `accrueDepreciation` creates. This spec
takes the position that the mechanism should work as designed (the
account-group check has no dependency on an MPK dimension being present —
its own priority-hybrid decision falls back to
`DefaultAccountPostingRule` or the sentinel `UNALLOCATED` cost center with
`PostingRulesSettings.unallocatedCostAccountId` when no
explicit dimension exists, exactly the case here, since `fixed_assets`
writes no `journal_entry_line_dimensions` row until its own Phase 2), but
does **not** claim this as a verified, zero-risk guarantee. Concretely:
this is called out as an explicit manual-QA step in Testing Strategy
(confirm the reclassification actually fires against a real
`posting_rules` installation before Phase 1 ships), and if it does not
work as expected, the fallback is unchanged and low-cost — depreciation
still posts correctly to `ledger` either way; only the zespół-5
functional-cost view would be incomplete until Posting Rules Engine's own
scope is explicitly extended, which is a one-line change on that side
(dropping the "AP only" qualifier), not a `fixed_assets` change.

### Queries / API

- Every route file under `api/` exports `openApi` (via
  `buildModuleCrudOpenApi` for the `makeCrudRoute` resources, plus
  hand-written schemas for the custom write routes and the two read-only
  lists) per `packages/core/AGENTS.md` → API Routes. See File Manifest
  (`api/openapi.ts`).
- `api/asset-classes/route.ts` — standard `makeCrudRoute` CRUD. URL:
  `/api/fixed_assets/asset-classes`.
- `api/settings/route.ts` — `GET`/`PUT` (not `makeCrudRoute` — a
  singleton, not a list) wired through the mutation guard registry
  (mapped to `update`). URL: `/api/fixed_assets/settings`.
- `api/assets/route.ts` — `makeCrudRoute` list/create (`createFixedAsset`)
  /update (`updateFixedAsset`); soft-delete blocked once
  `status != 'DRAFT'`. URL: `/api/fixed_assets/assets`.
- `api/assets/[id]/accept/route.ts` — custom write route → `acceptFixedAsset`,
  mapped to `update` in the mutation guard registry. URL:
  `/api/fixed_assets/assets/:id/accept`.
- `api/assets/[id]/reopen/route.ts` — custom write route → `reopenFixedAsset`,
  mapped to `update`. URL: `/api/fixed_assets/assets/:id/reopen`.
- `api/assets/[id]/revise-depreciation/route.ts` — custom write route →
  `reviseDepreciationParameters`, mapped to `update`. URL:
  `/api/fixed_assets/assets/:id/revise-depreciation`.
- `api/assets/[id]/dispose/route.ts` — custom write route → `disposeAsset`,
  mapped to `update`. URL: `/api/fixed_assets/assets/:id/dispose`.
- `api/depreciation-schedule/route.ts` — read-only `makeCrudRoute` list
  (no `create`) over `DepreciationScheduleEntry`, filterable by `assetId`,
  `accrued` (boolean, true when `accruedAt IS NOT NULL`, including
  completion without posting). URL:
  `/api/fixed_assets/depreciation-schedule`.
- `api/depreciation/accrue/route.ts` — custom write route → `accrueDepreciation`,
  mapped to `update`. URL: `/api/fixed_assets/depreciation/accrue`.
- `api/disposals/route.ts` — read-only `makeCrudRoute` list (no `create`
  — disposals are only created via `disposeAsset`) over `AssetDisposal`,
  filterable by `assetId`. URL: `/api/fixed_assets/disposals`.
- `api/assets/[id]/impairments/route.ts` — custom write route →
  `recognizeImpairment`, mapped to `update`. URL:
  `/api/fixed_assets/assets/:id/impairments`.
- `api/assets/[id]/impairments/[impairmentId]/reverse/route.ts` — custom
  write route → `reverseImpairment`, mapped to `update`. URL:
  `/api/fixed_assets/assets/:id/impairments/:impairmentId/reverse`.
- `api/impairments/route.ts` — read-only `makeCrudRoute` list (no
  `create` — impairment rows are only created via `recognizeImpairment`/
  `reverseImpairment`) over `AssetImpairment`, filterable by `assetId`.
  URL: `/api/fixed_assets/impairments`.

### Backend Pages (`backend/fixed_assets/`)

- `assets/page.tsx` (+ `create/page.tsx`, `[id]/page.tsx`) — `DataTable`
  + `CrudForm` for `FixedAsset`, with `<StatusBadge>` for `status` and row
  actions "Accept (OT)", "Reopen", "Revise", "Recognize impairment",
  "Reverse impairment", and "Dispose" (all `useGuardedMutation`, not
  `CrudForm` — none is a field-level edit), gated on
  `fixed_assets.assets.manage` / `fixed_assets.impairment.manage` /
  `fixed_assets.disposals.manage` respectively (see Access Control), each
  behind a confirmation dialog (`useConfirmDialog()`) since all are
  one-way transitions.
- `asset-classes/page.tsx` (+ create/edit) — `DataTable` + `CrudForm` for
  `AssetClass`.
- `depreciation-schedule/page.tsx` — read-only `DataTable` over
  `listDepreciationScheduleEntries`, filterable by asset and accrual
  status, plus a toolbar "Accrue depreciation" action (opens a dialog to
  pick an `asOf` date, calls `accrueDepreciation`, and reports posted vs.
  skipped-locked-period counts via `flash(...)`).
- `disposals/page.tsx` — read-only `DataTable` over `listAssetDisposals`;
  no create form (see API Contracts).
- `impairments/page.tsx` — read-only `DataTable` over
  `listAssetImpairments`, showing both original loss rows and their
  reversal rows (linked via `reversalOfImpairmentId`) per asset; no
  create form — impairment/reversal both originate from an asset's own
  row actions, same posture as `disposals/page.tsx`.
- `settings/page.tsx` — a single-record settings form (not `CrudForm`'s
  list-backed pattern — a bespoke small form calling `useGuardedMutation`
  against `api/fixed_assets/settings`, the same shape
  `ledger`'s non-`CrudForm` `FiscalPeriod` lock action uses) for
  `lowValueThresholdAmount`/`lowValueThresholdCurrencyId`/
  `otherOperatingExpenseAccountId`/`otherOperatingIncomeAccountId`/
  `saleProceedsAccountId`.

## Data Models

### AssetClass

Tenant/org scoped reference list, user-manageable (unlike `ledger.
LedgerAccountGroup`, which is system-seeded). `suggestedUsefulLifeMonths`/
`suggestedAnnualRatePercent` pre-fill `FixedAsset`'s equivalent fields on
create but do not constrain them — an accountant can override per asset.
Soft delete blocked once any `FixedAsset` references the class.

### FixedAssetSettings

One row per organization. `lowValueThresholdAmount`/
`lowValueThresholdCurrencyId` govern the low-value one-time write-off
decision (see Design Decisions); read by `acceptFixedAsset` at the moment
of acceptance and snapshotted onto the asset (`FixedAsset.
lowValueThresholdSnapshot`) so a later change here never retroactively
reclassifies an already-accepted asset. `otherOperatingExpenseAccountId`/
`otherOperatingIncomeAccountId` (nullable, no default) are read by both
`disposeAsset` and `recognizeImpairment`/`reverseImpairment` — see Design
Decisions, Impairment, for why these two commands share the same pair of
accounts rather than each declaring its own. `saleProceedsAccountId`
(nullable, no default) is read only by `disposeAsset` for a `SALE`'s
proceeds debit; the command rejects before the catch-up step when it is
unset, the same guard posture as the two operating accounts.

### FixedAsset

One row per physical asset. `entrySource` determines whether
`sourceReferenceId` is populated (`AP_LINKED` only) and which account
`acceptFixedAsset`'s capitalization entry credits (the linked
`VendorInvoiceLine.accountId` for `AP_LINKED`, a caller-supplied
`offsetAccountId` otherwise) — `acceptFixedAsset` posts that
capitalization entry for **every** `entrySource`, including `AP_LINKED`
(see Design Decisions; AP posts vendor invoice lines only to group 3/4
accounts, never directly to an asset account, so the reclassification
onto the asset register always happens at acceptance). `acquisitionValue`,
`depreciationMethod`, `usefulLifeMonths`, `depreciationStartDate`,
`salvageValue`, and the four ledger-account fields are immutable once
`status != 'DRAFT'` —
enforced by `updateFixedAsset`, the same immutability class `ledger.
LedgerAccount.accountTypeId` uses once posted entries exist, for the
identical reason: changing them after depreciation has started would
silently reinterpret history already posted to GL.
`baseAcquisitionValue`/`baseSalvageValue` hold the rounded base-currency
basis and current salvage estimate, initialized at acceptance; every derived figure the UI or a command
reports (net book value, schedule totals, disposal gain/loss) uses them,
not the transaction-currency inputs. `status` moves
`DRAFT` → `ACTIVE` (via `acceptFixedAsset`) → `FULLY_DEPRECIATED` (via
`accrueDepreciation`, automatic when no pending schedule rows remain) or
→ `DISPOSED` (via `disposeAsset`, from either `ACTIVE` or
`FULLY_DEPRECIATED`); `reopenFixedAsset` moves `ACTIVE` back to `DRAFT`,
but only before any schedule entry has accrued and with no impairment
history (see Design Decisions).

### DepreciationScheduleEntry

One row per depreciation period per asset, generated in full by
`acceptFixedAsset` and persisted. A pending row has null `accruedAt` and
`journalEntryReferenceId`. A positive posting sets both atomically
(also at acceptance for the single `ONE_TIME` row). A due zero row in
an unlocked period completes with `accruedAt` set and a null journal
reference. Both forms of completion count for schedule status, reopen
and regeneration guards. Only journal-linked rows contribute booked
amounts and posting dates. An unaccrued row (`accruedAt IS NULL`)
may be deleted and regenerated if the asset's schedule needs correction
before that period is reached — three commands are sanctioned to do this
after acceptance (see Design Decisions): `reviseDepreciationParameters`
replaces the entire unaccrued tail with a new one computed from the
revised remaining useful life and/or salvage value; `recognizeImpairment`
and `reverseImpairment` replace it, count-preserved, computed from the
post-impairment/post-reversal carrying value, so the tail never keeps
summing to a pre-impairment depreciable base. An accrued row never
changes — matching `JournalEntry`'s append-only posture, since each
accrued row already has a real, posted `JournalEntry` behind it.

### AssetDisposal

One row per disposed asset (at most one — enforced by `disposeAsset`
checking `status != 'DISPOSED'` before proceeding). `netBookValueAtDisposal`
is a snapshot computed from the asset's *actual* accrued depreciation
**and** its net impairment history at the moment of disposal, after
`disposeAsset`'s own catch-up accrual step (see Design Decisions) — not
the original planned schedule, and not whatever happened to be accrued
before that catch-up ran, and not the pre-impairment carrying value for
an asset that was ever impaired. An asset disposed before its schedule
completes, disposed with unrun accrual still pending, or disposed after
one or more impairment/reversal events, all resolve to the same correct,
up-to-date figure. `documentNumber`
is allocated atomically per organization (same allocation pattern as
`ledger.JournalEntry.sequenceNumber`), gapless in disposal order. No
`updatedAt` — immutable once created; a correction is a `ledger` reversal
against `journalEntryReferenceId`, not an edit to this row.

### AssetImpairment

Two row kinds sharing one table (see Architecture → Entities): an
original loss row (`reversalOfImpairmentId: null`) and a reversal row
(`reversalOfImpairmentId` set, pointing back at the original). An asset
may accumulate more than one original impairment over its life (each
computed against the then-current carrying value, which already reflects
any earlier impairment — see Architecture → Commands,
`recognizeImpairment`), and each original impairment may be reversed
partially, more than once, as its cause recedes gradually — the sum of
`reversalAmount` across a given original's reversal rows can never exceed
that original's `lossAmount` (enforced by `reverseImpairment`). Both
`disposeAsset` and a later `recognizeImpairment` read the asset's full
`AssetImpairment` history to compute `netImpairmentTotal`, so no separate
running-balance column is kept on `FixedAsset` itself — consistent with
this module's preference for computing from the append-only history
rather than maintaining a denormalized total that could drift (the same
reasoning behind computing `netBookValueAtDisposal` from
`DepreciationScheduleEntry` rows rather than a stored balance).

### DepreciationRevision

One row per `reviseDepreciationParameters` call — the durable audit
record the command's `reason` field is actually written to (see Design
Decisions; a required input field with no persisted destination would
make the "audit trail" claim there false). Purely a record: no
`journalEntryReferenceId` (the command posts no journal entry) and no
effect on any other entity's read path — `FixedAsset.usefulLifeMonths`/
`salvageValue` are updated directly by the same command, so this table is
history, not the source of truth for the asset's current parameters.

## API Contracts

### `POST /api/fixed_assets/assets`

Standard `makeCrudRoute` create (`createFixedAsset`).

- **Request body**: `{ name, description?, assetClassId?, acquisitionDate,
  acquisitionValue, salvageValue?, currencyId, entrySource, sourceReferenceId?,
  depreciationMethod, usefulLifeMonths?, depreciationStartDate,
  ledgerAssetAccountId, ledgerAccumulatedDepreciationAccountId,
  ledgerAccumulatedImpairmentAccountId, ledgerDepreciationExpenseAccountId }`.
  `ledgerAccumulatedImpairmentAccountId` is required alongside the other
  three ledger-account fields (see Design Decisions, Impairment — a
  dedicated contra-asset account for impairment write-downs, distinct
  from `ledgerAccumulatedDepreciationAccountId`). `sourceReferenceId` required iff
  `entrySource === 'AP_LINKED'`; `usefulLifeMonths` required iff
  `depreciationMethod === 'STRAIGHT_LINE'`; `salvageValue` defaults to `0`
  and must be `< acquisitionValue` (see Design Decisions).
- **Response 201**: `FixedAssetDto` — the fields above plus `id`,
  `status: 'DRAFT'`, `updatedAt`.
- **Response 400**: zod validation error (including `salvageValue >=
  acquisitionValue`), or `sourceReferenceId` present
  without `entrySource: 'AP_LINKED'` (or vice versa).
- **Response 403**: caller lacks `fixed_assets.assets.manage`.

### `POST /api/fixed_assets/assets/:id/accept`

Custom write route (`acceptFixedAsset`), mapped to `update` in the
mutation guard registry.

- **Request body**: `{ otDocumentNumber, otDate, offsetAccountId? }`.
  `offsetAccountId` (FK-id to `ledger.LedgerAccount.id`) is required iff
  the asset's `entrySource !== 'AP_LINKED'` (the capitalization entry's
  credit side); rejected as extraneous otherwise.
- **Headers**: `x-om-ext-optimistic-lock-expected-updated-at` (optional,
  enforced per the repo's default-ON optimistic-lock contract).
- **Response 200**: `FixedAssetDto` with `status: 'ACTIVE'`,
  `otDocumentNumber`, `otDate`, the persisted `baseAcquisitionValue`/
  `baseSalvageValue`, and (if the low-value threshold applied)
  `depreciationMethod: 'ONE_TIME'` reflecting the override.
- **Response 400**: zod validation error (e.g. `offsetAccountId` missing
  for a non-`AP_LINKED` asset, or present for an `AP_LINKED` one), or no
  exchange rate resolvable for the low-value threshold comparison (see
  Design Decisions).
- **Response 409**: `OptimisticLockConflictBody`, or the covering
  `FiscalPeriod` is locked (a distinct, named error code — see
  Internationalization).
- **Response 403**: caller lacks `fixed_assets.assets.manage`.

### `POST /api/fixed_assets/assets/:id/reopen`

Custom write route (`reopenFixedAsset`), mapped to `update`.

- **Request body**: none.
- **Headers**: `x-om-ext-optimistic-lock-expected-updated-at` (optional,
  enforced per the repo's default-ON optimistic-lock contract —
  `reopenFixedAsset` changes `FixedAsset.status`/`otDocumentNumber`/
  `otDate`/`lowValueThresholdSnapshot`/`exchangeRate`, the same class of
  write `accept` already guards).
- **Response 200**: `FixedAssetDto` with `status: 'DRAFT'`.
- **Response 409**: `OptimisticLockConflictBody`, or at least one
  `DepreciationScheduleEntry` for this
  asset already has `accruedAt` set (`cannot_reopen_after_accrual`), or
  any impairment history exists (`cannot_reopen_with_impairment_history`).
  These are distinct localized error codes (see Internationalization).
- **Response 403**: caller lacks `fixed_assets.assets.manage`.

### `POST /api/fixed_assets/assets/:id/revise-depreciation`

Custom write route (`reviseDepreciationParameters`), mapped to `update`.

- **Request body**: `{ remainingUsefulLifeMonths, salvageValue?, reason }`
  — zod-validated (`remainingUsefulLifeMonths` a positive integer,
  `reason` non-empty, `salvageValue` non-negative and denominated in the
  asset transaction currency); convert the proposed value using the stored
  acquisition rate before validating the revised base.
- **Headers**: `x-om-ext-optimistic-lock-expected-updated-at` (optional,
  enforced per the repo's default-ON optimistic-lock contract —
  `reviseDepreciationParameters` updates `FixedAsset.usefulLifeMonths`/
  `salvageValue`, the same class of write `accept` already guards).
- **Response 200**: `FixedAssetDto` with the revised
  `usefulLifeMonths`/`salvageValue`/`baseSalvageValue`, plus `depreciationSchedule:
  DepreciationScheduleEntryDto[]` (the regenerated unaccrued tail, so the
  caller can render the new schedule without a second request) and
  `revisionId` (the inserted `DepreciationRevision` row's id).
- **Response 400**: zod validation error, or the revision would produce a
  negative remaining depreciable base (see Design Decisions).
- **Response 409**: `OptimisticLockConflictBody`, or the asset is not
  `ACTIVE`, is `ONE_TIME`, has no pending row left to revise, or the
  shared pending-period guard returns `schedule_regeneration_pending_gap`.
  These refusals have distinct localized codes.
- **Response 403**: caller lacks `fixed_assets.assets.manage`.

### `POST /api/fixed_assets/depreciation/accrue`

Custom write route (`accrueDepreciation`), mapped to `update`.

- **Request body**: `{ asOf, assetId? }` — zod-validated (`asOf` a valid
  date, `assetId` a valid uuid when present). A call without `assetId`
  processes every due entry across all `ACTIVE`, non-`ONE_TIME` assets; a
  call with `assetId` processes only that asset's due entries. Both forms
  share the identical per-entry transaction, idempotent-selection and
  locked-period semantics — scoping only narrows the selection, it never
  changes how a single entry is posted or reported.
- **Response 200**: `AccrualResult` contains five disjoint arrays:
  `posted: { assetId, scheduleEntryId, journalEntryReferenceId }[]`,
  `completedWithoutPosting: { assetId, scheduleEntryId }[]`,
  `skippedLockedPeriod: { assetId, scheduleEntryId, periodId }[]`,
  `failed: { assetId, scheduleEntryId, error }[]`, and
  `unresolved: { assetId, scheduleEntryId }[]`. Report only outcomes
  observed by this request. `posted` and `completedWithoutPosting`
  contain confirmed commits. `failed` covers confirmed rollbacks
  other than locked periods. `unresolved` identifies missing commit
  acknowledgements that require reconciliation. An unattempted row
  belongs in none of the arrays. Emit sanitized errors and return only
  identifiers from the authorized tenant/org scope.
- **Response 400**: zod validation error.
- **Response 403**: caller lacks `fixed_assets.depreciation.accrue`.

### `POST /api/fixed_assets/assets/:id/dispose`

Custom write route (`disposeAsset`), mapped to `update`.

- **Request body**: `{ disposalDate, disposalType, proceedsAmount?,
  notes? }`. `proceedsAmount` required iff `disposalType === 'SALE'`,
  rejected otherwise — zod-validated, and expressed in **base currency**
  (convert before submit when the sale was denominated in another
  currency; see Design Decisions, "Currency of the ledger lines").
- **Headers**: `x-om-ext-optimistic-lock-expected-updated-at` (optional,
  enforced per the repo's default-ON optimistic-lock contract —
  `disposeAsset` sets `FixedAsset.status = 'DISPOSED'`, the same class
  of write `accept` already guards).
- **Response 200**: `AssetDisposalDto` — `{ id, assetId, disposalDate,
  disposalType, proceedsAmount, netBookValueAtDisposal, documentNumber,
  journalEntryReferenceId, catchUpAccrual }`. The catch-up summary uses
  the five `AccrualResult` arrays without the redundant `assetId` on
  their entries. Both `failed` and `unresolved` are empty on success.
- **Response 400**: zod validation error.
- **Response 422**: `{ code: 'disposal_catch_up_failed',
  disposalPerformed: false, catchUpAccrual }` for a confirmed catch-up
  failure with no unresolved entries. Final disposal was never attempted.
- **Response 409 (unresolved catch-up)**: `{ code:
  'disposal_catch_up_outcome_unresolved', disposalPerformed: false,
  catchUpAccrual }` if catch-up lost a commit acknowledgement. This
  takes precedence over 422 if both arrays are nonempty. `unresolved`
  names the affected schedule row with no journal ID. The other arrays
  retain known results, including journal references for earlier confirmed
  posts. The final disposal transaction never started. Before a fresh
  submission can write, reconciliation must succeed under the scoped
  asset lock as described in Commands.
- **Response 500**: `{ code: 'disposal_post_failed', disposalPerformed:
  false, catchUpAccrual }` if the final disposal transaction definitively
  rolls back. A final precondition rejection after catch-up uses 409 with
  its named code and the same `disposalPerformed: false` and summary.
  These final-stage outcomes have empty `failed` and `unresolved` arrays.
  An unacknowledged final commit or a lost disposal response cannot
  establish `disposalPerformed: false`. The client must reconcile the
  asset, disposal and ledger before retrying. Errors do not expose raw
  internal details.
- **Response 409**: `OptimisticLockConflictBody`; the asset's `status` is
  `DRAFT` or `DISPOSED` (distinct, named codes
  `cannot_dispose_inactive_asset` / `already_disposed` — a `DRAFT` asset
  has no capitalization posting to reverse and no schedule to catch up);
  the `FiscalPeriod` covering `disposalDate` itself is locked;
  `disposal_precedes_existing_posting` when the locked, authoritative
  posting-date preflight above finds the current acceptance's committed
  capitalization, or any committed depreciation, impairment or
  impairment-reversal `JournalEntry.operationDate` later
  than `disposalDate`; `capitalization_history_inconsistent` when the scoped
  current-capitalization lookup has zero or multiple results after excluding
  reversed acceptances and accrued schedule-linked entries; or a required account is unset in
  `FixedAssetSettings` —
  `saleProceedsAccountId` for `SALE`, or either
  `otherOperatingExpenseAccountId`/`otherOperatingIncomeAccountId`
  (distinct, named codes — see Internationalization). The catch-up
  step's own per-entry locked periods are reported in `catchUpAccrual`,
  not a 409. The posting-date refusal occurs before catch-up and returns
  `{ code: 'disposal_precedes_existing_posting', disposalPerformed: false,
  catchUpAccrual: { posted: [], completedWithoutPosting: [],
  skippedLockedPeriod: [], failed: [], unresolved: [] } }`;
  this request makes zero new catch-up or disposal writes and leaves all
  previously committed history intact.
  The capitalization-cardinality refusal has the same `disposalPerformed: false`
  and empty `catchUpAccrual` arrays, with `code: 'capitalization_history_inconsistent'`;
  it likewise leaves every existing record unchanged and exposes no journal ids.
- **Response 403**: caller lacks `fixed_assets.disposals.manage`.

### `POST /api/fixed_assets/assets/:id/impairments`

Custom write route (`recognizeImpairment`), mapped to `update`.

- **Request body**: `{ impairmentDate, triggerCategory, recoverableAmount,
  reason }` — zod-validated (`triggerCategory` one of the four enum
  values, `recoverableAmount` a non-negative **base-currency** amount,
  `reason` non-empty).
- **Optimistic locking**: not applicable, and deliberately not exposed:
  the command never mutates a `FixedAsset` field and inserts only
  append-only `AssetImpairment` rows, so there is no version to guard.
  Concurrent recognitions are serialized by the per-asset schedule
  lock and bounded by the carrying-value recomputation inside the transaction
  (see Risk Register, "Schedule regeneration applied to already-closed
  periods").
- **Response 201**: `AssetImpairmentDto` — `{ id, assetId, impairmentDate,
  triggerCategory, carryingAmountBefore, recoverableAmount, lossAmount,
  reversalOfImpairmentId: null, reason, journalEntryReferenceId }`.
- **Response 400**: zod validation error, `recoverableAmount >=`
  the computed carrying value (not an impairment), or, for a
  non-`FULLY_DEPRECIATED` asset, `recoverableAmount < baseSalvageValue`
  (the regenerated schedule cannot depreciate below salvage value —
  see Design Decisions; not applicable to a `FULLY_DEPRECIATED` asset,
  which has no unaccrued schedule to protect).
- **Response 409**: the asset's `status` is not `ACTIVE` or
  `FULLY_DEPRECIATED`, the `FiscalPeriod` covering `impairmentDate` is
  locked, either operating account is unset in `FixedAssetSettings`, or
  the scoped chronology check returns `impairment_precedes_existing_posting`,
  `capitalization_history_inconsistent` or `impairment_history_inconsistent`.
  The pending-period guard returns `schedule_regeneration_pending_gap`.
  These refusals occur before any writes.
- **Response 403**: caller lacks `fixed_assets.impairment.manage`.

### `POST /api/fixed_assets/assets/:id/impairments/:impairmentId/reverse`

Custom write route (`reverseImpairment`), mapped to `update`.

- **Request body**: `{ reversalDate, reversalAmount, reason }` —
  zod-validated (`reversalAmount` positive, a **base-currency** amount).
- **Optimistic locking**: not applicable for the same reason as
  `recognizeImpairment` — append-only rows, no `FixedAsset` mutation; the
  remaining-reversible-amount cap is rechecked under the common per-asset
  lock in the same transaction as the reversal posting.
- **Response 201**: `AssetImpairmentDto` — a new row with
  `reversalOfImpairmentId: impairmentId`, `reversalAmount` set,
  `triggerCategory`/`carryingAmountBefore`/`recoverableAmount`/
  `lossAmount: null` (see Data Models).
- **Response 400**: zod validation error, or `reversalAmount` exceeds the
  target impairment's remaining reversible amount (see Design Decisions).
- **Response 404**: `impairmentId` does not reference an original
  impairment (`reversalOfImpairmentId: null`) on this asset.
- **Response 409**: the asset's `status` is `DISPOSED`, or the
  `FiscalPeriod` covering `reversalDate` is locked, the reversal date
  precedes the original loss (`reversal_precedes_original_impairment`),
  or the common chronology check rejects
  (`impairment_precedes_existing_posting`,
  `capitalization_history_inconsistent` or `impairment_history_inconsistent`).
  The pending-period guard returns `schedule_regeneration_pending_gap`.
  These refusals occur before any writes.
- **Response 403**: caller lacks `fixed_assets.impairment.manage`.

`AssetClass`/`FixedAssetSettings` list/create/update, and the three
read-only lists (`depreciation-schedule`, `disposals`, `impairments`),
follow the standard `makeCrudRoute` request/response shape (see
`packages/core/AGENTS.md` → CRUD Routes) — not repeated here since none
of it is unique to this module. All three read-only lists use
`DataTable`'s page/pageSize pagination, capped at 100 (root `AGENTS.md`
→ "UI & HTTP": "Keep `pageSize` at or below 100" — `packages/core/
AGENTS.md` has no dedicated Pagination section, and the rule itself
caps page size without mandating a cursor scheme).

## Internationalization (i18n)

All user-facing strings resolve through `useT()` client-side /
`resolveTranslations()` server-side — no hard-coded labels. Keys needed:

- Status labels: `fixed_assets.status.draft`, `.active`,
  `.fully_depreciated`, `.disposed`.
- Entry source labels: `fixed_assets.entry_source.ap_linked`, `.manual`,
  `.opening_balance`, `.in_kind_contribution`.
- Depreciation method labels: `fixed_assets.depreciation_method.
  straight_line`, `.one_time`.
- Disposal type labels: `fixed_assets.disposal_type.sale`, `.liquidation`,
  `.donation`, `.shortage`.
- Action labels: `fixed_assets.actions.accept`, `.dispose`, `.accrue`,
  `.reopen`, `.revise`, `.recognize_impairment`, `.reverse_impairment`.
- Trigger category labels: `fixed_assets.impairment_trigger.
  withdrawal_from_use`, `.permanent_damage`, `.technology_change`,
  `.financial_deterioration`.
- Error messages: `fixed_assets.errors.period_locked`,
  `.already_disposed`, `.source_reference_required`,
  `.offset_account_required`, `.useful_life_required`,
  `.exchange_rate_unavailable`, `.cannot_reopen_after_accrual`,
  `.cannot_reopen_with_impairment_history`, `.disposal_catch_up_failed`,
  `.disposal_post_failed`, `.disposal_precedes_existing_posting`,
  `.capitalization_history_inconsistent`,
  `.salvage_value_exceeds_acquisition_value`,
  `.cannot_revise_inactive_asset`, `.cannot_revise_one_time_asset`,
  `.no_unaccrued_periods_to_revise`, `.revision_yields_negative_base`,
  `.operating_account_not_configured`, `.recoverable_amount_not_below_carrying_value`,
  `.reversal_exceeds_original_impairment`,
  `.reversal_precedes_original_impairment`, `.impairment_precedes_existing_posting`,
  `.impairment_history_inconsistent`, `.disposal_catch_up_outcome_unresolved`,
  `.schedule_regeneration_pending_gap`,
  `.cannot_impair_inactive_asset`, `.recoverable_amount_below_salvage_value`,
  `.cannot_reverse_impairment_disposed_asset`,
  `.cannot_dispose_inactive_asset`,
  `.sale_proceeds_account_not_configured`.
- Confirmation copy: `fixed_assets.confirm.accept_body`,
  `.dispose_body`, `.reopen_body`, `.revise_body`,
  `.recognize_impairment_body`, `.reverse_impairment_body` (all
  interpolate the asset name).
- Accrual result toast: `fixed_assets.accrue.result` (interpolates
  posted/completed-without-posting/skipped/failed/unresolved counts).
- Schedule and reconciliation copy: `fixed_assets.schedule.completed_without_posting`,
  `fixed_assets.accrue.outcome_unresolved`, and
  `fixed_assets.dispose.outcome_unresolved` for a lost final response.
- Disposal result copy: `fixed_assets.dispose.catch_up_warning`
  (interpolates the skipped-locked-period count from `catchUpAccrual`,
  shown only when non-zero).
- Revise/impairment helper copy: `fixed_assets.revise.
  consider_impairment_hint` (shown on the Revise dialog when the entered
  `remainingUsefulLifeMonths` implies a large jump in the periodic
  depreciation amount — see Risk Register, "Useful-life revision masking
  an unrecognized impairment").

## UI/UX

- **Assets list** (`assets/page.tsx`): `DataTable` columns — name, asset
  class, acquisition date/value, `<StatusBadge>` for status, useful life,
  net book value (derived client-side from `baseAcquisitionValue` minus
  accrued schedule total minus net impairment, not a stored column — see
  Architecture → Commands, `disposeAsset`'s `netImpairmentTotal`). Row
  actions "Accept (OT)" (visible only for `DRAFT`), "Reopen" (visible only
  for `ACTIVE` assets with zero accrued schedule entries and no impairment
  history — see Design
  Decisions, `reopenFixedAsset`), "Revise" (visible only for `ACTIVE`,
  non-`ONE_TIME` assets with at least one unaccrued schedule entry — opens
  the Revise depreciation dialog below), "Recognize impairment" (visible
  only for `ACTIVE`/`FULLY_DEPRECIATED` assets), "Reverse impairment"
  (visible only when the asset is not `DISPOSED` **and** has at least one
  not-fully-reversed original `AssetImpairment` row — matching the
  server-side status guard, so a `DISPOSED` asset's already-booked
  impairment history stays visible on the Impairments list without
  offering an action the server would now reject), and "Dispose" (visible
  only for
  `ACTIVE`/`FULLY_DEPRECIATED`) — all text-labeled row actions, not
  icon-only, so no `aria-label` is required by the DS rule for icon-only
  controls; the icon each carries is decorative alongside its visible
  label. Each action is `useGuardedMutation(...).runMutation(...)` behind
  `useConfirmDialog()` with `Cmd/Ctrl+Enter` to confirm and `Escape` to
  cancel, passing `retryLastMutation` in the injection context and
  using `surfaceRecordConflict` for version conflicts. Show named business
  refusals as localized errors and suppress retry of an unresolved mutation
  until reconciliation — the same guarded-row-action
  pattern `ledger`'s `FiscalPeriod` lock/unlock action already uses, since
  none of these is a field-level `CrudForm` edit. On
  `schedule_regeneration_pending_gap`, the revise and impairment dialogs
  explain that the earlier period must be completed and link to the
  asset’s depreciation schedule.
- **Asset create/edit form** (`CrudForm`): acquisition fields (including
  an optional salvage value, defaulting to and usually left at zero), an
  entry-source selector that conditionally reveals either a
  `VendorInvoiceLine` picker (`AP_LINKED`) or nothing extra (the other
  three sources), a depreciation-method selector (`ONE_TIME` shown as
  disabled/informational once the low-value threshold applies — decided
  by the server at acceptance, not user-selectable), and four
  `LedgerAccount` pickers (asset, accumulated depreciation, accumulated
  impairment, depreciation expense — see Design Decisions, Impairment,
  for why the impairment account is its own field rather than reusing the
  depreciation one). Once `status != 'DRAFT'`, the financial fields
  render read-only with an inline note explaining why (`fixed_assets.
  errors` copy), rather than silently rejecting a submit.
- **Accept (OT) dialog**: collects `otDocumentNumber`/`otDate` and, when
  required, the offset account; on success shows an `<Alert
  variant="success">` summarizing whether the low-value threshold applied.
- **Depreciation schedule view** (`depreciation-schedule/page.tsx`):
  per-asset schedule as a `DataTable`. Link posted rows to their
  `JournalEntry`; label completed zero rows without a link. The "Accrue
  depreciation" action opens a date picker and shows the five result
  counts. Keep success feedback for a fully completed run, the
  locked-period warning for skipped rows and the error alert for confirmed
  failures. An unresolved outcome uses a localized warning and offers a
  refresh of the scoped schedule and asset. Do not retry automatically or present a pending
  result as a confirmed failure.
- **Dispose dialog**: `disposalType` selector, conditional
  `proceedsAmount` field for `SALE`, a read-only computed net-book-value
  preview (net of any prior impairment — see Architecture → Commands)
  before submit so the accountant sees the gain/loss impact before
  confirming. For `SALE`, if `saleProceedsAccountId` is unset — or, for
  any type, if either operating account is unset — the dialog disables
  submission and explains which settings field is missing, linking to
  Settings, rather than letting the server reject after a failed attempt.
  On success, if the response's `catchUpAccrual.
  skippedLockedPeriod` is non-empty, an `<Alert variant="warning">` names
  the count so the accountant knows the booked net book value may not
  reflect a still-locked period's depreciation (`fixed_assets.dispose.
  catch_up_warning`).
  On definite partial failure, show a localized error stating this request
  did not dispose the asset. Show the known catch-up buckets and link only
  confirmed journal IDs. For `disposal_catch_up_outcome_unresolved`, show a
  localized warning that this request did not attempt disposal and that
  the named catch-up row's outcome is unknown. Keep the confirmed results
  visible, with links to confirmed journals and no link for the unresolved
  row. Disable automatic and immediate retry. Require a scoped asset and
  schedule refresh and explicit reconfirmation before fresh submission
  with the current version. The server's locked reconciliation must
  succeed before that submission can make writes. A refresh that cannot
  establish the row's outcome leaves the warning active. For a lost
  final disposal response, show that disposal itself may have committed and reconcile the asset, disposal and
  ledger before allowing a new attempt.
- **Recognize impairment dialog**: `impairmentDate`, `triggerCategory`
  selector, `recoverableAmount` field, required `reason`; shows a
  read-only current carrying value for reference and the resulting
  `lossAmount` computed live as `recoverableAmount` is entered. Disabled
  with an inline note (rather than hidden) when either operating account
  is unset in Settings, since that is the more actionable message for an
  accountant who reaches this dialog before Settings has been configured.
- **Reverse impairment dialog**: a picker over the asset's own
  not-fully-reversed original impairments (most Phase 1 assets have at
  most one), `reversalDate`, `reversalAmount` (capped client-side at the
  selected impairment's remaining reversible amount, with the server
  enforcing the same cap), required `reason`.
- **Impairments list** (`impairments/page.tsx`): read-only `DataTable`,
  no create button (per `EmptyState` copy explaining impairments
  originate from an asset's "Recognize impairment"/"Reverse impairment"
  actions) — same posture as `disposals/page.tsx`.
- **Reopen dialog**: a single confirmation (`useConfirmDialog()`) naming
  the asset and warning that this reverses its capitalization entry —
  hidden when any schedule entry has accrued or any impairment history
  exists. A stale view can still receive the distinct history 409; display
  the localized reason and refresh the asset and history.
- **Revise depreciation dialog**: collects `remainingUsefulLifeMonths`, an
  optional revised salvage value in the asset transaction currency, and a
  required `reason`; shows the converted base estimate at the stored rate and a
  read-only preview of the new remaining schedule (period count and
  amount per period) before submit, and an inline note that already
  -accrued periods are unaffected. When the previewed periodic amount
  jumps sharply versus the current one, shows
  `fixed_assets.revise.consider_impairment_hint` suggesting "Recognize
  impairment" may be the better-fitting action (see Risk Register,
  "Useful-life revision masking an unrecognized impairment") — advisory
  only, never blocking. Visible only on `ACTIVE`, non-`ONE_TIME`
  assets with at least one unaccrued period. On success, replaces the
  depreciation schedule view's unaccrued rows in place.
- **Disposals list** (`disposals/page.tsx`): read-only `DataTable`, no
  create button (per `EmptyState` copy explaining disposals originate
  from an asset's "Dispose" action).
- **Settings page**: a small `<FormField label error>`-wrapped form for
  the threshold amount/currency and the three account pickers
  (`otherOperatingExpenseAccountId`, `otherOperatingIncomeAccountId`,
  `saleProceedsAccountId`), gated behind
  `fixed_assets.settings.manage`. Unset accounts are shown with an
  inline "not configured" state, since each is a blocker for the
  corresponding command (see Configuration).
- All icons from `lucide-react` at the `size-{4}` scale; all status
  coloring via semantic tokens (`text-status-*`, never `text-red-500`-style
  literals) per `.ai/ds-rules.md`.

## Configuration

- `FixedAssetSettings.lowValueThresholdAmount` /
  `.lowValueThresholdCurrencyId` — per-organization, editable via the
  settings page/API; seeded to 10 000 in the organization's base currency
  by `seedDefaults` (see Module Setup). No environment variables or
  global config — this is tenant/org data, not deployment config, per the
  same reasoning `ledger.LedgerAccountGroup` already established for
  jurisdiction-specific values.
- `FixedAssetSettings.otherOperatingExpenseAccountId` /
  `.otherOperatingIncomeAccountId` / `.saleProceedsAccountId` —
  per-organization, editable via the same settings page/API; **not
  seeded with a default** (unlike the low-value threshold, there is no
  tax-law-derived starting figure — all three depend entirely on the
  organization's own chart of accounts), so all three are `null` until
  an admin configures them. `disposeAsset`, `recognizeImpairment`, and
  `reverseImpairment` all reject with a named error if the relevant one
  is unset at the time they run (see Risk Register).

## Migration & Compatibility

- Entirely new module (`fixed_assets`); no existing table is modified.
  All new tables ship empty — no backfill.
- Hard dependencies: `ledger` (`postJournalEntry`, `LedgerAccount`,
  `FiscalPeriod`) and `currencies` (`Currency`, `ExchangeRate`) — both
  required at install time, declared in `module.json`'s `requires`.
  `accounts_payable` is a soft, optional reference: `sourceReferenceId`
  is a plain FK-id with no `requires` entry, since an organization can
  use `fixed_assets` with manual/opening-balance entry only, never
  installing `accounts_payable` at all — the `AP_LINKED` entry source and
  its picker UI degrade gracefully (hidden) when `accounts_payable` isn't
  installed, per `packages/core/AGENTS.md` → cross-module touchpoints.
  `acceptFixedAsset`'s capitalization posting resolves the linked
  `VendorInvoiceLine.accountId` through a `try/catch container.resolve`
  soft lookup (the sanctioned pattern for optional-peer service use per
  the checklist) — an `AP_LINKED` asset cannot exist without
  `accounts_payable` having been installed at creation time in the first
  place, so this lookup is expected to always succeed for that source in
  practice, but the code path never assumes the module is present.
- No breaking API changes (new module, new routes only).
- Bulk migration of a large existing fixed-asset register (e.g. from a
  legacy system) is out of scope for Phase 1 — `entrySource:
  'OPENING_BALANCE'` supports one-by-one manual entry only; a bulk-import
  tool is a natural Phase 2 addition once real migration volume is
  observed (see Out of Scope).

## Implementation Plan

### Phase 1: Register, depreciation, disposal

1. Add `AssetClass`, `FixedAssetSettings`, `FixedAsset`,
   `DepreciationScheduleEntry`, `AssetDisposal`, `AssetImpairment`,
   `DepreciationRevision`
   entities (with `updated_at` on the four user-editable ones) and their
   migration, including the `asset_disposal_sequence` counter table and
   the indexes named in Migration. Add `encryption.ts` declaring
   `defaultEncryptionMaps` for `AssetDisposal.notes`, `AssetImpairment.
   reason`, and `DepreciationRevision.reason` (all potentially
   PII-bearing free text — see Data Models, Final Compliance Report) in
   the same step, since the columns and their encryption declaration ship
   together, matching `ledger`'s own precedent for
   `JournalEntryLine.contractorSnapshot`.
2. Add `acl.ts` (eight features) and `setup.ts` (`defaultRoleFeatures`
   for `admin`/`employee`, `seedDefaults` for `FixedAssetSettings`); run
   `yarn mercato auth sync-role-acls`.
3. Implement `createAssetClass`/`updateAssetClass`,
   `updateFixedAssetSettings` (including the two new operating-account
   fields, both left unset by `seedDefaults` — see Configuration).
4. Implement `createFixedAsset`, `updateFixedAsset` (with the
   post-`DRAFT` immutability guard on the financial fields).
5. Implement `acceptFixedAsset`: the low-value threshold check
   (including currency conversion via `exchangeRate`) and
   `lowValueThresholdSnapshot`, the capitalization posting for every
   `entrySource` (resolving the AP-linked credit account via a soft
   `container.resolve` into `accounts_payable`), straight-line schedule
   generation over `baseAcquisitionValue - baseSalvageValue` (with the
   rounding-remainder rule on the final row), and the second, separate
   one-time-write-off posting (ignoring `salvageValue`) plus immediate
   one-row accrual for `ONE_TIME` assets. Persist `baseAcquisitionValue`/
   `baseSalvageValue` before generating the schedule (see Design
   Decisions, "Currency of the ledger lines").
6. Implement `reopenFixedAsset`: the zero-accrued-entries and no-impairment-history guards, the
   `ledger.reverseJournalEntry` call, and the unaccrued-schedule-row
   cleanup.
7. Implement `reviseDepreciationParameters`: the `ACTIVE`/non-`ONE_TIME`/
   has-unaccrued-period guard, the negative-remaining-base rejection, the
   unaccrued-schedule-row delete-and-regenerate over
   `remainingUsefulLifeMonths` after applying the shared pending-period
   guard, and the `FixedAsset.usefulLifeMonths`/
   `salvageValue` and `baseSalvageValue` update and both-currency revision audit — posts no journal entry (see Design Decisions).
8. Implement `accrueDepreciation`: the due/unposted schedule-entry scan
   in pages of 500, the per-entry transaction boundary, the per-entry
   `FiscalPeriod.isLocked` pre-check, the positive and zero completion paths,
   the five result buckets, the locked reconciliation of unresolved commits,
   and the `FULLY_DEPRECIATED` transition when the last pending row completes.
9. Implement `recognizeImpairment`/`reverseImpairment`: the locked
   chronology and pending-period checks before any write,
   the `accruedDepreciationTotal`/
   `netImpairmentTotal` aggregation shared with `disposeAsset` (implement this helper once, reuse it in both), the
   `ACTIVE`/`FULLY_DEPRECIATED` status guard on recognition and the
   not-`DISPOSED` guard on reversal, the operating-account-unset
   rejection, the non-positive-loss and below-salvage-value rejections on
   recognition, the remaining-reversible-amount cap on reversal, posting
   to `FixedAsset.ledgerAccumulatedImpairmentAccountId` — not
   `ledgerAccumulatedDepreciationAccountId` — on both commands (see Design
   Decisions), and the unaccrued-schedule-row delete-and-regenerate on
   both (count-preserved, from `recoverableAmount - baseSalvageValue` or the
   recomputed post-reversal carrying value — reuse the same
   delete-and-regenerate helper step 7 introduces for
   `reviseDepreciationParameters`, generalized to take an explicit period
   count instead of always reading `remainingUsefulLifeMonths` from the
   request).
10. Implement `disposeAsset`: the pre-disposal catch-up accrual step, the
    net-book-value calculation from actual accrued depreciation **and**
    net impairment (post-catch-up), the `AssetDisposal` insert with
    atomic `documentNumber` allocation, and the gain/loss posting. Include
    the `SALE` proceeds and separate derecognition debits for accumulated
    depreciation and impairment as applicable. Omit all zero-valued lines.
    Stop before final disposal when catch-up
    fails or remains unresolved. Report committed catch-up results with
    the appropriate error code and preserve the `DISPOSED` transition for
    the successful final post.
11. Implement `api/asset-classes/route.ts`, `api/settings/route.ts`,
    `api/assets/route.ts` + `[id]/accept/route.ts` +
    `[id]/reopen/route.ts` + `[id]/revise-depreciation/route.ts` +
    `[id]/impairments/route.ts` +
    `[id]/impairments/[impairmentId]/reverse/route.ts` +
    `[id]/dispose/route.ts`, `api/depreciation-schedule/route.ts`,
    `api/depreciation/accrue/route.ts`, `api/disposals/route.ts`,
    `api/impairments/route.ts`, and `api/openapi.ts` exporting `openApi`
    for every route above.
12. Build the backend pages: `assets/` (`CrudForm`/`DataTable` + Accept/
    Reopen/Revise/Recognize impairment/Reverse impairment/Dispose row
    actions), `asset-classes/` (`CrudForm`/`DataTable`),
    `depreciation-schedule/` (read-only `DataTable` + Accrue toolbar
    action), `disposals/` (read-only `DataTable`), `impairments/`
     (read-only `DataTable`), `settings/` (small form, now including all
     three account pickers — both operating accounts and
     `saleProceedsAccountId`).
13. Add regression coverage per Testing Strategy.
14. Add integration test coverage for every custom write route (accept,
    reopen, revise, recognize impairment, reverse impairment, accrue,
    dispose) and the three read-only lists, per `AGENTS.md:164` /
    `.ai/qa/AGENTS.md`.
15. Run `yarn generate`, typecheck, focused unit + integration tests, and
    manual QA against a fresh local database (register a manual asset,
    accept it, run accrual across two periods, revise its remaining
    useful life after the first period and confirm only the unaccrued
    tail regenerates, recognize an impairment and confirm the net book
    value reflects it and the write-down lands on the dedicated
    accumulated-impairment account rather than the depreciation one,
    partially reverse it and confirm the reversible-amount cap, lock a period and
    confirm accrual for it is reported as skipped rather than failed,
    dispose the previously-impaired asset and confirm the GL entries and
    net book value correctly net out the impairment history).

### Phase 2: Tax depreciation, revaluation, transfer, automation

1. `revalueAsset`, `transferAsset` (the latter depending on
   `journal_entry_line_dimensions` shipping first).
2. A second, tax-basis depreciation schedule alongside the book schedule
   this spec builds.
3. An automated depreciation-accrual scheduler, replacing the manual
   trigger.
4. A bulk asset-import tool for large legacy-register migrations.
5. A formalized, two-step impairment recoverability test (undiscounted
   cash-flow projection vs. carrying amount, then carrying amount vs.
   fair value) — Phase 1's `recognizeImpairment` takes the accountant's
   own `recoverableAmount` determination directly (see Design Decisions,
   Impairment).

### File Manifest

| File | Action | Purpose |
|------|--------|---------|
| `packages/core/src/modules/fixed_assets/data/entities.ts` | Create | `AssetClass`, `FixedAssetSettings`, `FixedAsset`, `DepreciationScheduleEntry`, `AssetDisposal`, `AssetImpairment`, `DepreciationRevision` |
| `packages/core/src/modules/fixed_assets/migrations/*.ts` | Create | Tables + indexes + `asset_disposal_sequence` counter |
| `packages/core/src/modules/fixed_assets/acl.ts` | Create | Eight ACL features |
| `packages/core/src/modules/fixed_assets/setup.ts` | Create | `defaultRoleFeatures`, `seedDefaults` |
| `packages/core/src/modules/fixed_assets/encryption.ts` | Create | `defaultEncryptionMaps` for `AssetDisposal.notes`, `AssetImpairment.reason`, `DepreciationRevision.reason` |
| `packages/core/src/modules/fixed_assets/commands/*.ts` | Create | All commands listed in Architecture → Commands (including `reopenFixedAsset`, `reviseDepreciationParameters`, `recognizeImpairment`, `reverseImpairment`) |
| `packages/core/src/modules/fixed_assets/api/asset-classes/route.ts` | Create | `makeCrudRoute` CRUD |
| `packages/core/src/modules/fixed_assets/api/settings/route.ts` | Create | Singleton get/update |
| `packages/core/src/modules/fixed_assets/api/assets/route.ts` | Create | `makeCrudRoute` list/create/update |
| `packages/core/src/modules/fixed_assets/api/assets/[id]/accept/route.ts` | Create | `acceptFixedAsset` write route |
| `packages/core/src/modules/fixed_assets/api/assets/[id]/reopen/route.ts` | Create | `reopenFixedAsset` write route |
| `packages/core/src/modules/fixed_assets/api/assets/[id]/revise-depreciation/route.ts` | Create | `reviseDepreciationParameters` write route |
| `packages/core/src/modules/fixed_assets/api/assets/[id]/impairments/route.ts` | Create | `recognizeImpairment` write route |
| `packages/core/src/modules/fixed_assets/api/assets/[id]/impairments/[impairmentId]/reverse/route.ts` | Create | `reverseImpairment` write route |
| `packages/core/src/modules/fixed_assets/api/assets/[id]/dispose/route.ts` | Create | `disposeAsset` write route |
| `packages/core/src/modules/fixed_assets/api/depreciation-schedule/route.ts` | Create | Read-only list |
| `packages/core/src/modules/fixed_assets/api/depreciation/accrue/route.ts` | Create | `accrueDepreciation` write route |
| `packages/core/src/modules/fixed_assets/api/disposals/route.ts` | Create | Read-only list |
| `packages/core/src/modules/fixed_assets/api/impairments/route.ts` | Create | Read-only list |
| `packages/core/src/modules/fixed_assets/api/openapi.ts` | Create | `openApi` exports for every route |
| `packages/core/src/modules/fixed_assets/backend/fixed_assets/**/*.tsx` | Create | Backend pages listed in Architecture → Backend Pages |

### Testing Strategy

- Unit: straight-line schedule generation math (even and remainder-row
  cases, and with a non-zero `salvageValue` reducing the depreciable
  base), **plus a full foreign-currency lifecycle at a non-unit rate**:
  EUR 10,000 at 4.5 with EUR 1,000 salvage must persist
  `baseAcquisitionValue` 45,000 / `baseSalvageValue` 4,500, generate a
  schedule summing to 40,500, produce a disposal crediting 45,000 and
  reporting the correct gain/loss, and reject an acceptance with no
  stored `exchangeRate` — the regression test for the base-currency
  basis (see Design Decisions, "Currency of the ledger lines");
  rejection of `salvageValue >= acquisitionValue`, a `ONE_TIME`
  asset's write-off ignoring `salvageValue`, low-value threshold boundary
  (`acquisitionValue` exactly at,
  one below, one above the threshold) including cross-currency comparison
  via `exchangeRate` and rejection when no rate is resolvable,
  `lowValueThresholdSnapshot` isolation from a later `FixedAssetSettings`
  change, post-`DRAFT` immutability rejection on `updateFixedAsset`,
  `reopenFixedAsset` accepted only with zero accrued schedule entries and
  rejected with one (a `ONE_TIME` asset is always in the rejected case,
  by construction — see Design Decisions, `reopenFixedAsset`),
  `AP_LINKED` capitalization crediting the linked
  `VendorInvoiceLine.accountId` (with a soft-resolve failure when
  `accounts_payable` isn't installed handled gracefully), `ONE_TIME`
  posting a second, distinct journal entry from the capitalization entry
  (not conflated into one), `disposeAsset`'s pre-disposal catch-up
  accrual actually running before the net-book-value calculation,
  disposal net-book-value calculation from partial (post-catch-up)
  accrual, `disposeAsset` rejecting a `DRAFT` asset with
  `cannot_dispose_inactive_asset` (the regression case for the
  status-guard correction), and rejecting a `SALE` with an unset
  `saleProceedsAccountId` (or any disposal with an unset operating
  account) **before** the catch-up step has committed anything,
  `accrueDepreciation` idempotency under a simulated retry (no
  double-post) and its per-entry transaction isolation (one entry's
  failure doesn't roll back others in the same run), locked-period skip
  (not error) on `acceptFixedAsset`, `accrueDepreciation`, and
  `disposeAsset`'s catch-up step, atomic `AssetDisposal.documentNumber`
  allocation under concurrency (mirroring `ledger.JournalEntry.
  sequenceNumber`'s own concurrency test), `reviseDepreciationParameters`
  rejected on `DRAFT`/`DISPOSED`/`FULLY_DEPRECIATED`/`ONE_TIME` assets and
  on a resulting negative remaining base, accepted-and-regenerating the
  unaccrued tail correctly (already-accrued rows untouched, new rows sum
  exactly to the revised remaining base, final-row rounding remainder),
  and posting no journal entry; `recognizeImpairment` rejected on
  `DRAFT`/`DISPOSED` assets and accepted on `ACTIVE`/`FULLY_DEPRECIATED`
  ones, rejecting a `recoverableAmount` at or above the computed carrying
  value, rejecting a `recoverableAmount` below `baseSalvageValue` for a
  non-`FULLY_DEPRECIATED` asset while accepting a below-`baseSalvageValue`
  write-down on a `FULLY_DEPRECIATED` asset with no schedule change,
  rejecting
  when either operating account is unset, correctly computing
  `carryingAmountBefore` on a second impairment of an already-impaired
  asset (starts from the net-of-prior-impairment value, not
  `acquisitionValue`), and — the regression test for the schedule-regeneration
  fix described in Changelog — regenerating the unaccrued tail so its
  rows sum exactly to `recoverableAmount - baseSalvageValue` (not the original,
  pre-impairment depreciable base), with the same period count as before
  and the final-row rounding remainder, while leaving a `FULLY_DEPRECIATED`
  asset's (nonexistent) tail untouched; `reverseImpairment` rejected on a
  `DISPOSED` asset, rejecting a `reversalAmount`
  exceeding the remaining reversible amount, accepting a partial reversal
  and correctly computing the remaining reversible amount for a
  subsequent one, and crediting `ledgerAccumulatedImpairmentAccountId` (not
  `ledgerAccumulatedDepreciationAccountId`) on both recognition and
  reversal — a regression test guarding the account-separation fix
  described in Changelog; and regenerating the unaccrued tail upward to
  sum exactly to the post-reversal carrying value net of `salvageValue`
  (a regression test guarding the missing-`salvageValue`-term fix
  described in Changelog); `disposeAsset`'s
  `netBookValueAtDisposal` and its two separate debit lines
  (`ledgerAccumulatedDepreciationAccountId` for `accruedDepreciationTotal`,
  `ledgerAccumulatedImpairmentAccountId` for `netImpairmentTotal`, the
  latter omitted entirely when it is `0`) both correctly including
  `netImpairmentTotal` for a previously-impaired asset (two regression
  tests guarding two separate fixes described in Changelog: the original
  gap where this figure silently excluded impairment altogether, and the
  later correction that split it onto its own account instead of
  combining it with `accruedDepreciationTotal` on one line).
- Integration: every custom write route's 200/403/409/404 cases; the
  three read-only lists' filter and pagination behavior; cross-tenant
  isolation (an asset/schedule/disposal/impairment from tenant A never
  appears in tenant B's queries, including via `sourceReferenceId` joins).
- Integration: synchronize competing requests at the financial decision
  point using separate database connections. Two accruals of one due entry
  produce one journal entry and one schedule reference; two reversals whose
  combined amount exceeds the remaining loss allow at most the valid amount.
  Race regeneration against accrual in both orders: a posted row is retained
  and included in totals, and a deleted stale candidate never posts. Race
  disposal catch-up against revision and impairment to prove no writer
  interleaves between its transactions and disposal posting.
- Integration: accept an asset with a committed February 1 capitalization
  operation date and no depreciation or impairment history, then request
  January 31 disposal with valid accounts, unlocked periods and a current
  optimistic header. Require 409 `disposal_precedes_existing_posting`, empty
  catch-up buckets, no new journal entries or disposal, no number allocation,
  and unchanged asset, schedule and ledger records. February 1 and later
  dates pass this floor only, retaining all other guards. Reopen an eligible
  asset, reverse its old capitalization, and reaccept it with a later committed
  capitalization date; a disposal between the old and new acceptance dates
  must still be refused. Assert the current ledger `operationDate`, rather
  than the reversed original, `postedAt`, `acquisitionDate` or `otDate`, decides
  this floor. Another tenant/org/asset's capitalization does not affect it.
- Integration: accept a `ONE_TIME` asset whose capitalization and separate
  schedule-linked depreciation posting have different `operationDate` values,
  with both periods open and the same reference tuple allowed on both entries.
  Resolve exactly the capitalization id after excluding the accrued schedule's
  linked journal id; retain that second id in the depreciation history checks.
  A date before capitalization fails its floor, and a date between the earlier
  capitalization and later depreciation fails the depreciation-date guard.
  A date equal to or after both passes only those guards. Repeat with the
  dates in the opposite order: a date after depreciation but before the later
  capitalization must fail the capitalization floor. Both roles are checked
  independently, without choosing the first row or an earliest/latest date. Reversed old
  acceptances remain excluded after eligible reopen/reaccept. With valid
  accounts and periods, separately arrange zero and two capitalization
  candidates after exclusions: require 409 `capitalization_history_inconsistent`,
  empty catch-up arrays and zero writes or history changes. Another
  tenant/org/asset's schedule links and capitalization cannot affect either
  the candidate exclusions or cardinality. These are future implementation
  acceptance cases, not executed runtime evidence.
- Integration: with valid accounts, unlocked periods and a current optimistic
  header, reject a January disposal after a committed February depreciation
  posting with 409 `disposal_precedes_existing_posting`. Repeat separately
  with a later original impairment and a later impairment reversal, including
  a fully reversed loss whose net impairment is zero. Read the actual linked
  ledger `operationDate` values; vary `postedAt`/`accruedAt` to prove
  recording timestamps do not decide the guard. Assert zero new catch-up or
  disposal journal entries, no new `AssetDisposal`, no disposal-number
  allocation or asset/schedule/history mutations, and unchanged existing
  ledger entries and amounts. A disposal date equal to the latest posting
  date, and one after it, proceeds under all existing rules; retain the
  locked-period/account failure cases. Prove another tenant/org/asset's later
  posting does not affect this asset's scoped guard.
- Integration: start disposal from a stale candidate scan, then let a
  competing depreciation, impairment or reversal commit a later-dated posting
  before disposal acquires the asset lock; its post-lock re-read must reject
  with the named 409 and zero new writes. Reverse the lock order and prove
  the competing writer cannot interleave between disposal's posting-date
  preflight, catch-up transactions and final disposal transaction; after
  disposal releases the lock, the writer re-reads and follows the existing
  disposed-status rules. These are implementation acceptance cases, not
  runtime evidence for this documentation change.
- Integration: revise base-currency and foreign-currency salvage values,
  checking both audit pairs and the regenerated sum. For EUR 10,000 at 4.5,
  revise EUR 1,000 salvage to EUR 2,000 and assert base salvage 9,000;
  2,000 base against the original 4,500 base floor must be rejected even
  though it exceeds EUR 1,000. Follow valid revisions with impairment and
  disposal, checking the schedule, carrying amount and ledger amounts.
- Integration: accept, impair before any accrual, then attempt reopen and
  reaccept: reopen returns the named 409, leaves capitalization and
  impairment postings and schedule intact, and reaccept cannot proceed.
  Repeat after full impairment reversal; the history guard still applies.
  Inject a later catch-up failure after one committed entry and separately a
  final disposal-post failure: assert error body, committed references,
  absence of disposal and safe retry. Exercise the partial-failure UI.
- Integration and UI: impair an `ACTIVE` straight-line asset to its
  base salvage floor. The existing loss entry posts in full and the
  remaining schedule rows have zero planned amounts. Accrue on their due
  dates. In open periods, assert `completedWithoutPosting`, non-null
  `accruedAt`, a null journal reference and no ledger entry or ledger
  event. A locked due row stays pending and keeps the asset `ACTIVE`
  even when a later row completes. Unlock and complete the last pending
  row, assert `FULLY_DEPRECIATED`, then retry and assert no further writes.
  The UI shows the completed rows without journal links.
- Integration: create a January pending row in a locked period and let
  a due February zero row complete, with March still pending. On separate
  otherwise eligible fixtures, request estimate revision, impairment
  recognition and reversal. Assert 409 `schedule_regeneration_pending_gap`
  and zero changes to the asset, schedule IDs, dates and amounts,
  revision audit, impairment history and ledger. Verify that the UI
  explains the gap and links to the schedule. Unlock January,
  then prove that the same January row can complete through accrual
  and that a fresh request passes the gap guard when otherwise eligible.
  Include a fixture with a positive January amount to prove it remains
  due for posting, and verify that an unlocked but still-pending January
  row continues to trigger the guard.
- Integration: revise an unimpaired `ACTIVE` asset to exactly zero
  remaining depreciable basis. Complete one due zero row while another
  is pending, assert reopen refuses with `cannot_reopen_after_accrual`,
  and verify a further revision preserves the completed row and
  regenerates only the pending tail. Completing the rest (including
  through disposal catch-up when due) never journals the zero amounts.
- Integration: dispose a capitalized straight-line asset in an open
  period before its first accrual is due. For a liquidation with
  acquisition basis 1,000 and no impairment or prior depreciation, assert
  a 1,000 asset credit and a 1,000 loss debit, with neither accumulated
  balance line. For a sale with proceeds equal to net book value, assert
  the proceeds debit and absence of a gain/loss line. Verify no journal
  line has both sides zero and all remaining lines balance.
- Integration and UI: with both periods open, a January reversal of a
  February loss returns `reversal_precedes_original_impairment`. After
  February depreciation, a January impairment or reversal (whose loss
  was already booked in January) returns
  `impairment_precedes_existing_posting`. Also exercise a reversal dated
  before an existing partial reversal of that loss. Each refusal leaves
  journal, impairment history, asset and schedule unchanged. Inject
  misleading recording timestamps and cross-scope history to prove only
  linked, scoped operation dates decide the guard. Confirm a date equal
  to the applicable floor passes the chronology check with valid
  remaining inputs and no earlier pending periods. Race a later accrual
  that commits first against the earlier impairment and assert the
  locked re-read refuses the impairment.
- Integration and UI: acknowledge one catch-up commit, then drop the
  next commit acknowledgement. Assert the unresolved 409, confirmed
  journal reference for the first row, only the second row's schedule
  ID in `unresolved`, and no LT counter allocation, disposal row,
  disposal journal or `DISPOSED` transition. No later catch-up row is
  attempted. Run both actual database outcomes. On a fresh scoped,
  locked read, a committed row is skipped on retry and a confirmed
  pending row with no journal can be attempted once. When the primary
  read fails or the linkage is inconsistent, assert another submission
  (including a different disposal date) cannot create a disposal.
  Repeat with a zero completion and verify reconciliation needs no
  journal for that row. Verify the same unresolved/confirmed reporting
  in standalone accrual. In the dialog, show the known journal link
  and the unresolved row without a link. Assert no automatic retry,
  require refresh and explicit reconfirmation, and verify that the
  server reconciles before further writes. Separately drop the final
  disposal response after commit and verify the UI states disposal itself
  may have committed,
  reconciles to the existing disposal, and never creates a second LT.
- Manual QA: the full lifecycle end-to-end (register → accept → accrue
  across a locked and unlocked period → dispose), once for a
  `STRAIGHT_LINE` asset and once for a `ONE_TIME` low-value asset, and
  once for an `AP_LINKED` asset confirming the capitalization entry
  correctly credits the originating `VendorInvoiceLine.accountId`. **A
  required, explicit verification step (not assumed passing — see
  Architecture → Events):** with `posting_rules` installed, confirm its
  subscriber actually reclassifies this module's depreciation-expense
  postings from zespół 4 to zespół 5; if it does not fire, file that as a
  `posting_rules` scope gap rather than a `fixed_assets` defect, and
  confirm depreciation still posts correctly to `ledger` regardless.

## Risks & Impact Review

### Data Integrity Failures

Covered by the Risk Register below (`accrueDepreciation` idempotency,
disposal-before-schedule-completion, threshold-change reclassification).
Each posting and its local writes share one transaction under the asset
lock. Disposal catch-up transactions commit separately, so a later failure
can leave real accruals without a disposal; the response and retry rules
above make that partial completion visible.

### Cascading Failures & Side Effects

`fixed_assets` has no subscribers of its own (see Architecture → Events)
and depends on `ledger`/`currencies` only through direct downward
commands — if `ledger.postJournalEntry` rejects (locked period, or an
unexpected validation failure), the calling `fixed_assets` command
returns that rejection to the caller synchronously; each posting and its
local writes roll back together, although earlier disposal catch-up
transactions can already have committed. Posting Rules Engine reacting to
this module's depreciation postings is a one-way, best-effort
consequence — its own reconciliation sweeper (`ReconcileCostRingCommand`,
`2026-09-06-posting-rules-engine.md`) covers a missed reclassification,
not something `fixed_assets` needs to compensate for.

### Tenant & Data Isolation Risks

Every entity is tenant/org scoped; every query filters by
`organization_id`. `sourceReferenceId` is a plain FK-id, never joined
across tenants (the picker UI only ever queries
`accounts_payable.VendorInvoiceLine` within the caller's own
organization).

### Migration & Deployment Risks

New module, all-new tables, no backfill — see Migration & Compatibility.

### Operational Risks

The manual accrual trigger means a forgotten period-end accrual run is
silent unless someone checks the schedule view — mitigated by the
accrual toolbar surfacing a running "N assets not yet accrued for
&lt;period&gt;" count is a natural Phase 2 dashboard addition, not built
in Phase 1 (see Out of Scope); Phase 1 relies on the accountant's own
month-end checklist, the same operational posture #5663 already accepts
for its own manual `CLOSING`/`OPENING` entries.

### Risk Register

#### Double-posted depreciation accrual on retry
- **Scenario**: `accrueDepreciation` is called twice for the same period
  (e.g. a client retry after a timeout whose server-side call actually
  succeeded), risking two journal entries for the same schedule entry.
- **Severity**: High
- **Affected area**: `fixed_assets.accrueDepreciation`, `ledger` trial
  balance accuracy.
- **Mitigation**: The common asset lock serializes competing writers. Each
  candidate is re-read under the lock, and its ledger post and
  `accruedAt`/`journalEntryReferenceId` update commit together. Sequential
  retries and racing calls find an already-posted row ineligible.
- **Residual risk**: An unknown commit outcome requires reconciliation before
  retry; the lock itself does not make a lost response definitive.

#### Locked fiscal period silently blocking accrual
- **Scenario**: A period is locked after some, but not all, of that
  period's assets have accrued; the remaining assets' depreciation is
  never posted and nobody notices.
- **Severity**: Medium
- **Affected area**: `fixed_assets.accrueDepreciation`, period-end
  close accuracy.
- **Mitigation**: Skipped entries are returned explicitly in the
  response (`skippedLockedPeriod`), surfaced as a named `warning` toast
  in the UI (not silently swallowed) — resolves the prior open Design
  Decision.
- **Residual risk**: Whether to re-run the skipped entries after
  unlocking is still a manual accountant decision, not automated — an
  automated "catch-up" run is a natural Phase 2 addition alongside the
  scheduler (see Out of Scope).

#### Disposal net book value computed from the wrong basis
- **Scenario**: A naive implementation computes net book value from the
  *planned* schedule total-to-date instead of *actually accrued* entries
  — or from whatever happened to be accrued before disposal, without
  first catching up any due-but-unposted periods — overstating
  accumulated depreciation for an asset disposed with unposted (locked-
  period-skipped, or simply not-yet-run) schedule rows. A second, later
  version of this same mistake: computing net book value from
  `DepreciationScheduleEntry` rows alone once impairment exists, silently
  dropping any `AssetImpairment` history — the asset's real accumulated
  balance (what the ledger account actually holds) is depreciation plus
  net impairment, not depreciation alone, and understating it here would
  both misstate the disposal gain/loss and leave a residual, un-derecognized
  balance in `ledgerAccumulatedDepreciationAccountId`/
  `ledgerAccumulatedImpairmentAccountId` after the asset account itself is
  credited to zero.
- **Severity**: High
- **Affected area**: `fixed_assets.disposeAsset`, disposal gain/loss
  accuracy, balance sheet.
- **Mitigation**: `disposeAsset` first runs its own catch-up accrual for
  this asset up to `disposalDate`, then sums `DepreciationScheduleEntry`
  journal-linked rows (`accruedDepreciationTotal`) **and**
  the asset's full `AssetImpairment` history (`netImpairmentTotal` —
  original losses minus reversals) for the net-book-value calculation,
  debiting `ledgerAccumulatedDepreciationAccountId` for
  `accruedDepreciationTotal` and, as a separate line,
  `ledgerAccumulatedImpairmentAccountId` for `netImpairmentTotal` — two
  accounts, not one, since Design Decisions ("Revised 2026-09-09 (cont.)")
  corrected the original design of reusing the depreciation account for
  impairment too — so each is fully derecognized alongside the asset
  account (see Architecture → Commands, Data Models, Design Decisions).
- **Residual risk**: A period the catch-up step itself finds locked is
  still reported in `catchUpAccrual.skippedLockedPeriod` rather than
  silently fixed — disposing through a locked period still requires
  unlocking it first, the same posture #5663 takes everywhere else. A
  Phase 2 second (tax) schedule would need its own, separate NBV
  calculation, out of scope here.

#### Low-value threshold compared across mismatched currencies
- **Scenario**: `FixedAsset.currencyId` (e.g. EUR) differs from
  `FixedAssetSettings.lowValueThresholdCurrencyId` (e.g. PLN); comparing
  `acquisitionValue` to `lowValueThresholdAmount` without conversion
  silently misclassifies the asset's depreciation method in either
  direction.
- **Severity**: Medium
- **Affected area**: `fixed_assets.acceptFixedAsset`, low-value
  classification correctness.
- **Mitigation**: `acceptFixedAsset` converts `acquisitionValue` to the
  threshold's currency via `FixedAsset.exchangeRate` before comparing,
  and rejects rather than silently skipping the comparison when no rate
  is resolvable (see Design Decisions).
- **Residual risk**: None identified — an organization whose base
  currency never changes and whose `currencies.ExchangeRate` data is kept
  current (the same assumption `ledger`'s own multi-currency posting
  already depends on) always has a resolvable rate.

#### Unbounded accrual scan at scale
- **Scenario**: An organization with a very large asset register (tens
  of thousands of `ACTIVE` assets) runs `accrueDepreciation` for a period
  where most are due, producing a single API call that scans and posts
  far more rows than a synchronous request should reasonably hold open.
- **Severity**: Medium
- **Affected area**: `fixed_assets.accrueDepreciation`, request latency
  and timeout risk.
- **Mitigation**: The due-entry scan pages in batches of 500 rather than
  loading the full due set at once, and each entry's post is its own
  transaction (see Architecture → Commands) — a request timeout mid-run
  leaves already-processed entries correctly accrued, not rolled back,
  so a re-run naturally continues where it left off (the same idempotency
  the double-post mitigation above already relies on).
- **Residual risk**: Phase 1 still runs the whole scan synchronously
  within the request/command; a background-worker migration for
  organizations that exceed a practical row-count threshold in one call
  is a natural Phase 2 addition once real volume is observed (see Out of
  Scope) — the per-entry transaction and paged-scan design already make
  that migration mechanical rather than a rewrite.

#### Mis-accepted asset with no correction path short of a real disposal
- **Scenario**: An accountant accepts an asset (OT) with a wrong
  `usefulLifeMonths` or the wrong ledger account; without a correction
  path, fixing it would mean either living with wrong data forever or
  recording a fictitious disposal just to reopen the register — falsely
  implying the asset was actually sold or scrapped.
- **Severity**: Medium
- **Affected area**: `fixed_assets.FixedAsset` data quality, `ledger`
  audit trail (a fictitious `AssetDisposal`/reversal pair would otherwise
  be the only workaround).
- **Mitigation**: `reopenFixedAsset` (see Design Decisions, Commands)
  gives a real, GL-correct path back to `DRAFT` — but only before any
  schedule entry has accrued, so it can never be used to quietly erase
  real posted depreciation history.
- **Residual risk**: A mis-acceptance discovered only after the first
  accrual has already posted has no equivalent shortcut — the accountant
  must dispose the asset (an honest record of "this registration was
  wrong," even if awkward) and re-register it correctly. Accepted: once
  real depreciation history exists, this spec's "reversal, not undo"
  posture applies, matching `ledger.JournalEntry`'s own stance. For a
  `ONE_TIME` low-value asset this limitation applies from the moment of
  acceptance, not only after the first manual accrual: `acceptFixedAsset`
  inserts its single schedule row already accrued, so `reopenFixedAsset`
  is unavailable immediately and disposal-and-re-register is the only
  correction path from day one.

#### Low-value threshold changed after related assets were already classified
- **Scenario**: An organization lowers `FixedAssetSettings.
  lowValueThresholdAmount` after several assets were already accepted
  under the higher, prior threshold as `ONE_TIME`; a naive
  implementation re-evaluates the threshold on every read and
  incorrectly reclassifies historical assets.
- **Severity**: Medium
- **Affected area**: `fixed_assets.acceptFixedAsset`, audit consistency
  of already-posted depreciation.
- **Mitigation**: `lowValueThresholdSnapshot` is written once at
  acceptance and never re-evaluated; `depreciationMethod` is immutable
  post-`DRAFT` (see Data Models).
- **Residual risk**: None — the snapshot makes this a closed question by
  construction, the same reasoning `contractorSnapshot` already
  established in `ledger`.

#### Orphaned `sourceReferenceId` after the linked AP invoice line is voided
- **Scenario**: An `accounts_payable` invoice line linked to a
  `FixedAsset` is voided or corrected after the link was made;
  `sourceReferenceId` now points at a record whose own posting may have
  been reversed, while the `FixedAsset` itself is unaffected.
- **Severity**: Low
- **Affected area**: `fixed_assets.FixedAsset.sourceReferenceId`
  traceability.
- **Mitigation**: `sourceReferenceId` is a plain FK-id with no
  cross-module ORM relation and no cascading behavior — voiding the AP
  line cannot delete or corrupt the `FixedAsset` row. The UI resolves
  and displays the linked line's current state at view time (a live
  lookup, not a cached copy), so a voided line is visible as such rather
  than silently stale.
- **Residual risk**: No automated reconciliation flags this case in
  Phase 1 (e.g. "asset linked to a reversed invoice line"); accepted
  since it's a rare, audit-visible edge case, not a data-corruption risk.

#### `accounts_payable` uninstalled between linking and acceptance
- **Scenario**: A `FixedAsset` is created with `entrySource: 'AP_LINKED'`
  while `accounts_payable` is installed, but the module is uninstalled
  before `acceptFixedAsset` runs — the soft `container.resolve` lookup
  for the linked `VendorInvoiceLine.accountId` then fails.
- **Severity**: Low
- **Affected area**: `fixed_assets.acceptFixedAsset` for `AP_LINKED`
  assets only.
- **Mitigation**: The soft resolve is wrapped in `try/catch`, per the
  sanctioned optional-peer pattern; a failed resolve rejects
  `acceptFixedAsset` with a clear, named error rather than posting an
  incomplete or wrongly-credited capitalization entry.
- **Residual risk**: The asset stays `DRAFT` until either
  `accounts_payable` is reinstalled or the accountant edits the asset to
  a different `entrySource` (permitted while still `DRAFT`) and supplies
  an `offsetAccountId` manually. Accepted as a rare operational edge case
  no worse than the module simply never having been installed.

#### Schedule regeneration applied to already-closed periods
- **Scenario**: An accountant calls `reviseDepreciationParameters`,
  `recognizeImpairment`, or `reverseImpairment` — all three delete and
  regenerate an asset's unaccrued `DepreciationScheduleEntry` tail (see
  Design Decisions and Data Models → `DepreciationScheduleEntry`) —
  intending to affect only future periods, but a race with a concurrent
  `accrueDepreciation` run, or a call submitted just as a period closes,
  could regenerate schedule rows the caller believed were still future
  but that accrue (and post to `ledger`) before the calling command's
  transaction commits — or, conversely, a stale schedule read could cause
  the new remaining-base calculation to double-count an entry that
  accrued moments earlier. For the two impairment commands specifically,
  this would mean computing `remainingPeriodCount` (or the post-reversal
  carrying value) against a schedule state that a concurrent accrual has
  already changed underneath it.
- **Severity**: Medium
- **Affected area**: `fixed_assets.reviseDepreciationParameters`,
  `fixed_assets.recognizeImpairment`, `fixed_assets.reverseImpairment`,
  depreciation-schedule accuracy.
- **Mitigation**: All participating writers hold the same asset lock;
  after acquisition they re-read schedule rows and totals. An earlier
  pending period that precedes a completed one makes regeneration fail
  without writes until accrual closes the gap. Regeneration and its
  financial posting commit together, so an accrual wins before the
  calculation or sees a deleted/ineligible candidate afterward.
- **Residual risk**: Lock acquisition can delay a competing operation; an
  interrupted or unknown commit requires reconciliation before retry.

#### Useful-life revision masking an unrecognized impairment
- **Scenario**: An asset's real economic value has fallen sharply (damage,
  obsolescence), which is properly an impairment question (a write-down
  against current carrying value), but an accountant instead "fixes" the
  symptom by shortening `remainingUsefulLifeMonths` — front-loading the
  remaining book value as ordinary depreciation expense rather than
  recognizing a loss through the mechanism Ustawy o rachunkowości actually
  requires for that scenario.
- **Severity**: Low
- **Affected area**: Financial statement classification (depreciation
  expense vs. pozostałe koszty operacyjne), not a system defect —
  `reviseDepreciationParameters` behaves correctly given its inputs.
- **Mitigation**: The required `reason` field creates an audit trail an
  accountant or auditor can review; UI copy on the Revise dialog should
  note that a sudden, large drop in expected useful life may indicate
  impairment rather than an estimate change, and should point the
  accountant at `recognizeImpairment` instead (see Design Decisions,
  Impairment).
- **Residual risk**: Accepted — this is a professional-judgment boundary
  no input validation can fully enforce, the same class of risk any
  accounting system runs when a preparer miscategorizes an event.

#### Impairment reversal exceeding the original write-down
- **Scenario**: An asset is impaired, partially reversed once, then a
  second reversal attempt (perhaps by a different accountant unaware of
  the first) tries to restore more than what remains of the original
  `lossAmount` — or a reversal is attempted against an asset that was
  never impaired, or against an `impairmentId` that is itself already a
  reversal row.
- **Severity**: Medium
- **Affected area**: `fixed_assets.reverseImpairment`, balance sheet
  accuracy (a carrying value restored above its pre-impairment level
  overstates the asset).
- **Mitigation**: `reverseImpairment` sums every existing reversal row's
  `reversalAmount` against the target `impairmentId`, rejects if the new
  `reversalAmount` would push that sum above the original `lossAmount`,
  and rejects outright if `impairmentId` does not resolve to an original
  row (`reversalOfImpairmentId: null`) on the given asset — see Design
  Decisions, Impairment, API Contracts (400/404 responses).
- **Residual risk**: Concurrent reversals are serialized by the common
  asset lock and recheck the cap after acquisition.

#### Impairment write-down creates an unrecognized book-tax difference
- **Scenario**: An impairment write-down reduces book carrying value
  immediately, but CIT/PIT law does not generally allow deducting an
  unrealized impairment provision — the write-down is typically
  deductible only when the loss is actually realized (e.g. at disposal or
  liquidation). Phase 1 books only the balance-sheet side; nothing here
  tracks the resulting temporary difference for tax purposes.
- **Severity**: Low
- **Affected area**: Tax compliance (CIT/PIT return preparation), not
  `ledger`/`fixed_assets` posting correctness — the book entries
  themselves are correct under UoR regardless.
- **Mitigation**: Consistent with tax depreciation being deferred to
  Phase 2 wholesale (see Design Decisions, "Tax depreciation") — this is
  the same category of gap, not a new one, and is called out explicitly
  here rather than left implicit now that impairment gives it a concrete
  trigger. An organization's tax preparer handles the book-tax
  reconciliation outside this module for Phase 1, the same as they
  already must for regular book-vs-tax depreciation differences.
- **Residual risk**: Accepted for Phase 1, tracked as a Phase 2 tax-module
  concern (see Out of Scope) alongside the existing tax-depreciation gap
  rather than a second, separate mechanism.

## Out of Scope

- **Tax depreciation** (a second, CIT/PIT-basis schedule diverging from
  book depreciation) — Phase 2 (see Design Decisions).
- **`revalueAsset`** (asset appraisal/wycena majątku) — Phase 2.
- **`transferAsset`** (MPK/cost-centre reassignment) — Phase 2, depends
  on `journal_entry_line_dimensions` shipping first.
- **Automated depreciation-accrual scheduler** — Phase 1 is a manual
  trigger only (see Design Decisions).
- **Bulk asset-import tooling** for large legacy-register migrations —
  Phase 1's `OPENING_BALANCE` entry source supports one-by-one manual
  entry only.
- **Generic RMK/scheduled-recognition extraction** shared with a future
  Revenue Recognition module — deliberately deferred architectural debt
  (see Design Decisions).
- **Automated "catch-up" re-run of accrual entries skipped for a locked
  period** — Phase 1 requires the accountant to manually re-trigger
  `accrueDepreciation` after unlocking (see Risk Register).
- **Physical inventory / barcode tracking, insurance, and maintenance
  scheduling** for fixed assets — genuinely separate capabilities with no
  event-storming or SPEC-024 basis for inclusion here.
- **A formalized, two-step impairment recoverability test** (undiscounted
  cash-flow projection vs. carrying amount, then carrying amount vs. fair
  value, the way Kieso's *Intermediate Accounting* describes it for US
  GAAP/MSR 36) — Phase 1's `recognizeImpairment` takes the accountant's
  own `recoverableAmount` determination directly, consistent with Ustawy
  o rachunkowości's own less formalized approach (see Design Decisions,
  Impairment).
- **Tax treatment of an impairment write-down** (the resulting book-tax
  temporary difference) — Phase 1 books only the balance-sheet side; see
  Risk Register, "Impairment write-down creates an unrecognized book-tax
  difference," tracked alongside the existing tax-depreciation gap above.
- **`AssetImpairment` dimension-tagging for reporting** (e.g. filtering
  impairments by MPK/cost-centre) — waits on `journal_entry_line_dimensions`
  the same as `transferAsset` above, not built here.

## Final Compliance Report — 2026-09-09 (rev. 3 — accumulated-impairment account correction)

### AGENTS.md Files Reviewed

- `AGENTS.md` (root)
- `packages/core/AGENTS.md`
- `packages/events/AGENTS.md`
- `packages/cache/AGENTS.md`
- `packages/ui/AGENTS.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | No direct ORM relationships between modules | Compliant | `sourceReferenceId`, the four `ledgerAccountId` fields (including `ledgerAccumulatedImpairmentAccountId`), `currencyId`, and the two `otherOperating*AccountId` settings fields are all plain FK-ids |
| root AGENTS.md | Filter by organization_id | Compliant | Every entity tenant/org scoped, including the two new entities (`AssetImpairment`, `DepreciationRevision`); every query filters accordingly |
| packages/core/AGENTS.md | API routes MUST export openApi | Compliant | Listed per route in Architecture → Queries / API and File Manifest, including the three new routes (`revise-depreciation`, `impairments`, `impairments/:id/reverse`) |
| packages/core/AGENTS.md | metadata export with per-method requireAuth/requireFeatures | Compliant | Every route requires the ACL feature named in Access Control, including the new `fixed_assets.impairment.manage` feature |
| packages/core/AGENTS.md | CRUD via makeCrudRoute | Compliant | `asset-classes`, `assets`, `depreciation-schedule`, `disposals`, `impairments` all use it; the seven custom write routes (accept/reopen/revise-depreciation/accrue/dispose/impairments-recognize/impairments-reverse) go through the mutation guard registry, mapped to `update`, as non-CRUD actions |
| packages/core/AGENTS.md | Input validated with zod before persistence | Compliant | Stated explicitly for every write command (Architecture → Commands) and every write route's 400 response (API Contracts), including the three new commands |
| packages/core/AGENTS.md | Encryption maps for PII | Compliant | `AssetDisposal.notes`, `AssetImpairment.reason`, and `DepreciationRevision.reason` (all free text that can plausibly name a person or an internal process) are declared in `fixed_assets/encryption.ts` — `AssetImpairment.reason` was flagged and fixed during this revision's adversarial review, having initially been drafted as PII-exempt without examination; every other field remains structured, non-personal data — see Data Models |
| packages/core/AGENTS.md | Optimistic locking on user-editable entities | Compliant | `FixedAsset`, `AssetClass`, `FixedAssetSettings` carry `updatedAt`; `DepreciationScheduleEntry`/`AssetDisposal`/`AssetImpairment`/`DepreciationRevision` are all exempt as append-only/immutable, matching `JournalEntry`'s precedent — none of the two new entities has an `updatedAt` |
| packages/core/AGENTS.md | Cross-module touchpoints name their mechanism, owner, and module-absent behavior | Compliant | `accounts_payable` (soft `try/catch` resolve, degrades to a rejected `acceptFixedAsset` — see Migration & Compatibility, Risk Register) and `ledger`/`currencies` (hard `requires`) are both named explicitly; unchanged by this revision — none of the three new commands adds a new cross-module touchpoint |
| packages/events/AGENTS.md | No direct cross-module calls; events for side effects | Compliant | Zero direct cross-module calls for writes; the one soft read (`accounts_payable` account lookup) uses `try/catch container.resolve`, not an event, which is the sanctioned pattern for optional-peer service *reads* (events are for side effects, not this) |
| packages/cache/AGENTS.md | Cache via DI, tenant-scoped tags | N/A | No cached read endpoints defined in Phase 1 (all lists are direct paginated queries against low-cardinality, indexed tables), including the new `impairments` list |
| packages/ui/AGENTS.md | CrudForm/DataTable, apiCall, semantic DS tokens | Compliant | See Architecture → Backend Pages, UI/UX — the three new dialogs (Revise depreciation, Recognize impairment, Reverse impairment) and the Impairments list follow the same primitives as the existing dialogs/lists |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | Every field in API Contracts traces to a Data Models entity, including `exchangeRate`, the `reopen` endpoint, `salvageValue`, `revisionId`, and both `AssetImpairmentDto` shapes (original and reversal rows) |
| API contracts match UI/UX section | Pass | Every dialog/form maps to a documented endpoint, including Reopen, Revise, Recognize/Reverse impairment, and the `catchUpAccrual`/`failed` result surfacing |
| Risks cover all write operations | Pass | `createFixedAsset`, `acceptFixedAsset`, `reopenFixedAsset`, `reviseDepreciationParameters`, `accrueDepreciation`, `disposeAsset`, `recognizeImpairment`, `reverseImpairment` each have at least one Risk Register entry or an explicit justification |
| Commands defined for all mutations | Pass | Every state transition in Data Models → `FixedAsset.status` traces to a named command, including the `ACTIVE → DRAFT` correction path (`reopenFixedAsset`); the two new entities (`AssetImpairment`, `DepreciationRevision`) are each written by exactly one pair/one command (`recognizeImpairment`/`reverseImpairment`; `reviseDepreciationParameters`) |
| Cache strategy covers all read APIs | N/A | No caching declared (see Compliance Matrix) |

### Non-Compliant Items

None outstanding — see the three 2026-09-09 Review entries in the
Changelog (the original spec review; the review of the salvage
value/useful-life revision/impairment addition; and this revision's
review of the accumulated-impairment account correction) for the items
each round flagged and how every one was resolved before its Verdict was
reached. The second round found and fixed two blocking defects
(schedule-tail regeneration missing on impairment/reversal; missing
`FixedAsset.status` guards on both impairment commands) plus two smaller
gaps (an unjustified PII exemption; an unpersisted `reason` on
`reviseDepreciationParameters`) — see Review — 2026-09-09 (cont. —
salvage value / useful-life revision / impairment addition) for the full
account. This third round found zero real defects in the
accumulated-impairment account correction itself, and fixed one
unrelated, pre-existing stale cross-reference label found while
reviewing the same area — see Review — 2026-09-09 (cont. —
accumulated-impairment account correction).

### Verdict

- **Fully compliant** — approved for implementation. *(Historical — see
  the 2026-11-17 report below for the current state.)*

## Final Compliance Report — 2026-11-17 (rev. 4)

This report supersedes the 2026-09-09 verdict for the current head. It
records the changes made in response to the 2026-11-09 re-review (one
merge blocker, one major, five minors, three nits) and the base-currency
data-model completion; the earlier report remains in the document as
history.

### AGENTS.md Files Reviewed

- `AGENTS.md` (root), `packages/core/AGENTS.md`, `packages/events/AGENTS.md`,
  `packages/cache/AGENTS.md`, `packages/ui/AGENTS.md`

### Compliance Matrix (delta)

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | Cross-tenant safety / no direct ORM relationships | Compliant | `baseAcquisitionValue`/`baseSalvageValue` are plain columns on `FixedAsset`; no new cross-module relation |
| root AGENTS.md | UI & HTTP — optimistic locking | Compliant | `FixedAsset`/`AssetClass`/`FixedAssetSettings` keep `updatedAt`; impairment/reversal routes explicitly document why they expose no lock header (append-only rows, no mutable version) |
| packages/core/AGENTS.md | Input validated with zod | Compliant | `recoverableAmount`, `reversalAmount`, `proceedsAmount` are base-currency, non-negative/positive as documented in API Contracts |
| packages/core/AGENTS.md | i18n keys for every user-facing string | Compliant | Added `cannot_dispose_inactive_asset` and `sale_proceeds_account_not_configured`; all three account-unset rejections name a key |
| packages/ui/AGENTS.md | Primitive-first UI | Compliant | Settings form now names all three account pickers; dispose dialog explains missing configuration before submit |

### Internal Consistency Check (delta)

| Check | Status | Notes |
|-------|--------|-------|
| Every schedule/impairment/disposal formula uses one currency basis | Pass | All formulas read `baseAcquisitionValue`/`baseSalvageValue`; the current salvage estimate is reconverted at the stored acquisition rate on revision |
| Disposal transaction boundary stated once | Pass | Preflight (period lock + required accounts) → per-entry catch-up transactions → separate disposal transaction, with partial-failure reporting |
| Prerequisite references resolve | Pass | `#5663`, `#5962`, `#5972`, `#6015` named with merge order; the header no longer claims `parentAccountId` is in `main` |
| API contracts match commands and UI | Pass | `DRAFT` disposal rejection and unset `saleProceedsAccountId` appear in the command, the 409 contract, the error keys and the tests |

### Non-Compliant Items

None outstanding at the specification level. Two non-spec gates remain
outside an automated review's authority: the maintainer decision on the
art. 30 balance-sheet valuation question flagged in Design Decisions
("Currency of the ledger lines"), and the still-unmerged prerequisites
(#5663 first, then #5962 for the `AP_LINKED` path). Both are recorded
gates, not defects in this document.

### Verdict

- **Compliant for implementation once #5663 merges** — no blocking
  specification defects remain; the currency legal interpretation stays a
  maintainer decision.

## Changelog

### 2026-12-16 — `ledger_dimensions` module id

- Phase 2 `transferAsset` dependency and command id follow the renamed module: `requires: ['ledger_dimensions']`, `ledger_dimensions.dimensions.set` (`.ai/specs/2026-12-16-module-id-rename.md`). The `journal_entry_line_dimensions` table keeps its name.

### 2026-11-20 — schedule completion, posting dates and catch-up outcomes (PR #9786)

- Address the three open findings in [review 5994229109](https://github.com/open-mercato/open-mercato/pull/9786#pullrequestreview-5994229109).
  Define completion of a due zero row without a ledger entry, preserve
  the completed-row and period guards, and omit exact zero disposal
  lines under existing ledger validation.
- In [re-review 5998517885](https://github.com/open-mercato/open-mercato/pull/9786#pullrequestreview-5998517885),
  the reviewer confirmed the three original findings were addressed.
  Revision, impairment and reversal now refuse regeneration before any
  writes when a pending period precedes a completed row. Keep the earlier
  row available for ordinary accrual and leave accounting treatment
  across that gap for approval.
- Refuse impairment and reversal dates preceding committed scoped
  postings, including reversal before the original loss, under the
  same asset lock used for amounts and schedule changes.
- Return confirmed catch-up results alongside an unresolved outcome.
  Stop before final disposal and reconcile on authoritative state
  before a fresh attempt. Add integration and UI acceptance scenarios.
- The Article 30 decision, any retroactive reconciliation or treatment
  of earlier due-but-unposted periods, caller-transaction and
  event-commit support in ledger, financial and security acceptance,
  human review and QA, and prerequisites #5663/#5962/#5972/#6015
  remain gates. This change covers specification review only.

### 2026-11-20 — deterministic capitalization role (PR #9786)

- Address the new lookup finding in [review 5993391114](https://github.com/open-mercato/open-mercato/pull/9786#pullrequestreview-5993391114): exclude scoped accrued schedule-linked journal ids, explicitly including the `ONE_TIME` second posting, from unreversed capitalization candidates. Require exactly one remaining capitalization before any write; a zero/multiple-result refusal uses localized 409 `capitalization_history_inconsistent` and the existing empty catch-up response shape.
- Retain each excluded depreciation entry in its own posting-date guard. Add separate-operation-date role, reversed-acceptance, zero/multiple-candidate and cross-scope acceptance cases. Existing ledger links suffice; no posting tags, storage, runtime or accounting-policy change is introduced. Inherited zero-value completion, impairment/reversal chronology, uncertain catch-up outcomes and all previously recorded implementation/human gates remain unresolved.

### 2026-11-20 — current-acceptance capitalization floor (PR #9786)

- Address finding 2 of [review 5989905207](https://github.com/open-mercato/open-mercato/pull/9786#pullrequestreview-5989905207): include the current acceptance's committed capitalization operation date in the existing locked, zero-write disposal preflight, including after reopen/reaccept. Preserve the existing 409 code and all depreciation/impairment guards; add before-capitalization, equal/later and cross-scope acceptance cases.
- This is a partial specification correction. Zero-value completion and omitted zero lines (finding 1), impairment/reversal date ordering (finding 3), uncertain catch-up outcomes (finding 4), the Article 30 decision, ledger transaction prerequisite, financial/security acceptance and human QA remain unresolved. No implementation or accounting-policy approval is supplied.

### 2026-11-20 — partial review response (PR #9786, finding 2 only)

- Require a tenant/org/asset-locked authoritative posting-date preflight before
  disposal catch-up; reject a date earlier than committed depreciation or
  impairment/reversal postings with 409 `disposal_precedes_existing_posting`
  and zero new catch-up/disposal writes. Pin the planned ledger's
  `operationDate`/`operation_date` field and preserve all later postings.
- Add API refusal semantics and acceptance cases for backdated, equal/later,
  cross-scope and concurrent posting/disposal requests. Amounts, period rules,
  impairment calculations and the ledger transaction prerequisite are unchanged.
- **Activation remains gated.** This addresses only finding 2 of
  [review 5970261228](https://github.com/open-mercato/open-mercato/pull/9786#pullrequestreview-5970261228).
  Finding 1 (zero-value completion/status) and finding 3 (uncertain catch-up
  outcome) remain unresolved. The earlier compliance verdict is historical,
  not implementation approval: the Article 30 maintainer decision, financial
  authority/accounting approval, security gates and unmerged prerequisites
  remain in force. No runtime implementation, accounting-policy decision or
  whole-PR approval is supplied by this partial specification repair.

### 2026-11-19 - review response (PR #9786)
- Specify asset-scoped serialization, post-lock rechecks and race coverage.
- Recalculate and audit the base salvage estimate on revision; use it as the impairment floor.
- Block reopening with impairment history and define disposal partial-failure responses and UI.
- The art. 30 maintainer decision and all implementation prerequisites remain open.

### 2026-11-17 — review response (PR #6014, `om-auto-review-pr` autofix)
- Resolved the `.ai/specs/README.md` merge conflict against current
  `main`, retaining both this spec's row and the intervening entries.
- **M1 — base-currency basis completed.** `FixedAsset` now persists
  `baseAcquisitionValue`/`baseSalvageValue` (rounded half up at
  acceptance, immutable afterwards); every schedule, revision,
  impairment and disposal formula and posting amount uses that basis;
  the capitalization entry still carries the transaction amount on its
  lines; `recoverableAmount`, `reversalAmount` and `proceedsAmount` are
  documented as base-currency inputs; a non-unit-rate lifecycle test was
  added.
- **A–H closed.** `DRAFT` disposal rejection surfaced in the API
  contract, a named error key and a regression test (A);
  `saleProceedsAccountId` threaded through Settings data model, page,
  implementation steps, dispose contract and tests, with named
  unset-account errors (B); one disposal transaction boundary plus an
  account/lock preflight before catch-up (C); prerequisites name #5663,
  #5962, #5972 and #6015 with merge order, and the header no longer
  claims `parentAccountId` is in `main` (D); the salvage-floor rejection
  is qualified for `FULLY_DEPRECIATED` assets with the accepted case
  added (E); stale Design Decisions references repaired (F); the
  `ONE_TIME` correction limitation is stated in its risk entry (G);
  impairment optimistic-lock exemptions and per-asset/batch accrual
  semantics documented, and the compliance report refreshed (H).

### 2026-09-07
- Initial specification (Polish draft), 9 Design Decisions covering
  entry source, depreciation method, schedule materialization, manual
  accrual, RMK/Revenue Recognition boundary, asset register scope, tax
  depreciation deferral, and Phase 2 `revalueAsset`/`transferAsset`.

### 2026-09-08
- Translated to English, matching repo convention; no content changes.

### 2026-09-09
- Added the low-value asset one-time write-off Design Decision
  (`FixedAssetSettings`, `lowValueThresholdSnapshot`, `ONE_TIME`
  depreciation method) — resolves SPEC-024's "Capitalization thresholds"
  High-priority gap and HS-05's "kwota" note.
- Added the disposal/retirement Design Decision (`AssetDisposal`,
  `disposeAsset`) — resolves SPEC-024's "Disposal/Retirement"
  High-priority gap.
- Resolved the prior "Rejection by a locked `FiscalPeriod` on manual
  accrual — handling not yet designed" Design Decision: `accrueDepreciation`
  now pre-checks lock state and reports skipped entries explicitly rather
  than failing.
- Filled in the full Architecture, Data Models, API Contracts, i18n,
  UI/UX, Configuration, Migration & Compatibility, Implementation Plan,
  Risks & Impact Review (with Risk Register), Out of Scope, and Final
  Compliance Report sections against the om-spec-writing template and
  checklist.

### 2026-09-09 (cont. — salvage/residual value, verified against Kieso and UoR)
- Added the salvage/residual value Design Decision (`FixedAsset.
  salvageValue`, defaults to `0`) — surfaced during a knowledge-base
  verification pass against Kieso's *Intermediate Accounting* (Ch. 11,
  depreciable base = cost − salvage value, Illustration 11.1) cross-checked
  against art. 32 ust. 2 Ustawy o rachunkowości (residual value is an
  optional factor in setting the depreciation base, not a mandatory one as
  in Kieso — sourced from arslege.pl and prawo.pl, isap.sejm.gov.pl and
  lexlege.pl unreachable). Threaded through `acceptFixedAsset`'s
  straight-line schedule formula, the post-`DRAFT` immutability set,
  `createFixedAsset`/`updateFixedAsset` validation (rejects `salvageValue
  >= acquisitionValue`), and the create/edit form. Explicitly a no-op for
  `ONE_TIME` low-value assets (immaterial by definition). Not yet run
  through a fresh Final Compliance Report pass — see following entries for
  the useful-life-revision and impairment additions, reviewed together.

### 2026-09-09 (cont. — useful-life/salvage-value revision, verified against Kieso and UoR)
- Added `reviseDepreciationParameters` and its Design Decision — surfaced
  during the same knowledge-base verification pass, cross-checking
  Kieso's *Intermediate Accounting* (Ch. 11, a useful-life change is a
  "change in accounting estimate," prospective only, no catch-up entry)
  against art. 32 ust. 3 Ustawy o rachunkowości ("Poprawność stosowanych
  okresów i stawek amortyzacji... powinna być... okresowo weryfikowana,
  powodując odpowiednią korektę dokonywanych w następnych latach
  obrotowych odpisów amortyzacyjnych" — confirmed via
  ksiegowosc.infor.pl; isap.sejm.gov.pl and lexlege.pl unreachable). One
  of the few points where Polish law and US GAAP agree on direction
  (prospective-only correction) — no divergence to flag, unlike
  impairment reversal. Threaded through Architecture → Commands/Access
  Control, Data Models → `DepreciationScheduleEntry`, a new API endpoint
  (`POST .../revise-depreciation`), i18n, UI/UX (row action + dialog),
  Implementation Plan (new step 7, renumbering the rest of Phase 1), File
  Manifest, Testing Strategy, and two new Risk Register entries
  (concurrent-revision race, useful-life revision masking an
  unrecognized impairment). Not yet run through a fresh Final Compliance
  Report pass — see the following entry for the impairment addition,
  reviewed together.

### 2026-09-09 (cont. — impairment, verified against Kieso and UoR)
- Added `AssetImpairment`, `recognizeImpairment`, `reverseImpairment`,
  and the Impairment Design Decision — surfaced during the same
  knowledge-base verification pass, cross-checking Kieso's *Intermediate
  Accounting* (Ch. 11, the "Impairments" section: recoverability test,
  measurement, no restoration for an asset held for use) against art. 32
  ust. 4 Ustawy o rachunkowości (triggers, booking to pozostałe koszty
  operacyjne — confirmed via bakertilly-tpa.pl and arslege.pl,
  cross-checked against Kieso's "Other expenses and losses"
  classification, an independent convergence) and art. 35c UoR (confirmed
  via bakertilly-tpa.pl, independently corroborated by a gofin.pl-sourced
  search snippet). **Found the critical divergence this verification pass
  was for**: Polish law makes impairment reversal *mandatory* once its
  cause ceases, the opposite of Kieso's prohibition on restoring an
  impairment for an asset held for use — `reverseImpairment` is
  therefore a first-class Phase 1 command, not deferred, bounded by the
  original write-down (isap.sejm.gov.pl and lexlege.pl unreachable for
  both articles throughout this verification). New `FixedAssetSettings.
  otherOperatingExpenseAccountId`/`.otherOperatingIncomeAccountId` fields
  serve both `recognizeImpairment`/`reverseImpairment` and
  `disposeAsset`'s existing gain/loss posting. **Also fixed a real,
  pre-existing gap found while adding this**: `disposeAsset`'s narrative
  already referenced posting to "the org's configured pozostałe
  koszty/przychody operacyjne account" without that account ever being an
  actual, named field anywhere in this document — closed by the same two
  new settings fields, not a redundant second pair. **Also fixed a real,
  pre-existing correctness gap this addition exposed**: `disposeAsset`'s
  `netBookValueAtDisposal` and its `ledgerAccumulatedDepreciationAccountId`
  debit were computed from `DepreciationScheduleEntry` rows alone; a
  previously-impaired asset would have understated both, leaving a
  residual, un-derecognized balance in the accumulated-depreciation
  account after disposal — fixed by introducing the shared
  `accruedDepreciationTotal`/`netImpairmentTotal` aggregates, now used by
  `disposeAsset`, `recognizeImpairment` (for a second impairment on an
  already-impaired asset), and `reviseDepreciationParameters` (so a
  revision on a previously-impaired asset starts from the correct,
  already-reduced remaining base) alike. Threaded through Architecture →
  Entities/Access Control/Module Setup/Migration/Commands/Backend Pages,
  Data Models (new `AssetImpairment` section, updated `FixedAssetSettings`
  /`AssetDisposal`), two new API endpoints, i18n, UI/UX (row actions +
  two new dialogs + impairments list), Configuration, Implementation Plan
  (new step 9, renumbering the rest of Phase 1), File Manifest, Testing
  Strategy, three new/extended Risk Register entries (disposal basis now
  covering impairment, reversal-exceeding-original, book-tax difference),
  and Out of Scope (formalized recoverability test, tax treatment,
  dimension-tagging, all deferred to Phase 2).
- This closes the three-item verification pass this and the two preceding
  entries cover (impairment, salvage/residual value, useful-life
  revision) — see the following Review entry for the fresh, full
  adversarial pass and updated Final Compliance Report this triggers.

### 2026-09-09 (cont. — dedicated accumulated-impairment account, corrected against a reference chart of accounts)
- **Found after this spec had already been reviewed and pushed**: the
  Impairment Design Decision above reused
  `ledgerAccumulatedDepreciationAccountId` as the credit target for
  `recognizeImpairment` (and, symmetrically, the debit target for
  `reverseImpairment`), on the reasoning that both depreciation and
  impairment are contra-asset "reduction from gross value" postings and
  that a fourth ledger-account field would add a reporting dimension with
  no Phase 1 consumer. A wzorcowy plan kont (a full model chart of
  accounts, zespół 0–8, supplied by the accounting team) surfaced this as
  wrong: real Polish practice keeps `070`/`071` ("Umorzenie" — planned,
  systematic depreciation) and `072` ("Odpisy aktualizujące" — one-off
  impairment write-downs) as genuinely separate synthetic accounts, each
  with its own analytics, not one account serving both purposes. This is
  an external-reference correction, not a defect an adversarial review
  round would have caught by reading the spec alone — nothing internal to
  the document was inconsistent; the design decision itself was resting on
  an accounting-practice assumption that turned out to be wrong once
  checked against a real chart of accounts.
- **Fixed**: `FixedAsset` gains a fourth required, immutable-once-
  non-`DRAFT` ledger-account field, `ledgerAccumulatedImpairmentAccountId`.
  `recognizeImpairment` now credits it (not
  `ledgerAccumulatedDepreciationAccountId`); `reverseImpairment` now debits
  it. `disposeAsset`'s derecognition of the accumulated balances is now
  **two separate debit lines** instead of one combined figure —
  `ledgerAccumulatedDepreciationAccountId` for `accruedDepreciationTotal`,
  and `ledgerAccumulatedImpairmentAccountId` for `netImpairmentTotal`
  (omitted when zero) — since the two balances now live on two different
  ledger accounts and combining them into one posting line would misstate
  what each account's balance represents.
- Threaded through Design Decisions (Impairment "Booking" paragraph,
  reverseImpairment paragraph), Architecture → Entities (`FixedAsset`) /
  Commands (`updateFixedAsset`, `disposeAsset`, `recognizeImpairment`,
  `reverseImpairment`), API Contracts (`POST /assets` request body), Data
  Models (`FixedAsset`), Risk Register ("Disposal net book value computed
  from the wrong basis"), Testing Strategy, UI/UX (asset form's ledger
  picker count), Implementation Plan (steps 9, 10, 15), and the Final
  Compliance Report's Compliance Matrix.
- Per `financial-spec-citation-check`: this correction is sourced from a
  reference chart of accounts supplied directly by the accounting team,
  not from Kieso or the UoR — neither covers Polish chart-of-accounts
  numbering at this level of detail, and the UoR excerpt available in this
  session (Rozdział 2, art. 9–25) does not reach art. 32/35c either, so
  the account-numbering claim rests on the reference document alone, not
  on primary legal text.

### Review — 2026-09-09 (cont. — accumulated-impairment account correction)
- **Reviewer**: Agent (adversarial, fresh-context)
- **Security**: Passed — no change to input validation, ACL features, or
  PII/encryption surface; the new field is a plain FK-id like its three
  siblings, no new attack surface introduced.
- **Performance**: Passed — no new query pattern; `netImpairmentTotal`/
  `accruedDepreciationTotal` aggregation is unchanged, the disposal
  posting simply gains one more line in the same transaction.
- **Cache**: Passed — still correctly N/A (no cached read endpoints in
  this module).
- **Commands**: Passed — every location this correction claims to touch
  (Design Decisions' Impairment "Booking" paragraph and its "Revised
  2026-09-09 (cont.)" subsection, the `reverseImpairment` paragraph,
  Architecture → Entities `FixedAsset`, Commands for `updateFixedAsset`/
  `disposeAsset`/`recognizeImpairment`/`reverseImpairment`, the `POST
  /api/fixed_assets/assets` request body, Data Models `FixedAsset`, the
  "Disposal net book value computed from the wrong basis" Risk Register
  entry, Testing Strategy, the UI form's ledger-picker count,
  Implementation Plan steps 9/10/15, and the Compliance Matrix row) is
  consistent with the new four-field/two-debit-line design — no leftover
  reference describes `recognizeImpairment`/`reverseImpairment` posting
  against `ledgerAccumulatedDepreciationAccountId`, and no leftover
  "three ledger-account fields"/"one combined figure"/"one debit line"
  phrasing misdescribes the total field count or the disposal posting
  (the "three ledger-account fields" occurrence in API Contracts
  correctly means "the other three besides the new one," four total).
  The double-entry math was independently re-derived for every code path
  (initial impairment, a second impairment on an already-impaired asset,
  full reversal, partial reversal, disposal of a never-impaired/
  still-impaired/fully-reversed-impairment asset) and balances in each
  case; `netImpairmentTotal` is always ≥ 0 and always exactly matches
  what `disposeAsset` derecognizes, so the "omitted when zero" disposal
  line never hides a real balance. One stale, pre-existing (not
  introduced by this correction) cross-reference was also found and
  fixed while reviewing this area: `disposeAsset`'s Commands text cited
  the Risk Register entry by an old label
  ("Disposal net book value ignoring prior impairment") instead of its
  actual current heading ("Disposal net book value computed from the
  wrong basis") — corrected. Zero real defects found in the correction
  itself.
- **Risks**: Passed — the "Disposal net book value computed from the
  wrong basis" entry already documents the two-debit-line fix and the
  residual-balance failure mode it prevents; no new risk introduced.
- **Verdict**: Approved — the correction is internally consistent,
  correctly threaded through every section it claims to touch, and
  produces balanced, non-stranding double-entry postings in every code
  path checked.

### Review — 2026-09-09
- **Reviewer**: Agent (adversarial, fresh-context)
- **Security**: Passed after revision — zod validation is now stated for
  every write command/route (was only stated for `createFixedAsset`);
  `AssetDisposal.notes` is now declared in `encryption.ts` instead of the
  module being asserted PII-free without examining it.
- **Performance**: Passed after revision — `accrueDepreciation`'s
  previously-unbounded per-organization scan now pages in batches of 500
  and is explicitly analyzed against the >1000-row foreground-execution
  question (Risk Register, "Unbounded accrual scan at scale").
- **Cache**: Passed — correctly N/A, no caching required for this
  module's read patterns.
- **Commands**: Passed after revision — three real defects found and
  fixed: (1) `acceptFixedAsset` was written to skip the capitalization
  posting for `AP_LINKED` assets on the mistaken assumption that
  `accounts_payable` could post directly to an asset account; checked
  against `accounts_payable`'s actual `VendorInvoiceLine.accountId`
  validation (group 3/4 only) and corrected — the capitalization posting
  now always happens, crediting the linked line's own account for
  `AP_LINKED`. (2) The locked-period check on `acceptFixedAsset` was
  scoped inconsistently with which postings it actually protects —
  corrected now that the capitalization posting is unconditional. (3) No
  correction path existed for a mis-accepted asset short of a fictitious
  disposal — added `reopenFixedAsset`, permitted only before any accrual.
  Also added the previously-missing `retryLastMutation`/
  `surfaceRecordConflict` wiring for the module's guarded row actions.
- **Risks**: Passed after revision — two real, previously-unmitigated
  gaps closed: disposal computed net book value without first catching up
  due-but-unposted depreciation (`disposeAsset` now runs its own catch-up
  accrual step first), and the low-value threshold comparison didn't
  account for `FixedAsset.currencyId` and `FixedAssetSettings.
  lowValueThresholdCurrencyId` potentially differing (added `exchangeRate`
  and an explicit conversion step). The cross-module claim that Posting
  Rules Engine automatically reclassifies this module's depreciation
  postings in Phase 1 is now stated as a mechanically-sound but
  unconfirmed expectation, not a guarantee, with an explicit manual-QA
  verification step added (Architecture → Events, Testing Strategy) —
  Posting Rules Engine's own spec scopes its Phase 1 to "AP only," and
  that scoping was not coordinated with this document before this review.
- **Verdict**: Approved — the Non-Compliant Items this review round
  surfaced were resolved in the spec body above before this Verdict was
  recorded; see Final Compliance Report for the current, post-fix state.

### Review — 2026-09-09 (cont. — salvage value / useful-life revision / impairment addition)
- **Reviewer**: Agent (adversarial, fresh-context)
- **Security**: Passed after revision — `AssetImpairment.reason` was
  going to be asserted PII-free without examination, the same mistake
  `AssetDisposal.notes` avoided in the prior review round; it is now
  declared in `fixed_assets/encryption.ts` on the same precedent (free
  text that can plausibly name a person or an internal process).
- **Performance**: Passed — no new query patterns; the schedule-tail
  delete-and-regenerate the fixes below add reuses the same
  single-transaction shape `reviseDepreciationParameters` already had.
- **Cache**: Passed — still correctly N/A, unchanged from the prior
  review round.
- **Commands**: Passed after revision — four real defects found and
  fixed. (1, blocking) `recognizeImpairment` computed `lossAmount`
  against the current carrying value but never regenerated the unaccrued
  `DepreciationScheduleEntry` tail, which kept summing to the original,
  pre-impairment depreciable base — once that schedule finished accruing,
  the impairment loss was double-counted on top of it, driving net book
  value below `salvageValue` (or negative) for any asset impaired and
  then fully depreciated without an intervening disposal or revision to
  catch the discrepancy. The spec's own claim that "no schedule
  regeneration [is] needed... see Risk Register for the interaction" was
  checked and found to point at no actual Risk Register entry — a
  dangling cross-reference, not a resolved question. Fixed: both
  `recognizeImpairment` and `reverseImpairment` now delete and regenerate
  the unaccrued tail using the same mechanism `reviseDepreciationParameters`
  already uses, count-preserved (impairment doesn't change
  `usefulLifeMonths`), computed from the post-impairment/post-reversal
  carrying value (see Design Decisions, "Schedule regeneration";
  Architecture → Commands; Data Models → `DepreciationScheduleEntry`).
  (2, blocking) Neither `recognizeImpairment` nor `reverseImpairment` had
  an explicit `FixedAsset.status` rejection, unlike every other mutating
  command in this module (`disposeAsset` rejects `DISPOSED`,
  `reviseDepreciationParameters` rejects non-`ACTIVE`) — only a
  client-side UI restriction existed, so a direct API call could impair a
  `DRAFT` asset or reverse an impairment on a `DISPOSED` one. Fixed:
  `recognizeImpairment` now rejects unless `ACTIVE`/`FULLY_DEPRECIATED`,
  `reverseImpairment` rejects on `DISPOSED` (see Design Decisions, "Status
  guards"), with matching 409 responses and new i18n error keys. Fixing
  this surfaced a matching UI gap: the "Reverse impairment" row action's
  visibility condition didn't exclude `DISPOSED` assets, which would have
  offered an action the server now correctly rejects — corrected in
  UI/UX alongside the server-side fix. (3) `recognizeImpairment`'s
  `carryingAmountBefore` and `reviseDepreciationParameters`'s
  remaining-base formula were drafted before the shared
  `accruedDepreciationTotal`/`netImpairmentTotal` aggregates existed and
  had gone stale in two places, silently ignoring impairment history —
  caught and corrected by threading the shared aggregates through both
  (see Changelog, prior entry). (4) `reviseDepreciationParameters`'s
  required `reason` parameter was validated but never persisted anywhere
  — undermining this same document's own claim, two paragraphs later,
  that "the required `reason` field creates an audit trail an accountant
  or auditor can review." Fixed by adding a new `DepreciationRevision`
  entity that `reviseDepreciationParameters` inserts one row into per
  call, carrying `reason` plus the previous/new useful-life and salvage
  values (see Data Models, Architecture → Entities/Commands/Migration,
  API Contracts).
- **Risks**: Passed after revision — one documentation gap closed:
  `AssetImpairment.impairmentDate` is reused by both original and
  reversal rows without saying which date a reversal row's copy holds;
  clarified as holding the reversal's own `reversalDate` on a reversal
  row, "one column, not two" (see Data Models). The
  "Depreciation-parameter revision applied to already-closed periods"
  Risk Register entry is broadened (retitled "Schedule regeneration
  applied to already-closed periods") to cover `recognizeImpairment`/
  `reverseImpairment` now that they share the identical
  delete-and-regenerate-in-one-transaction mechanism, rather than adding
  a duplicate entry — this is also where defect (1) above's dangling
  cross-reference now correctly resolves. Two further risks specific to
  this addition were already present before this review round
  ("Impairment reversal exceeding the original write-down," "Impairment
  write-down creates an unrecognized book-tax difference") and were
  re-checked against the fixes above without needing changes.
- **Verdict**: Approved — the four Commands defects and the two
  documentation gaps this review round surfaced were resolved in the spec
  body above before this Verdict was recorded; see Final Compliance
  Report for the current, post-fix state.

### 2026-09-14 — PR #6014 review response (pkarw, om-auto-review-pr)
Full response to the CHANGES REQUESTED review:

- Major: `disposeAsset` had no status guard beyond `status ==
  'DISPOSED'`, letting it run against a never-accepted `DRAFT` asset —
  and the "Status guards" Design Decision already (incorrectly)
  described `disposeAsset` as sharing `recognizeImpairment`'s
  `ACTIVE`/`FULLY_DEPRECIATED` guard. Added that guard for real, and
  moved the disposal-period lock check ahead of the pre-disposal
  catch-up accrual step so a locked period is never discovered only
  after real, individually-committed journal entries have already
  posted for earlier periods.
- Major: `reverseImpairment`'s schedule-regeneration carrying-value
  formula omitted `salvageValue` (`acquisitionValue -
  accruedDepreciationTotal - netImpairmentTotal`), unlike
  `recognizeImpairment`'s and `reviseDepreciationParameters`'
  equivalents — the regenerated schedule would have depreciated the
  asset below its own salvage value. Added the missing term in both
  Design Decisions and Commands, plus a regression test.
- Major: the `SALE`-disposal proceeds account was only ever described
  in prose ("a cash/receivable account"), naming no actual
  `FixedAssetSettings` field anywhere in the document, unlike
  `otherOperatingExpenseAccountId`/`otherOperatingIncomeAccountId`.
  Added `FixedAssetSettings.saleProceedsAccountId` (same nullable,
  no-default, reject-if-unset posture) and wired it through Data
  Models, Commands, Configuration, and the Proposed Solution
  narrative.
- Minor: `recognizeImpairment`'s `recoverableAmount < salvageValue`
  rejection was unconditional, but for any `FULLY_DEPRECIATED` asset
  `carryingAmountBefore` is already at or below `salvageValue` —
  making the non-positive-`lossAmount` rejection and the
  `salvageValue` floor mutually exclusive, so the `FULLY_DEPRECIATED`
  branch could never execute. Scoped the floor to non-
  `FULLY_DEPRECIATED` assets (which have no unaccrued schedule left
  to protect) in Design Decisions, Commands, and the API Contracts
  400 response.
- Minor: `reopenFixedAsset`'s zero-accrued-entries guard can never be
  satisfied by a `ONE_TIME` asset, since `acceptFixedAsset` always
  inserts its one schedule row already `accruedAt`-set — an
  un-stated consequence rather than a documented rule. Made it
  explicit in Commands and Testing Strategy.
- Minor: no `## Prerequisites` section declared this document's hard
  dependency on the still-unmerged `ledger` core engine or its soft
  dependency on `accounts_payable` — the same class of gap #6013
  flagged for general-ledger-account-balances. Added one.
- Minor: the optimistic-lock header
  (`x-om-ext-optimistic-lock-expected-updated-at`) was documented
  only on `accept`, even though `reopen`, `revise-depreciation`, and
  `dispose` all bump `FixedAsset.updatedAt` the same way
  (`recognizeImpairment`/`reverseImpairment` do not, since they only
  ever write the append-only `AssetImpairment`/
  `DepreciationScheduleEntry` rows). Added the header and an
  `OptimisticLockConflictBody` 409 to all three.
- Nit: the "per `AGENTS.md` → Pagination" citation was fabricated —
  `packages/core/AGENTS.md` has no Pagination section, and the real
  rule (root `AGENTS.md`, "UI & HTTP") only caps `pageSize`, it
  doesn't mandate cursor pagination. Corrected to cite the real rule
  and the actual page/pageSize scheme these lists use.
- Nit: this document had zero mentions anywhere in
  `.ai/specs/README.md`'s Pending Specifications index. Added its
  row.

### 2026-09-15 (financial-spec-writing-process applied for the first time)

- Merged `upstream/develop` (166 commits) first; one shared-file
  overlap in `.ai/specs/README.md` resolved cleanly by git itself, no
  manual conflict markers; commit `caac275d0`.
- Added this document's first "Literature & Prior Art" section. This
  document already cited Kieso extensively for salvage value,
  useful-life revision, and impairment (see earlier Changelog
  entries) — those stand unchanged. Added, for the first time: Hay
  Figure 7.10 "Depreciation" (p.135, confirmed for the DEBIT-expense/
  CREDIT-asset-side mechanic, with a precise refinement — Hay's own
  illustration credits the asset's account directly, the net method;
  this document credits a separate `ledgerAccumulatedDepreciationAccountId`
  contra-asset account, matching Kieso's gross-method treatment
  instead, not Hay's); Hay Figure 7.18 "Assets" (p.149-150, the
  "Ideal vs. Real" asset/account modeling progression — independently
  re-verified after a 2026-09-12 knowledge-base pass had flagged it as
  "a strong validation" without checking cardinality; corrected to
  note this document's four fixed, named account roles are a third
  variant, not Hay's general many-to-many ASSET ASSIGNMENT join); and
  Fowler §6.14 "Specialized Account Model" (pp.125-126, confirmed as
  the literature's name for the "subtype `LedgerAccount` itself"
  alternative this document's Problem Statement already rejected in
  favor of a separate `FixedAsset` register). Also recorded a genuine
  absence: neither book has anything on disposal, retirement, or
  impairment as an accounting pattern.
- Added a real-system comparison (previously only the Overview's own
  GnuCash/Odoo asset-lifecycle-shape callout): ERPNext (upfront
  schedule generation and the identical Depreciation Expense/
  Accumulated Depreciation posting — a third real system agreeing
  with this document's own materialize-at-acceptance choice; no
  documented impairment feature, so this document's impairment flow
  goes beyond a mature open-source ERP's public feature set), Comarch
  ERP Optima (a genuine divergence — its depreciation plan is
  generated on demand, not upfront, closer to Odoo's computed-on-read
  posture than to this document's or ERPNext's; confirms dual book/tax
  depreciation as a real, separate capability worth this document's
  own Phase 2 deferral), and enova365 (a dedicated "Odpis
  aktualizujący" document — the strongest real-system validation found
  for this document's own impairment flow, plus a "Likwidacja ŚT (LT)"
  document matching this document's own disposal naming directly).
- No structural changes to Architecture/Data Models/Commands from this
  pass — Steps 1-3 of `financial-spec-writing-process` only; Step 4
  (structure) was already satisfied by the existing document.

### 2026-10-12 — Statutory ground of the asset register

Checked against the consolidated text of the Accounting Act (Dz. U. z 2026 r.
poz. 522, 640, 644, 1206). Art. 17 ust. 1 pkt 1 requires subsidiary accounts for
fixed assets, including fixed assets under construction, intangible assets and
the depreciation or amortisation charged on them; art. 16 ust. 1 requires such
accounts to detail the general-ledger entries and to be reconciled with the
balances of the general-ledger accounts. The `FixedAsset` register and its
depreciation schedule are that subsidiary system, and the reconciliation of
`ledgerAssetAccountId` and the accumulated-depreciation account with the register
is the check art. 16 ust. 1 asks for. No change to the design. Not yet reviewed
by a maintainer.

### 2026-10-12 — Statutory citations checked against the consolidated tax and accounting texts

Checked against the consolidated texts supplied as PDFs: Accounting Act (Dz. U. z
2026 r. poz. 522, 640, 644, 1206), PIT (Dz. U. z 2026 r. poz. 592 and later) and
CIT (Dz. U. z 2026 r. poz. 554 and later). This replaces the earlier "sourced
from secondary websites, ISAP unreachable" status for these provisions.

- **Confirmed.** Art. 32 ust. 2 (residual value is one of the factors for the
  depreciation period and rate), ust. 3 (period, rate and method set on the day
  of acceptance; periodic review with correction in subsequent fiscal years),
  ust. 4 (impairment for permanent loss of value, booked to other operating
  costs) and art. 35c (reversal of a write-down, booked to other operating
  income or financial income). Art. 22f ust. 3 PIT and art. 16f ust. 3 CIT: the
  10 000 PLN figure applies to the initial value, with a one-time write-off
  optional at or below it.
- **Corrected in the text.** The quoted phrase for art. 32 ust. 6 was not the
  statutory wording (it is "środków trwałych o niskiej jednostkowej wartości
  początkowej"); "net value" became "initial value (wartość początkowa)"; the
  tax threshold is "at or below", not "below"; and art. 32 ust. 3 says the
  verification "powinna być" done ("should be"), not "requires".
- **Added.** Art. 32 ust. 7–8: micro and small units may apply the tax-law
  depreciation rules, except among others capital companies. Phase 1 design
  unchanged. Not yet reviewed by a maintainer.

### 2026-10-16 — Stale reference to the `500-99` suspense account

The Testing Strategy passage on the account-group check said the Posting Rules
Engine falls back to a `500-99` suspense account when no explicit dimension
exists. That account was removed from the Posting Rules spec on 2026-09-14 (it
was never created by any spec, and `-99` collides with a real chart's
non-tax-deductible convention); the fallback is the sentinel `UNALLOCATED` cost
center with `PostingRulesSettings.unallocatedCostAccountId`. The default chart
of accounts template now also has an account type `500` (zespół 5, PR #6439), so
a `500-99` number would read as a real template account. Text corrected; no
design change.

### 2026-10-23 — currency of the ledger lines

- **Decided by the team** (not yet reviewed by a maintainer): the capitalization entry of a foreign-currency asset is posted with the asset's currency and booking-day rate on both lines; depreciation, impairment and disposal post in the base currency. A base-currency asset is unchanged.
- **⚠ Open:** the base-value column and the schedule's currency in the data model are not yet rewritten; the question for the maintainers is whether a foreign-currency asset is in scope for Phase 1 at all.

### 2026-10-26 — basis of "a fixed asset is not a monetary item"

- The sentence in Design Decisions → Currency of the ledger lines now cites art. 28 ust. 1 pkt 1 UoR (fixed assets at purchase price or production cost, or revalued value, less depreciation and impairment) from the consolidated text Dz.U. 2026 poz. 522 as the basis of the team decision. The ⚠ stays only on what the text does not settle: art. 30 ust. 1 pkt 1 does not say whether an asset carried at cost counts as an asset "wyrażony w walucie obcej", and it does not use the term "aktywa pieniężne" (art. 3 ust. 1 pkt 25). Decided by the team, not yet reviewed by a maintainer.
