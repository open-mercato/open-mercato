# Deferred Revenue — Scheduled Recognition Over Time (RMP)

## TLDR

The Event Storming wall (AR/Sales section) names one concrete, currently
unhandled path: an accountant sells something (an annual license, a
subscription, a fixed-price service milestone) that GL already books as
revenue in full at invoice time, but should instead be recognized 1/12
per month over the period it actually covers — suspended in the meantime
on a balance-sheet liability account (RMP, rozliczenia międzyokresowe
przychodów). The wall itself flags this as **"own spec"**, not part of
any existing document's scope. This spec builds it as a small, standalone
module (`deferred_revenue`) modeled directly on the one proven precedent
already in this codebase for "an amount recognized gradually on a
schedule" — Fixed Assets' `DepreciationScheduleEntry`/`accrueDepreciation`
mechanism — reused by shape, not by code (see Design decisions). Scope is
deliberately narrow: straight-line only, one source document type
(`sales.SalesInvoiceLine`), manual trigger, no scheduler. Percent-of-
completion, multi-element contracts, and any reuse by a future
leasing/loan module are explicitly out — none of that has a signal in
the source material this spec was checked against (see Literature &
Prior Art, Step 1).

## Problem Statement

Event Storming wall, section "03. Sprzedaż, Należności i Przychody w
Czasie": *"Rozpoznano przychód w czasie → Zawieszono na koncie
bilansowym (RMP) → Wygenerowano harmonogram rozliczeń (1/12 co
miesiąc); wariant: przerwanie harmonogramu."* With the rule: *"Harmonogram
rozliczania przychodu, np. sprzedaż licencji rocznej → księgujemy 1/12
co miesiąc."* Filed under "New relative to current scope — to consider
in future phases": **"Harmonogram rozliczania przychodu w czasie
(subskrypcje/POC) — własny spec."**

Today, `ledger_invoices` posts a `SalesInvoiceLine`'s full
`totalNetAmount` straight to whatever `LedgerAccount` the accountant
picked in `lineAccounts` at posting time (recorded per line in
`SalesInvoiceLineRevenueAccount`) — there is no mechanism, anywhere in
this codebase, for spreading that recognition across future periods.
An annual license invoiced in January currently books 100% of the
revenue in January, overstating January's income and understating
every following month's, exactly the "deferral" case Kieso's Ch.3
adjusting-entries framework describes (see Literature & Prior Art).

**A note on scope, corrected during this spec's own Step 1**: an
earlier framing of this topic (before this document was drafted)
described it as one generic mechanism meant to be reused for RMK,
leasing installments, and loan/bond principal-and-interest schedules.
Checked directly against the actual Event Storming source files
(`eventstormingpodsumowanie.md`, `eventstormingfinal.md`,
`eventstormingwall.html`) — none of them mention leasing, credit, or
bond installments anywhere. RMK appears only inside Fixed Assets' own
asset-purchase path (already fully covered by `2026-09-06-fixed-assets.md`).
The only "own spec" the wall actually names is this one: revenue
recognized over time for sales/AR. This document scopes to exactly
that; leasing/loan reuse is not designed here (see Alternatives
considered, Out of scope).

## Proposed Solution

A new, small Core module, `deferred_revenue`:

1. **`deferRevenueRecognition`** — given an already-posted
   `SalesInvoiceLine` and a service period (`serviceStartDate`/
   `serviceEndDate`), reclassifies that line's already-booked revenue
   from its original income account into a configured RMP liability
   account with one `JournalEntry`, and materializes the full
   straight-line monthly schedule in one shot — mirroring
   `acceptFixedAsset`'s combined "post + generate schedule" shape.
2. **`accrueRevenueRecognition`** — given an `asOf` date, finds every
   due, unaccrued schedule entry and posts its recognition entry
   (debit the RMP liability, credit the original income account) —
   mirroring `accrueDepreciation`'s exact mechanics: paged, one
   transaction per entry, idempotent, skips (not fails) entries whose
   period is locked.
3. **`stopRevenueRecognitionSchedule`** — the wall's "przerwanie
   harmonogramu" variant: catches up any due-but-unposted entries,
   then recognizes the remaining balance immediately and closes the
   schedule (see Design decisions for the policy this assumes).
4. **`cancelRevenueDeferral`** — recovery for an erroneous deferral
   before its first accrual: reverses the reclassification entry and
   removes the schedule (Design decision 16).

No new rate/scheduling infrastructure beyond what Fixed Assets already
proved works for this shape of problem — the two modules stay
independent implementations of the same pattern, not a shared library
(see Design decisions).

## Design decisions

1. **Reused by shape, not by extraction.** Fixed Assets' own spec
   (`2026-09-06-fixed-assets.md`, Design decisions) already considered
   extracting a shared "scheduled recognition" mechanism and explicitly
   declined: *"Revenue Recognition is, for now, only the name of a
   future module, with no skeleton of its own — extracting a shared
   scheduling mechanism now, with no second, real consumer in view,
   risks designing the wrong abstraction."* This spec is that second,
   real consumer arriving — but it does not go back and force Fixed
   Assets (`2026-09-06-fixed-assets.md`, PR #6014, "Fully compliant —
   approved for implementation") to migrate onto a shared library
   retroactively. Doing so now would mean editing an already-reviewed,
   approved spec for a refactor with no functional benefit to either
   module. `deferred_revenue` copies `DepreciationScheduleEntry`/
   `accrueDepreciation`'s proven shape (materialize-in-full,
   `accruedAt`/`journalEntryReferenceId`, per-entry transaction,
   fiscal-period-lock skip, `referenceType`/`referenceId` tagging) as
   its own independent implementation. A real, generic extraction
   remains a documented future option once a third consumer exists
   (see Alternatives considered) — not designed blind here either.
2. **Module name deliberately avoids "Revenue Recognition."** SPEC-024
   §3.5 already reserves that name for a much larger topic (contract-
   based billing schedules, ASC 606-style multi-element allocation,
   listed there as "Phase 3" complexity). This spec is a narrow,
   straight-line deferral mechanism — naming it `deferred_revenue`
   avoids a future reader conflating the two.
3. **Straight-line only, computed once at deferral time.** Matches the
   wall's own worked example ("sprzedaż licencji rocznej → księgujemy
   1/12 co miesiąc") exactly. `totalAmount / numberOfPeriods`, with the
   same final-period rounding-remainder rule `acceptFixedAsset` already
   uses (the last row absorbs whatever the division didn't split
   evenly), rather than reinventing a rounding rule this project
   already settled once.
4. **Percent-of-completion is out, not deferred-with-a-plan.** The
   wall's own note on POC is explicit: *"POC — Percent of Completion...
   dopisek 'Przewaga' niejasny, do wyjaśnienia z ekspertem domenowym"*
   — the source material itself flags this as unresolved and needing a
   domain-expert conversation. Building it now would mean guessing at
   an undefined "Przewaga" concept; this spec builds only the
   unambiguous straight-line case the wall actually specifies.
5. **The reclassification step reuses `SalesInvoiceLineRevenueAccount`
   instead of adding new configuration for "which income account."**
   Checked directly against `sales-invoice-gl-posting.md`: each
   invoice line's originally-credited revenue account is already
   persisted per line, not just implied. `deferRevenueRecognition`
   reads that row to learn the debit side of its reclassification
   entry — the only new tenant configuration this module needs is the
   credit side, `deferredRevenueLiabilityAccountId`, via its own
   `ModuleConfigService` entry (reject-if-unset, the same posture
   `accounts_payable`/`ledger_invoices`/`posting_rules` all
   already use for a required-but-unseeded account).
6. **Early stop recognizes the remainder immediately; it does not
   refund — confirmed by the spec author, 2026-09-25.** The wall names
   "przerwanie harmonogramu" as a variant but doesn't specify its
   accounting treatment. Phase 1 assumes the common case behind the
   wall's own example — a non-refundable annual license or prepaid
   service where the customer keeps what they paid for even if they
   stop using it early, so the remaining RMP balance is simply
   recognized as earned now. A cancellation that requires an actual
   refund is a different, already-served flow
   (`sales.SalesCreditMemo`/`SalesReturn`) — routing a refund through
   this module as well would conflate two different customer outcomes
   behind one command. **Confirmed (2026-09-25)**: the "recognize
   immediately, no refund" default matches how these contracts are
   actually sold — closing the **⚠ NEEDS HUMAN CONFIRMATION** flag the
   maintainer review required be resolved before implementation.
   **Resequenced, maintainer-review round**: this confirmation gated
   Implementation Plan Step 0, before any command, API, or UI work
   began — the initial draft deferred it to the last implementation
   step (after `stop` itself, its API, and its UI were already built
   on the unconfirmed assumption), which the review correctly flagged
   as backwards: an implementer would have had to redo commands/API/UI
   if the confirmed answer differed. See Implementation Plan.
   **Confirmed by the domain expert, 2026-10-16.** The controller,
   by email: for a cancellation without a
   refund and with the services stopped, recognizing the rest of the RMP
   balance on the cancellation date is correct. The earlier confirmation
   of 2026-09-25 was given by the spec author, Mikołaj Przybysz; the
   source material names no business owner of the policy itself, which
   stays unnamed and no longer blocks implementation.
   **The refund case is a different process, and this module does not
   shortcut it** (same email): recognize revenue over time → the
   cancellation stops further accruals → a credit note is issued → the
   credit note reduces the remaining RMP balance. The remainder is **not**
   recognized as revenue, because there will be no further services and so
   no basis for the revenue. For this module: `stopRevenueRecognitionSchedule`
   is the no-refund path only. When a refund is due, the credit note comes
   first; Design decision 14 then freezes the deferral and the accountant
   reduces the remaining balance by hand. Accrual is a manual trigger
   (Design decision 7), so nothing posts between the cancellation and the
   credit note unless someone runs it; a dedicated "hold" command is not
   designed. The "Stop" dialog says this (UI/UX).
7. **No automated scheduler — manual trigger only, Phase 1.** Matches
   this project's own established discipline (knowledge base §2,
   "Phase 1/Phase 2 scope discipline") and Fixed Assets' own identical
   choice for `accrueDepreciation`. Confirmed against two real systems
   (see Literature & Prior Art, Step 3) that this is not a foundational
   requirement: Odoo ships the equivalent capability as a separately
   *enabled* module, not a default; a working accounting system
   functions without it, recognizing deferred amounts via manual
   journal entries in the meantime, exactly as this project's own GL
   core engine already supports from Phase 1.
8. **Each organization needs a deferred-revenue liability account.**
   The default chart template in `2026-09-15-default-chart-of-accounts.md`
   includes `840 Rozliczenia międzyokresowe przychodów` with a CREDIT
   normal balance, mirroring the asset-side account `640`. Provisioning
   depends on whether the chart is empty and whether the importer has
   shipped (Migration & Backward Compatibility).
9. **The RMP liability account is frozen on the deferral, not re-read
   from config — added, maintainer-review round.** Only
   `originalRevenueAccountId` was snapshotted in the initial draft;
   `deferredRevenueLiabilityAccountId` (the credit side of the
   reclassification entry) was being re-read live from
   `ModuleConfigService` by every later `accrueRevenueRecognition`/
   `stopRevenueRecognitionSchedule` call. If a tenant reconfigures
   `deferredRevenueLiabilityAccountId` from account A to B after a
   deferral was created (and already reclassified into A), every
   subsequent recognition entry would debit B instead of A — leaving
   A's balance permanently uncleared and B debited for amounts it was
   never credited for, a real balance-sheet break, not a cosmetic one.
   **Fix**: `RevenueDeferral.deferredRevenueLiabilityAccountId` (new
   field, see Data Model) is read once from `ModuleConfigService` and
   snapshotted at `deferRevenueRecognition` time, exactly like
   `originalRevenueAccountId`. `accrueRevenueRecognition` and
   `stopRevenueRecognitionSchedule` always post against the two
   snapshotted account ids on the parent `RevenueDeferral` — neither
   command reads `ModuleConfigService` at all. A later configuration
   change only affects deferrals created after the change.
10. **Currency basis restricted to bookkeeping (base) currency —
    added, maintainer-review round.** `SalesInvoiceLine` carries its
    own `currencyCode`. At preview and creation, read the scoped sales
    line's exact `totalNetAmount` decimal string and the invoice currency.
    Require the line and invoice codes to match the bookkeeping currency.
    Resolve that code with `resolveCurrency(container, { code, tenantId,
    organizationId })`, then call `createMoney(totalNetAmount, currency)`.
    Use the resolved precision and require `fitsCurrencyPrecision(total)`
    before allocating a schedule. An unavailable scoped currency fails
    closed. Historical accrual, stop and reversal use stored snapshots.
    Checked directly against `sales-invoice-gl-posting.md` (Out of
    scope): *"every invoice this module posts is assumed to be in the
    tenant's own bookkeeping currency for Phase 1"* — the sibling
    module this one reclassifies output from already drew this exact
    line. `deferRevenueRecognition` inherits the same restriction
    rather than silently reinterpreting a foreign-currency amount as
    if it were base-currency, or applying a current FX rate to a
    historical, already-posted reclassification (which would invent
    an FX gain/loss this module has no design for recognizing — see
    Out of scope). **Fix**: `deferRevenueRecognition` reads
    `SalesInvoice.currencyCode` (via the same direct-entityManager
    read already used for `SalesInvoiceLineRevenueAccount`) and
    rejects — **422 `DEFERRED_REVENUE_CURRENCY_UNSUPPORTED`** — unless
    it equals the tenant's base currency (`currencies.Currency.isBase`,
    per Multi-Currency's #6190 own Design decision 8 treatment of base
    currency as a per-tenant given). Multi-currency deferral is
    explicitly out of scope for Phase 1 (see Out of scope) — a narrow,
    correct restriction rather than new FX-handling scope, matching
    the review's own "simplest solution" framing.
11. **Schedule boundary rule: anniversary-month, not calendar-month —
    added, maintainer-review round.** The initial draft's
    `totalAmount / numberOfPeriods` never defined `numberOfPeriods`
    itself, so two different, equally plausible readings of the same
    `serviceStartDate`/`serviceEndDate` pair (calendar-month buckets
    vs. anniversary-month buckets) produce different schedules for the
    same input — not acceptable for a preview-before-commit UI that
    promises the accountant a deterministic result. **Rule chosen**:
    anniversary-month, anchored to `serviceStartDate`, because the
    wall's own worked example ("sprzedaż licencji rocznej") and
    Odoo's own worked example (a 24-month contract from an arbitrary
    purchase date, not aligned to a calendar year) are both
    purchase-date-anchored subscriptions, not calendar-year
    subscriptions — a calendar-month rule would incorrectly split a
    true one-month contract that happens to straddle a calendar-month
    boundary (e.g. Jan 15 – Feb 14) into two rows. Precise definition,
    using a month-add helper `addMonths(date, n)` that adds `n`
    calendar months and clamps to the last day of the resulting month
    when the source day-of-month doesn't exist there (standard
    month-add-with-clamp, e.g. `addMonths(2026-01-31, 1) = 2026-02-28`
    in a non-leap year):
    - `numberOfPeriods` (`N`) = the smallest positive integer such
      that `addMonths(serviceStartDate, N) >= serviceEndDate`.
    - Row `k` (`1 <= k < N`): `periodStartDate = addMonths(serviceStartDate, k-1)`
      (with `addMonths(d, 0) = d`), `periodEndDate =
      addMonths(serviceStartDate, k) - 1 day`.
    - Row `N` (the final row): `periodStartDate =
      addMonths(serviceStartDate, N-1)`, `periodEndDate =
      serviceEndDate` — always clamped to the actual contract end, the
      same place the existing rounding-remainder rule (Design decision
      3) already lives, now extended to dates as well as amounts.
    - Each row's recognition due date and `ledger.postJournalEntry`
      `operationDate` is that row's own `periodEndDate` — this is what
      "due" means for `accrueRevenueRecognition`'s `asOf` filter
      (`periodEndDate <= asOf`, `accruedAt IS NULL`) and what
      determines which `FiscalPeriod`'s lock state governs that row.
    - Compute the first `N - 1` amounts with `divideMoney(total, N,
      { decimalPlaces: currency.decimalPlaces, mode: 'down' })`. Rounding
      toward zero reserves the residual for the final period. Set its
      amount to `subtractMoney(total, sumMoney(currency, priorRows))`;
      a single-period schedule gets the full total. Use `sumMoney` for
      stop's remaining balance. All rows carry the same resolved currency.
    - At the ledger boundary, serialize the exact amounts to its existing
      debit/credit decimal strings. Preview and creation reject a schedule
      with **422** before any writes if the source is off minor-unit precision
      or any required posting is zero, negative, or exceeds the existing
      ledger amount range or four fractional digits. Keep sales fields and
      ledger payloads compatible; never truncate a posting to make it fit.

    Worked examples (all computed by the rule above):

    | Case | `serviceStartDate` | `serviceEndDate` | `N` | Rows |
    |---|---|---|---|---|
    | 12-month contract | 2026-01-01 | 2026-12-31 | 12 | `2026-01-01..01-31`, `02-01..02-28`, … `12-01..12-31` — 12 equal rows |
    | One-month, calendar-straddling | 2026-01-15 | 2026-02-14 | 1 | single row `01-15..02-14`, full amount (matches the existing "one-month service period" Edge Case) |
    | Short, month-boundary-straddling | 2026-01-31 | 2026-02-01 | 1 | `addMonths(01-31,1)=02-28 >= 02-01`, so single row `01-31..02-01`, full amount — a 2-day contract stays one row because it never reaches a full anniversary month |
    | Leap-year boundary | 2028-01-30 | 2028-02-29 | 1 | `addMonths(01-30,1)` clamps to `2028-02-29` (2028 is leap, Feb has 29 days) `>= 02-29`, so single row `01-30..02-29` |
    | PLN rounding remainder (2 decimal places) | `totalAmount = 1000.00`, `N = 12` | | | rows 1–11 = `83.33` each (`= 916.63`), row 12 = `83.37` (absorbs the `0.04` remainder) — sums to exactly `1000.00` |
12. **Concurrency: locked/rechecked claim, shared with `stop` —
    added, maintainer-review round (Blocker).** The initial draft's
    idempotency guarantee ("the second run only selects rows still
    matching `accruedAt IS NULL`") is a plain `SELECT` filter, not a
    concurrency guarantee: two concurrent `/accrue` calls (or an
    `/accrue` racing a `/stop`) can both read the same row with
    `accruedAt IS NULL` before either has written anything, and both
    then post. Checked directly against GL core engine's own schema
    (`2026-08-18-general-ledger-core-engine.md`): the
    `(organization_id, reference_type, reference_id)` index on
    `journal_entry` is a plain (non-unique) supporting index for list
    filters, not a uniqueness constraint — `postJournalEntry` itself
    provides no deduplication for a caller that posts the same logical
    event twice. This module cannot rely on the ledger to catch a
    double-post; it has to prevent one. **Fix, reusing Multi-Currency's
    (#6190) own concurrency-safe shape (Design decision 10 there)**:
    every command that touches a given `RevenueDeferral`'s schedule —
    `accrueRevenueRecognition`, per entry, and
    `stopRevenueRecognitionSchedule`, for its own final step — opens
    a `withAtomicFlush(..., { transaction: true })` phase and, as its
    **first** statement inside that transaction, uses `SELECT ...
    FOR UPDATE` the parent `RevenueDeferral` row by id. This is the one
    lock-acquisition site both commands share, so an `/accrue` call
    processing one entry of a deferral and a `/stop` call finalizing
    the same deferral serialize against each other — the second
    blocks on the row lock exactly as Multi-Currency's own
    "two concurrent `POST /runs` calls" Testing Strategy case already
    established works for that shape of race (#6190, Testing Strategy).
    Inside the lock, before any write: re-`SELECT` the schedule
    entry and re-check `accruedAt IS NULL` (defends against the entry
    having been claimed or voided since the caller's original,
    unlocked due-entry query), and re-check
    `RevenueDeferral.status === 'ACTIVE'` (defends against a `/stop`
    that committed and released the lock between this call's due-entry
    query and its lock acquisition — that entry is reported `skipped`,
    not `failed`, the same three-bucket posture Design decision 1
    already borrows from `accrueDepreciation`). Only then does the
    transaction calls the ledger command, then sets `accruedAt` and
    `journalEntryReferenceId` on the same manager before the outer flush and
    commit.

    **Owned transaction and command lifetime.** Each posting unit opens its
    transaction with `withAtomicFlush(em, phases, { transaction: true })` from
    `packages/shared/src/lib/commands/flush.ts`. Inside the phase, obtain the
    exact token with `getTransactionLifetime(em)` from
    `packages/shared/src/lib/commands/transaction-lifetime.ts`. Abort before
    calling the ledger if the token is missing. Pass both values explicitly
    on the nested call:

    ```ts
    await commandBus.execute(commandId, {
      input,
      ctx: { ...ledgerCtx, transactionalEm: em, transactionLifetime },
    })
    ```

    `ledgerCtx` carries the authorized tenant, organization and actor scope.
    Validate the outer command's input through its own mutation guard. The
    nested command bus checks the ledger input in its separate scoped context.

    This applies to `ledger.postJournalEntry` from `deferRevenueRecognition`,
    `accrueRevenueRecognition` and `stopRevenueRecognitionSchedule`, and
    to `ledger.reverseJournalEntry` from `cancelRevenueDeferral`. The outer
    helper owns lifetime completion after its actual commit or rollback.
    `CommandBus.execute` writes its action log inside the transaction and
    schedules after-execute interceptors, cache invalidation and buffered CRUD
    effects for commit. Rollback discards those effects and the audit row.
    The EntityManager alone makes ledger data writes atomic with their markers
    but leaves the bus on its ordinary immediate completion path. See
    `CommandRuntimeContext.transactionLifetime` and `BACKWARD_COMPATIBILITY.md`.

    **Ledger implementation prerequisite.** PR #9860 (`fdc0bb3d77`) shipped
    `withPostingTransaction`, which reuses the supplied manager, and the
    caller-owned event contract. The two ledger handlers also need an additive
    ambient-execution adapter for this design: inside `withPostingTransaction`,
    each calls `ctx.beforeTransactionalWrite(em, input)` with its final,
    validated input and the supplied manager before reading or writing posting
    records, including the original journal in the reversal path.
    The current command bus requires that check for the owned lifetime. Keep
    ordinary and existing composed consumers on their current paths when no
    lifetime is supplied. Implementation step 3 proves this prerequisite before
    using the two handlers from `deferred_revenue`.

    The ledger commands suppress `ledger.journal_entry.posted` for composed
    calls. The deferral command is the sole publisher for each committed
    posting or reversal, using the existing ledger event contract after the
    outer transaction commits. The nested bus's commit-only completion and this
    event both follow the real commit. Phase 1 declares no events of its own.

    With the propagation explicit, the finding's required
    transaction/recovery boundary holds: a crash between the ledger
    post and the marker write is a crash *before the outer commit*, so
    the whole transaction — ledger entry included — never lands; a
    retry reprocesses the entry cleanly from `accruedAt IS NULL`, with
    no double-post and no orphaned half-accrued row. Because that is a
    property of the *composed* path rather than of the ledger command
    in isolation, it is verified through the composed command path, not
    by unit-testing `postJournalEntry` alone (Testing Strategy
    #3/#4). Per-entry locking (not one lock held across an
    entire `/accrue` run) preserves Fixed Assets' own reason for
    per-entry transactions in the first place — one entry's failure
    must not roll back or block already-processed entries in the same
    run (Design decision 1). See Testing Strategy for the two-contender
    and crash-after-post retry tests this finding explicitly requires.
13. **`stop`'s period preflight and atomic final step — added,
    maintainer-review round.** The initial draft's `stop` command ran
    catch-up (each entry individually committed, per Design decision
    1) and only then attempted a final posting for the remaining
    balance — so a locked `FiscalPeriod` covering `stopDate` would only
    be discovered *after* real, already-committed catch-up entries
    existed, with no way to undo them (they are individually committed,
    per-entry transactions, not part of one all-or-nothing `stop`
    transaction). This is exactly the failure mode Fixed Assets'
    `disposeAsset` (`2026-09-06-fixed-assets.md:1226-1233`) already
    solved once, for the structurally identical disposal-period
    problem, by checking the *final* period's lock **before** running
    any catch-up: *"First rejects if the FiscalPeriod covering
    disposalDate itself is locked — checked before anything is posted,
    so a locked disposal period can never be discovered only after the
    catch-up step below has already posted real, individually-committed
    journal entries."* **Fix**: `stopRevenueRecognitionSchedule`
    copies this exact step order, not only `disposeAsset`'s per-entry
    mechanics (the gap the review specifically flagged): (1) reject
    **409 `FISCAL_PERIOD_LOCKED`** if the `FiscalPeriod` covering
    `stopDate` is locked, before touching anything; (2) run
    `accrueRevenueRecognition`'s own due-entry logic scoped to this one
    deferral, up to `stopDate` — reusing the exact locking/claim
    mechanism from Design decision 12 (so a concurrent `/accrue` call
    on the same deferral is excluded automatically, satisfying the
    finding's "shared exclusion against concurrent accrual"); a locked
    period *among the catch-up entries themselves* (as opposed to the
    `stopDate` period, already cleared in step 1) is skipped and
    reported, not silently absorbed, matching `disposeAsset`'s own
    distinction between the two; (3) **then**, in one final
    `withAtomicFlush` transaction with its own lifetime that re-acquires the same
    `SELECT ... FOR UPDATE` lock on `RevenueDeferral` (Design decision
    12) held across catch-up's last entry: post the final recognition
    `JournalEntry` for the remaining schedule balance, delete the
    now-fully-superseded unaccrued `RevenueRecognitionScheduleEntry`
    rows, and set `status = 'STOPPED'`/`stoppedAt` — all three writes
    in that one transaction, so a failure in the final posting rolls
    back the deletes and the status change together and **never voids
    a row whose liability was not actually recognized** (the finding's
    explicit requirement). The `200` response's
    `remainingScheduleEntriesVoided` count is only ever emitted once
    that transaction has actually committed. A partial catch-up
    failure (an unexpected error on one entry, not a lock skip) is
    reported in the `catchUpFailed` count of the **409
    `STOP_CATCH_UP_INCOMPLETE`** body (see the gating rule below) and
    the whole `stop` call is safely retryable — re-calling `/stop` with the
    same `stopDate` re-runs the same idempotent catch-up claim logic
    and then re-attempts the final step, which is itself guarded by the
    existing `409` "already `STOPPED`/`COMPLETED`" check.

    **Gating rule (added, 2026-10-15 review round; extended 2026-11-18).**
    Step 3 runs only when step 2 finished with `catchUpFailed = 0`
    **and** `catchUpSkipped = 0` **and** `blockedByCorrection = 0` (the
    last term is added by the correction-hold paragraph below). The first
    version let step 3 run after a skipped row: its "remaining schedule
    balance" then included the skipped row's amount, which moved it into
    the `stopDate` period — exactly the silent absorption step 2 says it
    avoids. When any of these counts is non-zero the call does not run
    step 3: the deferral stays `ACTIVE`, no row is voided, and the
    response is **409 `STOP_CATCH_UP_INCOMPLETE`**, carrying the
    catch-up counts (including `blockedByCorrection`) and the period of
    each skipped and each correction-held row, so the caller can unlock
    the period or fix the failure and retry `/stop` with the same
    `stopDate`.
    Catch-up entries that did post stay posted (each was individually
    committed, Design decision 1) and are not posted again on the retry.
    A successful `stop` therefore always carries a
    `finalRecognitionJournalEntryId`.

    **Correction holds block finalization too — corrected 2026-11-18
    (review round, Major).** The gate above named only `catchUpFailed`
    and `catchUpSkipped`, but Design decision 14's fourth catch-up
    outcome — `blockedByCorrection` (a row held because a credit memo or
    return now matches the deferral) — leaves its amount unremoved
    exactly like a skipped row does. Left out of the gate, step 3 still
    satisfied `catchUpFailed = 0 && catchUpSkipped = 0` and recognized
    the *entire* remaining stale balance in one final entry, which is
    the single largest posting the module can make. The gate is
    therefore `catchUpFailed = 0` **and** `catchUpSkipped = 0` **and**
    `blockedByCorrection = 0`; a non-zero correction count produces the
    same **409 `STOP_CATCH_UP_INCOMPLETE`** body, now carrying the
    correction count and each held row's period, with the deferral left
    `ACTIVE`, `correctionDetectedAt` set, and no row voided.

    The preflight alone cannot carry this guarantee, because a
    correction can commit between the preflight and catch-up, or between
    catch-up and the final step. **Step 3's final transaction therefore
    re-checks before it posts**, as its last reads before the
    `ledger.postJournalEntry` call (all inside the `RevenueDeferral` row
    lock it already holds, Design decision 12): (a) the persistent
    `correctionDetectedAt` flag, and (b) the Design decision 14 match
    queries themselves (`SalesCreditMemo.invoice_id`,
    `SalesCreditMemoLine`/`SalesReturnLine.order_line_id`). Either hit
    aborts step 3 — the transaction rolls back the deletes and the
    status change, `correctionDetectedAt` is set, and the response is
    again **409 `STOP_CATCH_UP_INCOMPLETE`**.

    **Ordering/coordination policy for concurrent correction creation.**
    The row lock serializes deferral writers. Sales writes use a separate
    transaction. Sales declares created, updated and deleted events for both
    `sales.credit_memo` and `sales.return` in `sales/events.ts`. For example,
    `sales/commands/returns.ts` emits return CRUD effects after its transaction.
    These notifications provide no before-commit coordination with posting.
    Phase 1 reads sales corrections at preflight, per entry and at stop's
    final under-lock check.

    A matching correction can commit after the last guard read and before
    posting commits. Stop can then recognize the stale remaining balance,
    remove the pending rows and commit `STOPPED`. An ordinary accrual
    posting the last row can likewise commit `COMPLETED`. In either case
    `correctionDetectedAt` can stay null. Subsequent accrual has no pending
    row to check, and stop rejects the terminal state. The accountant must
    compare sales corrections against the related invoice, deferral and
    posted ledger entries, including terminal deferrals without a flag, and
    manually post any necessary ledger adjustment. Phase 1 leaves the
    terminal deferral in place.
14. **Phase 1 guard against a correction/credit-memo on an
    already-deferred line — added, maintainer-review round; match key
    and coverage corrected in the 2026-10-15 review round.** The initial
    draft named this gap in Risks but designed nothing against it,
    leaving `accrueRevenueRecognition` free to keep recognizing the
    original `totalAmount` even after the underlying sale was reduced
    elsewhere — a real, silent overstatement of revenue. A full
    reconciliation (adjusting the remaining schedule to match a partial
    credit) is out of scope for Phase 1: there is no signal for the
    correct treatment in the source material, and `sales` and
    `ledger_invoices` are soft, read-only dependencies. Phase 1 uses the guard reads
    and accepts the terminal race described in Design decision 13.

    **The match key.** The first version of this decision read "any
    `SalesCreditMemo`/`SalesReturn` row referencing this deferral's
    `invoiceLineId`". Checked against `sales`' entities (develop,
    2026-10-13), **no row references `SalesInvoiceLine.id`**:
    `SalesCreditMemo` links to the invoice header (`invoice_id`,
    nullable) and the order (`order_id`, nullable);
    `SalesCreditMemoLine` links to `order_line_id` (nullable);
    `SalesReturn` links only to the order, and `SalesReturnLine` to
    `order_line_id`; `SalesInvoiceLine.order_line_id` is itself
    nullable. A guard keyed on `invoiceLineId` would have compiled and
    never matched, and the touchpoint table treated "no match" as "no
    correction exists". The key is therefore: a correction **exists**
    for a deferral when, in the same organization and tenant and not
    soft-deleted, (a) a `SalesCreditMemo` has `invoice_id` equal to
    `RevenueDeferral.invoiceId` — header-level and deliberately
    conservative, so a credit memo against another line of the same
    invoice also matches and a human reconciles it — **or** (b) a
    `SalesCreditMemoLine` or a `SalesReturnLine` has an `order_line_id`
    equal to the deferred `SalesInvoiceLine.order_line_id`, when that
    value is not null. What stays uncovered is stated, not hidden: a
    return for an invoice line whose `order_line_id` is null, and a
    credit memo with neither an `invoice_id` nor a line-level
    `order_line_id`, are invisible to this guard. It narrows the risk;
    it does not close it (see Risks & Impact Review).

    **Coverage: every command that could post a stale amount.**
    - `deferRevenueRecognition` rejects **422
      `DEFERRED_REVENUE_CORRECTION_EXISTS`** when a correction already
      exists, since a deferral must not be created on a line whose
      amount is already in doubt.
    - `accrueRevenueRecognition` runs the check inside the same locked
      transaction Design decision 12 already opens per schedule entry
      (after the `accruedAt IS NULL` and `status === 'ACTIVE'`
      re-checks, before posting). On a match the entry is **not**
      posted and is reported in `blockedByCorrection`.
    - `stopRevenueRecognitionSchedule` runs the same check in its
      preflight, before step 1 and before any catch-up posting, and
      rejects **409 `DEFERRED_REVENUE_CORRECTION_EXISTS`**. Without
      this, step 3 would recognize the whole remaining balance — a
      stale amount — in a single entry, bypassing the guard on the one
      path that posts the largest amount. **Corrected 2026-11-18
      (review round, Major):** a preflight that runs before *any*
      posting cannot cover a correction that lands afterwards, so the
      guard is also re-run, together with the persistent
      `correctionDetectedAt` flag, inside step 3's final transaction as
      its last reads before posting (Design decision 13, "Correction
      holds block finalization too"). A hit there rolls the final step
      back and returns 409 `STOP_CATCH_UP_INCOMPLETE`, not
      `DEFERRED_REVENUE_CORRECTION_EXISTS`, because catch-up has
      already run and its per-entry commits stay posted.

    **Correction read unavailable.** A scheduled post can proceed when the
    registered sales capability successfully reports no match. A known,
    intentionally disabled `sales` module follows the optional-module behavior
    in Architecture. When `sales` is registered, missing or incompatible
    metadata/schema, an unavailable source lookup, and query failures mean
    the check failed. Abort the current posting transaction and report the
    error at the command boundary after rollback. `defer` and `stop` preflight
    or finalization return **503 `DEFERRED_REVENUE_CORRECTION_CHECK_UNAVAILABLE`**.
    An affected catch-up or accrual row counts as `failed`. The stop catch-up
    gate returns its existing `409 STOP_CATCH_UP_INCOMPLETE` on such a row.
    A failure in finalization leaves prior catch-up commits intact and the
    remaining schedule active. Only an observed correction sets
    `correctionDetectedAt` or contributes to `blockedByCorrection`.

    **The blocked state is recorded, not noted.** The first version said
    the deferral stays `ACTIVE` "with a note that it needs manual
    review", but the Data Model had no field for it. `RevenueDeferral`
    now carries `correctionDetectedAt` (`timestamptz`, nullable), set
    once, idempotently, the first time the guard blocks any of the
    three commands for that deferral and never cleared in Phase 1. The
    detail route returns it and the UI shows an `Alert` (UI/UX).
    **Consequence, stated plainly:** a deferral with a detected
    correction can neither accrue further nor be stopped. True
    reconciliation — a command that adjusts the remaining schedule or
    lets an accountant release the hold — is Phase 2 (Out of scope).
    Until then an accountant posts the correction in the ledger by hand
    and the frozen deferral stays visible with its flag. **Confirmed by the domain expert,
    2026-10-16** (the controller, by email):
    freezing until the accountant decides is right. The accountant
    corrects by hand because a correction is a new document; and when the
    correction also affects the remaining schedule, the accountant
    corrects the schedule as well. Freezing is the conservative choice
    (no revenue is recognized on a stale amount); a release or adjust
    command stays Phase 2 (Out of scope). **Prior art checked 2026-10-15:** ERPNext and Odoo, as
    documented, neither freeze nor adjust a schedule when a credit note
    is issued and leave the reconciliation to the accountant (Literature &
    Prior Art, Step 3). **Reference law adopted 2026-10-15 (the spec author decided Polish law
    is the reference; these are the sources this spec relies on).**
    Accounting Act (UoR): art. 6 ust. 1 — revenue is booked in the
    period it was earned, whenever it is paid (**Confirmed**, see
    Literature & Prior Art). Art. 54 — an event learned of after the
    balance-sheet date: before the statements are approved, the
    statements are changed and the entries go to the books of the year
    concerned (ust. 1); after approval, to the books of the year in
    which the information was received (ust. 2); an error of earlier
    years that makes the earlier statements non-compliant goes to
    equity as "zysk (strata) z lat ubiegłych" (ust. 3). **Art. 54 —
    Confirmed** (paraphrase from two legal-text sites,
    standardyprawa.pl and lexlege.pl; not checked against ISAP).
    **Art. 20 ust. 1 and the practice for a closed month — Unverified
    against the statute**: taken from a secondary article
    (poradnikprzedsiebiorcy.pl), which says a correction belongs to
    the period of the original revenue and, if that month's books are
    closed, is booked in the month the correction is issued, and which
    notes the Act does not say so expressly for a monthly close.
    **Consequence:** by law the correction belongs to the period the
    revenue relates to or, once that year's statements are approved,
    to the current year; which applies depends on the statement stage,
    which this module does not model. The module therefore cannot book
    the correction itself, and freezing the schedule and leaving the
    booking to the accountant stays. Kieso (17th ed., Ch. 18, US GAAP,
    pp. 18-19–18-20 and 18-32–18-33) is comparison only: it books a
    return or price change in the period it occurs and does not
    rewrite revenue already recognized; where that differs from the
    Polish rule, the Polish rule governs. Tax treatment (CIT/PIT book
    a correction in the period it is issued — art. 12 ust. 3j–3m CIT,
    art. 14 ust. 1m–1p PIT, per the same secondary article,
    **Unverified**) is separate and out of scope. Nothing in this decision
    remains open.
15. **Posting dates, `stop` validation and the `COMPLETED` transition —
    added, 2026-10-15 review round.** The schedule rows were fully
    defined (Design decision 11); these were not.
    - **Reclassification entry (`deferRevenueRecognition`).** Its
      `operationDate` is the invoice's `issueDate` — the date
      `ledger_invoices` used for the original revenue posting
      (`operationDate: invoice.issueDate`), and the date on which Odoo
      books its own reclassification (see Literature & Prior Art, Step
      3) — so the amount moves out of income in the period that booked
      it. **Locked or missing period — revised 2026-10-15: the accountant
      decides, not the module.** The reclassification is dated
      `issueDate` by default. If the `FiscalPeriod` covering
      `issueDate` is locked, or none covers it, the call rejects **409
      `FISCAL_PERIOD_LOCKED`** and writes nothing; the error names the
      two ways out. (a) The accountant unlocks the period
      (`ledger.periods.manage`) and repeats the call. (b) The call is
      repeated with `reclassificationDate: 'CURRENT_DATE'`, which
      dates the entry on the day the command runs as a correcting
      entry in the current period (**409 `FISCAL_PERIOD_LOCKED`**
      again if today's period is locked or missing too). Which is
      right is not for the module to decide: under the Accounting Act
      (art. 6 ust. 1, art. 54; Design decision 14) a correction
      belongs to the period it relates to, or to the current year once
      that year's statements are approved, and the module does not
      know the statement stage. Under (b) the original revenue stays
      in the closed period and the current period's income shows a
      negative movement for that amount; the entry's `description`
      states that it reclassifies an invoice of an earlier period. The
      `201` response returns `reclassificationDated: 'INVOICE_DATE' |
      'CURRENT_DATE'`, and the UI shows the two choices in an `Alert`
      with a confirm action. This replaces the first version of this
      round, which fell back to the current date automatically.
      **Confirmed by the domain expert, 2026-10-16** (the controller,
      by email): the accountant decides. In
      the year, (a) correct the revenue and spread it evenly across the
      periods, or (b) correct in an open period, with the part that
      belongs to a future year booked as RMP in that year. After the year
      end it depends on the statement stage: statements not yet approved
      → (a); approved → (b) in the open period of the new year, or
      additionally (c) a correction through prior years' result,
      **only for material errors** (immaterial ones go to the current
      result). All of it is the accountant's manual decision. The two
      choices the module offers map to (a) (unlock and repeat) and (b)
      (`reclassificationDate: 'CURRENT_DATE'`); (c) happens outside the
      module, and the `Alert` mentions it. This is consistent with the
      art. 54 reading above (ust. 3: an earlier-year error goes to
      equity); the materiality distinction is the expert's statement, not
      checked against the statute.
    - **Final recognition entry (`stop`, step 3).** Its `operationDate`
      is `stopDate`; that period's lock was already checked in step 1.
    - **`stopDate` validation.** `serviceStartDate <= stopDate <
      serviceEndDate`, otherwise **400**. `stopDate` may not be earlier
      than the `periodEndDate` of the last already-accrued row,
      otherwise **409 `STOP_DATE_BEFORE_LAST_ACCRUAL`**; the final entry
      would otherwise be dated before recognition that has already
      posted.
    - **`status` transitions.** `ACTIVE` is the only initial state.
      `COMPLETED` is set by `accrueRevenueRecognition`, inside the same
      locked transaction as the post of the last schedule row (when no
      row with `accruedAt IS NULL` remains after it). `STOPPED` is set
      by `stop`'s step 3. Nothing else changes `status`.
16. **`cancelRevenueDeferral` — recovery for an erroneous deferral
    before its first accrual — added, 2026-10-15 review round.** The
    first version added `RevenueDeferral.deletedAt` and listed
    "restoration after an erroneous pre-accrual deferral" in the
    integration matrix, but defined no command, no ACL feature and no
    link to the reclassification entry, so recovery was two manual steps
    that could drift apart. The plain unique index on `invoiceLineId`
    also still counted soft-deleted rows, so a cancelled line could
    never be deferred again. Design: a command `cancelRevenueDeferral`
    (route `POST /api/deferred_revenue/deferrals/:id/cancel`, feature
    `deferred_revenue.deferrals.manage`, the same optimistic-lock header
    as `stop`). In one `withAtomicFlush` transaction, first taking Design
    decision 12's `SELECT ... FOR UPDATE` on the `RevenueDeferral` row,
    it re-checks `status === 'ACTIVE'` and that **no** schedule row has
    `accruedAt IS NOT NULL`; calls `ledger.reverseJournalEntry` on
    `reclassificationJournalEntryReferenceId` (joining the transaction;
    the reversal's `operationDate` is the cancel date, which #5663
    requires to be on or after the reclassification's date); deletes the
    unaccrued schedule rows; and sets `deletedAt`. The unique index
    becomes partial (`WHERE deleted_at IS NULL`, Data Model → Migration),
    so the line can be deferred again. After the first accrual no
    recovery is defined, as before, and is still named as a gap
    (Migration & Backward Compatibility). **Decided
    2026-10-15 by the spec author**; the alternative — dropping
    `deletedAt` and declaring pre-accrual recovery out of scope for
    Phase 1 — was rejected.

## Architecture

### `deferred_revenue` (Core)

- `data/entities.ts` — `RevenueDeferral` (header, one per deferred
  invoice line), `RevenueRecognitionScheduleEntry` (one row per period,
  see Data Model).
- `commands/deferRevenueRecognition.ts`, `commands/
  accrueRevenueRecognition.ts`, `commands/
  stopRevenueRecognitionSchedule.ts`, `commands/
  cancelRevenueDeferral.ts`.
- `lib/moduleConfig.ts` — registers `deferredRevenueLiabilityAccountId`.
- `AGENTS.md` — MUST NOT touch `SalesInvoiceLine`/`SalesInvoice` amount
  fields (the deferral is a GL-only reclassification, the invoice's own
  totals never change); MUST reject rather than default when
  `deferredRevenueLiabilityAccountId` is unset; MUST check the covering
  `FiscalPeriod` lock before every post, same as `accrueDepreciation`;
  MUST run the correction guard (Design decision 14) before any post
  in `defer`, `accrue` and `stop`.
- **Depends on**: `ledger` (hard — posts `JournalEntry`), `sales` and
  `ledger_invoices` (soft). The deferral module owns the optional
  read adapter and uses IDs and scoped reads, without cross-module ORM relations.

### Access Control

Feature list, following GL core engine's own `{ id, title, module,
dependsOn }` shape (`2026-08-18-general-ledger-core-engine.md`,
Access Control) — **added, maintainer-review round** (the initial
draft named no features at all):

```
{ id: 'deferred_revenue.deferrals.view', title: 'View revenue deferrals and schedules', module: 'deferred_revenue' },
{ id: 'deferred_revenue.deferrals.manage', title: 'Create, stop and cancel revenue deferrals', module: 'deferred_revenue', dependsOn: ['deferred_revenue.deferrals.view'] },
{ id: 'deferred_revenue.accrue', title: 'Run revenue recognition accrual', module: 'deferred_revenue', dependsOn: ['deferred_revenue.deferrals.view'] },
```

`deferRevenueRecognition`, `stopRevenueRecognitionSchedule` and
`cancelRevenueDeferral` require `deferred_revenue.deferrals.manage`; `accrueRevenueRecognition`
requires `deferred_revenue.accrue` (separated from `.manage` because,
matching `accrueDepreciation`'s own precedent, accrual is typically run
by a different operational role than the one deciding what to defer or
stop). Reading saved deferrals and schedules requires
`deferred_revenue.deferrals.view`. Preview also requires that feature.
Both preview and create read a source invoice line, so each also requires
`sales.invoices.manage`, the feature used by `GET /api/sales/invoices`.
Both features for the requested operation must be granted in the caller's
scope before looking up the line. Resolve the line and its parent invoice
using the invoice read route's visibility rules, including tenant, organization
and the parent's soft-delete filter. A missing, deleted or out-of-scope
source returns the same 404 before any invoice-specific validation or calculation.

Every route file exports `openApi` (via `buildModuleCrudOpenApi` for the two
`makeCrudRoute` list/detail routes, plus a hand-written schema for the
four custom command routes and the `preview` read route — **added,
spec-checklist pass, 2026-09-21**, matching the per-route requirement
every sibling spec's own compliance matrix checks) and a `metadata`
export naming the per-method `requireAuth`/`requireFeatures` pair above
(never a top-level `export const requireAuth`). The four custom write
routes (`deferRevenueRecognition`, `accrueRevenueRecognition`,
`stopRevenueRecognitionSchedule`, `cancelRevenueDeferral`) go through the mutation guard
registry — mapped to `update` (accrue, stop and cancel act on existing state)
and `create` (`deferRevenueRecognition` originates a new
`RevenueDeferral`) respectively, the same mapping convention Fixed
Assets' own non-CRUD action routes use.

### Cross-module touchpoints

**New subsection, added spec-checklist pass, 2026-09-21** — every
sibling spec's own compliance matrix explicitly names each
cross-module touchpoint's mechanism, owning module, and module-absent
behavior; this spec's Architecture bullet named the mechanism but never
the last part.

| Touchpoint | Mechanism | Owner | Module-absent behavior |
|---|---|---|---|
| `sales.SalesInvoiceLine` and its parent `SalesInvoice` | Read through the deferral module's optional source adapter, with the permission and visibility checks above | `deferred_revenue` | With `sales` disabled, the adapter makes no invoice query. The authorized preview/create source lookup returns its usual 404 when the line is unavailable |
| `ledger_invoices.SalesInvoiceLineRevenueAccount` | Scoped lookup after the posting module registration is confirmed | `deferred_revenue` | With posting disabled, preview/create return the same 404 as a line without a posting record, without querying the absent module. A registered module with a broken lookup returns the standard scoped API error path |
| `sales.SalesCreditMemo`, `SalesCreditMemoLine`, `SalesReturnLine` and `SalesInvoiceLine.order_line_id` | The correction adapter reads the scoped match keys from Design decision 14 on the supplied manager | `deferred_revenue` | When `sales` is intentionally disabled, skip peer queries and retain existing correction holds. A registered peer must provide a successful correction read before posting. Unavailable schema or a failed read blocks the posting unit (Design decision 14) |
| `ledger.postJournalEntry` / `ledger.reverseJournalEntry` | Nested `commandBus.execute` with the outer `transactionalEm` and its owned `transactionLifetime`. The composing caller emits `ledger.journal_entry.posted` after commit (Design decision 12) | `ledger` owns the command and event contracts. `deferred_revenue` owns composition | Hard `requires` on `ledger` |

Before any optional ORM read, the adapter checks the active registry via
`getModules()` (`@open-mercato/shared/lib/modules/registry`). Only confirmed
absence of the relevant module takes its disabled path. If registration is
present, check that the required ORM metadata is registered before constructing
queries. Use `findWithDecryption` / `findOneWithDecryption` for scoped entity
reads. Missing metadata, a missing PostgreSQL relation or column, and other
read errors are failures. Propagate them out of the posting transaction and
report them after rollback. A successful scoped query with no matching row is
an ordinary empty result.

### Tenant & Organization Scoping

Every entity carries `organizationId`/`tenantId` (Data Model) and every
command/query filters by both — no exception. The two soft-dependency
cross-module reads (`SalesInvoiceLineRevenueAccount`,
`SalesInvoice.currencyCode`, and, per Design decision 14,
`SalesCreditMemo`/`SalesReturn`) are scoped by the same
`organizationId`/`tenantId` pair as the calling command's own entity
manager context, never a separate or trusted-by-default lookup — the
same posture Cash & Bank Management already established for reading
`SalesInvoice` across the module boundary.

### Sibling spec dependencies (no patch still needed)

**Corrected 2026-11-18 (review round, Medium).** The earlier
instruction here — "add the `840` `LedgerAccountType` row to
`2026-09-15-default-chart-of-accounts.md`" — is already satisfied
upstream: that spec landed with `840`
(`2026-09-15-default-chart-of-accounts.md:503-511`, merged as
`592356afda`, PR #6137). There is **no remaining patch to a sibling
spec**, only pinned dependencies:

- `2026-09-15-default-chart-of-accounts.md` (on `main`) specifies account
  `840` in the opt-in template. The importer implementation is tracked in
  PR #6439 and is a prerequisite for the empty-chart import option.
  Manual provisioning is available independently (Migration & Backward
  Compatibility, "Account `840` provisioning").
- The ledger contract — `ledger.postJournalEntry`/`reverseJournalEntry`
  with `withPostingTransaction` and post-commit event emission — shipped
  in PR #9860 at `fdc0bb3d77` and is documented in
  `2026-08-18-general-ledger-core-engine.md` (Design decision 12).

## Data Model

### `deferred_revenue.RevenueDeferral`

| Field | Type | Notes |
|---|---|---|
| `id` | `uuid` | PK |
| `organizationId` / `tenantId` | `uuid` | scope |
| `invoiceLineId` | `uuid` (FK-id, no ORM relation, unique among non-deleted rows) | the `sales.SalesInvoiceLine` this deferral covers — one active deferral per line; a cancelled deferral (Design decision 16) frees the line (partial unique index, see Migration) |
| `invoiceId` | `uuid` (FK-id) | denormalized for list/filter queries, matching `AssetDisposal`'s own convenience-FK precedent |
| `originalRevenueAccountId` | `uuid` (FK-id → `ledger.LedgerAccount`) | snapshot, read once from `SalesInvoiceLineRevenueAccount` at deferral time |
| `deferredRevenueLiabilityAccountId` | `uuid` (FK-id → `ledger.LedgerAccount`) | **added, maintainer-review round** (Design decision 9) — snapshot, read once from `ModuleConfigService` at deferral time; `accrueRevenueRecognition`/`stopRevenueRecognitionSchedule` always post against this field, never a live config read |
| `totalAmount` | embedded `MoneyColumns`, prefix `total_` | Exact sales line net amount, bookkeeping currency code and its decimal places at creation. The header's display `currencyCode` is derived from this snapshot. |
| `serviceStartDate` / `serviceEndDate` | `date` | the period the amount actually covers |
| `reclassificationJournalEntryReferenceId` | `uuid` (FK-id) | the entry that moved the amount from income to RMP |
| `status` | `'ACTIVE' \| 'STOPPED' \| 'COMPLETED'` | `ACTIVE` initially; `COMPLETED` set by `accrueRevenueRecognition` when it posts the last row; `STOPPED` set by `stopRevenueRecognitionSchedule` (Design decision 15) |
| `stoppedAt` | `date`, nullable | set by `stopRevenueRecognitionSchedule` |
| `correctionDetectedAt` | `timestamptz`, nullable | **added, 2026-10-15 review round** (Design decision 14) — set once, idempotently, the first time the correction guard blocks `accrue` or `stop` for this deferral; never cleared in Phase 1 (clearing is the Phase 2 reconciliation) |
| `createdAt` | `timestamptz` | |
| `updatedAt` | `timestamptz` | **added, maintainer-review round** — backs the default-ON optimistic lock on `status`/`stoppedAt` (see API Contracts, `POST .../stop`), matching every other mutable entity in the financial-module family (e.g. `FiscalPeriod.updatedAt`) |
| `deletedAt` | `timestamptz`, nullable | **added, spec-checklist pass, 2026-09-21; owned by `cancelRevenueDeferral` since the 2026-10-15 review round** (Design decision 16) — soft delete, mirroring `FixedAsset.deletedAt`'s shape. Set only by `cancelRevenueDeferral`, which is allowed only while no schedule row has `accruedAt IS NOT NULL` and reverses the reclassification entry in the same transaction |

### `deferred_revenue.RevenueRecognitionScheduleEntry`

One row per period per deferral, generated in full by
`deferRevenueRecognition` — never computed on read, the same posture
`DepreciationScheduleEntry` already established. Row boundaries follow
the anniversary-month rule in Design decision 11 (**precise definition
added, maintainer-review round** — the initial draft left
`numberOfPeriods` undefined). **No `deletedAt` on this entity —
confirmed correct, spec-checklist pass, 2026-09-21**: checked directly
against `DepreciationScheduleEntry`, which also has no `deletedAt` and
is genuinely hard-`DELETE`d while `accruedAt IS NULL` ("rows with
`accruedAt IS NULL` may be deleted and regenerated only while the asset
is still `ACTIVE` and unposted... never after `accruedAt` is set" —
`2026-09-06-fixed-assets.md`, Architecture). This spec's own unaccrued-row
deletion (below) already matches that precedent exactly; a soft-delete
column here would be a deviation from, not an application of, the
pattern this spec explicitly copies "by shape" (Design decision 1).

| Field | Type | Notes |
|---|---|---|
| `id` | `uuid` | PK |
| `deferralId` | `uuid` (FK-id) | parent `RevenueDeferral` |
| `periodStartDate` / `periodEndDate` | `date` | per Design decision 11; `periodEndDate` is also the row's recognition due date and its `ledger.postJournalEntry` `operationDate` |
| `plannedAmount` | embedded `MoneyColumns`, prefix `planned_` | Each row stores its exact amount, currency code and decimal places at write time. |
| `accruedAt` | `timestamptz`, nullable | null until posted |
| `journalEntryReferenceId` | `uuid` (FK-id), nullable | set atomically with `accruedAt` |

An unaccrued row (`accruedAt IS NULL`) may be deleted only by
`stopRevenueRecognitionSchedule`, and only after that command's own
catch-up step has run, or by `cancelRevenueDeferral` (Design decision
16, before any row is accrued) — never edited in place, matching `JournalEntry`'s
append-only posture once a row is accrued.

### Migration (`migrations/`)

**New subsection, added spec-checklist pass, 2026-09-21** — the initial
draft named no indexes at all, despite claiming to mirror a command
(`accrueDepreciation`) whose own spec names one for the identical query
shape.

Standard MikroORM-generated tables for the two entities above. Supporting
indexes: `(organization_id, deferral_id, accrued_at)` on
`revenue_recognition_schedule_entry` — mirrors Fixed Assets'
`(organization_id, asset_id, accrued_at)` on `depreciation_schedule_entry`
exactly, backing both the per-deferral schedule view (`GET
.../deferrals/:id`) and `accrueRevenueRecognition`'s "find due,
unposted entries" query (`WHERE accrued_at IS NULL AND period_end_date
<= :asOf`); `(organization_id, invoice_line_id)` on `revenue_deferral`
(unique, partial: `WHERE deleted_at IS NULL`, so a cancelled deferral frees its line — Design decision 16) backs the "one deferral per line" rejection (`POST
.../deferrals`, 400); `(organization_id, status)` on `revenue_deferral`
backs `GET .../deferrals`'s `status` filter.

`accrueRevenueRecognition`'s due-row scan pages in batches of **500**,
matching Fixed Assets' own named batch size for the identical query
shape exactly (`2026-09-06-fixed-assets.md`, Migration: "the due-entry
scan pages in batches of 500... a request timeout mid-run is not
designed around... within the request/command; a background-worker
migration ... is a documented future option") — see Risks & Impact
Review for the same request-timeout/background-worker-threshold
discussion, now added here for the identical reason.

## API Contracts

Serialize each amount returned by preview, create, list and detail with
`serializeMoney`: `{ amount: string, currencyCode: string }`. The decimal
string preserves the exact value. For example, a PLN preview row carries
`"plannedAmount": {"amount":"83.33","currencyCode":"PLN"}`. Persisted
responses start with `moneyFromColumns` for the individual field. The UI
consumes the returned money object. Client requests supply identifiers and
dates; the server obtains the amount and precision from the scoped source.

### `GET /api/deferred_revenue/deferrals/preview`

**Added, maintainer-review round** (the initial draft's UI/UX promised
a preview-before-commit schedule with no backing read contract).

- **Query**: `{ invoiceLineId, serviceStartDate, serviceEndDate }`.
- **Access** requires both `deferred_revenue.deferrals.view` and `sales.invoices.manage`. An unauthenticated request receives **401**. A caller missing either feature receives **403** before the source lookup.
- Computes the schedule exactly as `deferRevenueRecognition` would
  (Design decision 11) **without writing anything** — same
  validation/error codes as `POST .../deferrals` below, returned
  instead of thrown where the UI needs them inline.
- **200**: `{ numberOfPeriods, rows: { periodStartDate, periodEndDate,
  plannedAmount }[] }`.

### `POST /api/deferred_revenue/deferrals`

- **Access** requires both `deferred_revenue.deferrals.manage` and `sales.invoices.manage`. Apply the same authentication and scoped source lookup as preview before creating a deferral.
- **Body**: `{ invoiceLineId, serviceStartDate, serviceEndDate, reclassificationDate? }`, where `reclassificationDate` is `'INVOICE_DATE'` (default) or `'CURRENT_DATE'` (Design decision 15).
- **400**: `serviceEndDate <= serviceStartDate`; the invoice line
  already has a non-deleted `RevenueDeferral` (Design decision 16 frees the line after cancellation).
- **404**: no `SalesInvoiceLineRevenueAccount` row for this line (line
  not yet posted to GL — nothing to reclassify).
- **422 `DEFERRED_REVENUE_ACCOUNT_UNSET`**: `deferredRevenueLiabilityAccountId`
  not configured.
- **422 `DEFERRED_REVENUE_CURRENCY_UNSUPPORTED`**: **added,
  maintainer-review round** (Design decision 10) — the source
  line and invoice must share the tenant's resolved base currency.
- **422 `DEFERRED_REVENUE_AMOUNT_UNSUPPORTED`**: the amount exceeds currency
  precision or the proposed entries cannot be posted exactly under the
  existing ledger contract (Design decision 11). Preview uses the same check.
- **409 `FISCAL_PERIOD_LOCKED`**: **added, 2026-10-15 review round,
  revised the same day** (Design decision 15) — the `FiscalPeriod` covering
  the date the entry would carry is locked or missing: the invoice's
  `issueDate` by default, or today's date when `reclassificationDate` is
  `'CURRENT_DATE'`. The error names the two ways out (unlock the period, or
  repeat with `reclassificationDate: 'CURRENT_DATE'`); nothing is written.
- **422 `DEFERRED_REVENUE_CORRECTION_EXISTS`**: **added, 2026-10-15
  review round** (Design decision 14) — a `SalesCreditMemo` or
  credit-memo/return line already corrects this invoice or its order
  line.
- **503 `DEFERRED_REVENUE_CORRECTION_CHECK_UNAVAILABLE`**: the registered sales
  correction check could not complete. Preview returns the same error. Create
  writes no deferral, schedule or journal entry.
- **201**: `{ deferralId, reclassificationJournalEntryId, scheduleEntryCount, reclassificationDated }`, where `reclassificationDated` is `'INVOICE_DATE'` or `'CURRENT_DATE'` (Design decision 15).

### `GET /api/deferred_revenue/deferrals`

**Added, maintainer-review round.** List route, filterable by
`status`/`invoiceId`, scoped by `organizationId`/`tenantId` (Access
Control). `pageSize` capped at **100** (**added, spec-checklist pass,
2026-09-21**, matching root `AGENTS.md` → "UI & HTTP": "Keep `pageSize`
at or below 100" — the initial draft left this route's pagination
undefined). **200**: paged array of `RevenueDeferral` summaries.

### `GET /api/deferred_revenue/deferrals/:id`

**Added, maintainer-review round.** Detail route: the `RevenueDeferral`
plus its full `RevenueRecognitionScheduleEntry` list (accrued and
pending), backing the read-only schedule view (UI/UX), including `correctionDetectedAt` (Design decision 14). **404**: not
found or out of scope for the caller's organization/tenant.

### `POST /api/deferred_revenue/accrue`

- **Body**: `{ asOf: string, deferralId?: string }`.
- A row is **due** when `periodEndDate <= asOf` and `accruedAt IS
  NULL` (Design decision 11 — **made explicit, maintainer-review
  round**; the initial draft left "due" undefined).
- **200**: `{ accrued: number, skipped: number, blockedByCorrection:
  number, failed: number }` — extends `accrueDepreciation`'s own
  three-bucket shape with a fourth bucket, `blockedByCorrection`
  (**added, maintainer-review round**, Design decision 14): a row held
  by a matching `SalesCreditMemo`/`SalesReturn`, reported separately
  from both a lock-skip and an unexpected-error failure so the
  response distinguishes "will post later" (`skipped`), "needs human
  reconciliation" (`blockedByCorrection`), and "broke, investigate"
  (`failed`). The match key is Design decision 14's. A deferral whose
  last schedule row this call posts becomes `COMPLETED` (Design
  decision 15). A correction read failure rolls back the affected row and
  contributes to `failed` (Design decision 14).

### `POST /api/deferred_revenue/deferrals/:id/stop`

- **Headers**: `x-om-ext-optimistic-lock-expected-updated-at:
  <RevenueDeferral.updatedAt>` — **added, maintainer-review round**
  (Data Model); enforced via `enforceCommandOptimisticLock`, the same
  non-`CrudForm` contract GL core engine's own `lockFiscalPeriod`/
  `unlockFiscalPeriod` already use for a status-flag mutation outside
  `CrudForm`.
- **Body**: `{ stopDate: string }`.
- **400**: **added, 2026-10-15 review round** (Design decision 15) —
  `stopDate` outside `serviceStartDate <= stopDate < serviceEndDate`.
- **409 `OptimisticLockConflictBody`**: `updatedAt` mismatch — the
  deferral changed concurrently; the client refetches and retries.
- **409**: deferral already `STOPPED`/`COMPLETED`.
- **409 `FISCAL_PERIOD_LOCKED`**: **added, maintainer-review round**
  (Design decision 13) — the `FiscalPeriod` covering `stopDate` is
  locked; checked before any catch-up posting, never discovered after.
- **409 `STOP_DATE_BEFORE_LAST_ACCRUAL`**: **added, 2026-10-15 review
  round** (Design decision 15) — `stopDate` is earlier than the
  `periodEndDate` of the last already-accrued row.
- **409 `DEFERRED_REVENUE_CORRECTION_EXISTS`**: **added, 2026-10-15
  review round** (Design decision 14) — a correction exists for this
  deferral; checked in the preflight, before any posting. Sets
  `correctionDetectedAt`.
- **409 `STOP_CATCH_UP_INCOMPLETE`**: **added, 2026-10-15 review
  round** (Design decision 13, gating rule) — the catch-up step
  skipped a row (locked period) or failed, or a row was held because a
  correction now matches the deferral (**correction count added
  2026-11-18**, Design decision 13); the final step did not run,
  nothing was voided, the deferral is still `ACTIVE` (with
  `correctionDetectedAt` set when the correction bucket is non-zero).
  The body carries `{ catchUpAccrued, catchUpSkipped, catchUpFailed,
  blockedByCorrection, skippedPeriods, correctionHeldPeriods }`, the
  last two giving the period of every skipped and every
  correction-held row.
- **503 `DEFERRED_REVENUE_CORRECTION_CHECK_UNAVAILABLE`**: the correction
  check in the preflight or final step failed. No final journal entry or
  schedule change is committed. Previously committed catch-up entries remain
  posted (Design decision 14).
- **200**: `{ catchUpAccrued: number, finalRecognitionJournalEntryId:
  string, remainingScheduleEntriesVoided: number }` — returned only
  after the final step has committed, so both fields are always
  present (**changed, 2026-10-15 review round**: the response used to
  carry `catchUpSkipped`/`catchUpFailed` and nullable final fields; a
  call with a skipped or failed catch-up row now ends in **409
  `STOP_CATCH_UP_INCOMPLETE`** instead, Design decision 13). The `200`
  call sets `status = 'STOPPED'`.

### `POST /api/deferred_revenue/deferrals/:id/cancel`

**Added, 2026-10-15 review round** (Design decision 16).

- **Headers**: `x-om-ext-optimistic-lock-expected-updated-at:
  <RevenueDeferral.updatedAt>`, enforced via
  `enforceCommandOptimisticLock`, exactly as on `.../stop`.
- **Body**: none.
- **409 `OptimisticLockConflictBody`**: `updatedAt` mismatch.
- **409**: deferral already `STOPPED`/`COMPLETED`, or already
  cancelled.
- **409 `DEFERRAL_HAS_ACCRUALS`**: at least one schedule row has
  `accruedAt IS NOT NULL`; recovery after the first accrual is not
  defined (Migration & Backward Compatibility).
- **409 `FISCAL_PERIOD_LOCKED`**: the `FiscalPeriod` covering the
  cancel date (the reversal's `operationDate`) is locked.
- **200**: `{ reversalJournalEntryId }`. Requires
  `deferred_revenue.deferrals.manage`.


## UI/UX

A "Defer recognition" action on an already-posted `SalesInvoiceLine`
row (visible when `SalesInvoiceLineRevenueAccount` exists and the caller
has the features required to preview and create a deferral),
asking for the service period and showing the computed monthly schedule
before confirming — backed by `GET .../deferrals/preview` (**added,
maintainer-review round** — API Contracts), the same preview-before-commit
pattern already used by `generateAnnualStatements` (#6188) and the FX
revaluation run (#6190). A read-only schedule view per deferral (backed
by `GET .../deferrals/:id`), and a "Stop" action with a confirmation
showing exactly what will be recognized immediately, and warning that it
is for a cancellation without a refund — if a refund is due, issue the credit
note first (Design decision 6). A "Cancel deferral"
action is offered only while no schedule row is accrued (Design decision
16), and an `Alert` is shown on any deferral whose `correctionDetectedAt`
is set (Design decision 14). The locked-period `Alert` lists the two choices
the module offers and names the third, a manual correction through prior years'
result for a material error (Design decision 15).

### Frontend Architecture Contract

| Route / surface | Server root and data owner | Client island |
|---|---|---|
| Posted invoice line | The owning invoice surface supplies the scoped line ID and posting state. Preview and create routes enforce both operation and invoice permissions and resolve the source on the server | A deferral-owned injection action opens the preview dialog and calls the existing preview/create APIs |
| `/backend/deferred-revenue/deferrals` | Module `backend/deferred-revenue/deferrals/page.tsx` is a server component. The scoped list API owns filtering/pagination | `DeferralsTableClient` renders the shared `DataTable` and manages filters and pagination |
| `/backend/deferred-revenue/deferrals/:id` | Module `backend/deferred-revenue/deferrals/[id]/page.tsx` is a server component. The scoped detail API owns the schedule and version; command routes own correction, period and version checks | `DeferralScheduleClient` loads the details and renders the shared schedule UI, with route-local stop/cancel dialogs |

The current `sales` order/quote detail host does not expose invoice-line
injection, as the [Sales Invoice GL Posting spec](2026-08-18-sales-invoice-gl-posting.md#backend-pages)
records. The implementation must confirm the owning invoice route and a
registered invoice-line action spot with its owner before wiring the preview
widget. The API and deferral list/detail implementation can proceed while the
host is pending. The invoice action and its acceptance test are required before
claiming the end-to-end UI is complete.

| Planned `"use client"` file | Reason and importer | Dependencies and hydration |
|---|---|---|
| `defer-recognition/widget.client.tsx` | The invoice-line injection binding mounts a leaf that tracks the preview form, changing date inputs, request results and focus | Shared form, dialog and table primitives. Load preview only after the user opens the action and has valid dates. Ignore stale responses after a date change or close |
| `DeferralsTableClient.tsx` | The server list root imports this leaf for filter and paging state and row navigation | Shared `DataTable` only. Render the standard loading and empty states consistently |
| `DeferralScheduleClient.tsx` | The server detail root imports this leaf to manage the detail query, dialog triggers, and refetch after a completed or conflicting write | Shared detail/table primitives. Load each confirmation dialog only when opened |
| `StopDeferralDialogClient.tsx` | The detail leaf mounts it for date selection, guarded submit, validation and confirmation focus | Shared dialog, inputs and guarded mutation. Read `updatedAt` from the current detail data |
| `CancelDeferralDialogClient.tsx` | The detail leaf mounts it for confirmation focus, guarded submit and conflict recovery | Shared dialog and guarded mutation. Read `updatedAt` from the current detail data |

Reuse the existing backoffice providers and route-local widget injection. No
new provider or feature bootstrap runs globally. Keep route roots on the
server, keep new client leaves at or below 300 lines, and split the table or
form when it outgrows its leaf. Introduce zero new heavy browser libraries
and zero feature imports into shared page/provider roots. The invoice route
must defer loading the preview dialog until the action opens. The list and
schedule routes budget one initial data request each, with no change to the
existing invoice route's initial requests from the preview feature. Record a
before/after build or route-bundle comparison to verify the existing invoice
route and global shell incur no eager dialog bundle or new provider cost. No
new app process or worker is needed for these screens.

Before merging the implementation, attach `yarn check:client-boundaries`
output and a production-build or route-bundle comparison. Run hydration
smoke tests on the invoice host, list and schedule with no hydration errors.
Exercise opening and submitting preview, list filtering/paging, and opening,
cancelling and submitting the schedule dialogs via keyboard and pointer.
The flow tests in Testing Strategy cover financial data, authorization and
conflict recovery with self-contained fixtures.

## Edge Cases & Failure Scenarios

- **Correction read fails for a registered sales module.** Report the scoped
  failure after rollback. Affected rows stay pending, the guard records no
  correction hold, and no new ledger entry is posted for the failed unit.
  Stop preserves any independently committed catch-up rows and reports the
  documented 503 or incomplete-catch-up response (Design decision 14).

- **A customer cancels and is refunded.** Confirmed 2026-10-16 (Design
  decision 6): do **not** use `stop`. Issue the credit note first;
  the correction guard freezes the deferral, and the accountant reduces
  the remaining RMP balance by hand. The remainder is not recognized as
  revenue.
- **A one-month service period** (`serviceStartDate`/`serviceEndDate`
  span less than a full period). Produces a single schedule row for
  the whole amount — deferring something that resolves to "recognize
  it all next period" is a legitimate, if trivial, case, not an error.
- **Deferring a line whose invoice is already corrected** (a
  `SalesCreditMemo` against the invoice, or a credit-memo or return
  line against the same order line). Rejected (**422
  `DEFERRED_REVENUE_CORRECTION_EXISTS`**, Design decision 14). A
  correction that arrives *after* the deferral is caught later by
  `accrue` and `stop`, below.
- **`accrueRevenueRecognition` run against a locked `FiscalPeriod`.**
  Skipped, not failed — reported in the `skipped` bucket, exactly
  `accrueDepreciation`'s existing behavior for the same situation.
- **`stopRevenueRecognitionSchedule` called after the schedule has
  already fully accrued.** Rejected (**409**, already `COMPLETED`) —
  nothing left to stop.
- **`stopRevenueRecognitionSchedule` called with a `stopDate` in a
  locked `FiscalPeriod`.** **Added, maintainer-review round** (Design
  decision 13) — rejected (**409 `FISCAL_PERIOD_LOCKED`**) before any
  catch-up posting runs, never discovered only after catch-up entries
  are already committed.
- **Two concurrent `/accrue` calls select the same due row, or an
  `/accrue` races a `/stop` on the same deferral.** **Added,
  maintainer-review round** (Design decision 12) — the second call
  blocks on the `SELECT ... FOR UPDATE` row lock, then correctly
  re-reads the now-current state (entry already accrued, or deferral
  already stopped) and skips rather than double-posting.
- **Re-running `accrueRevenueRecognition` for the same `asOf` twice.**
  Idempotent: the second run only selects rows still matching
  `accruedAt IS NULL`, so nothing double-posts — same idempotency
  guarantee `accrueDepreciation` already provides, now made
  concurrency-safe rather than merely sequentially-safe (Design
  decision 12).
- **A correction exists against an already-deferred line by the time
  `accrueRevenueRecognition` reaches its schedule entry.** **Added,
  maintainer-review round; match key corrected 2026-10-15** (Design
  decision 14) — the entry is held, not posted, reported in
  `blockedByCorrection`, and `correctionDetectedAt` is set, rather than
  silently continuing to recognize the original, now-stale
  `totalAmount`. The deferral stays frozen until Phase 2.
- **`stopRevenueRecognitionSchedule` on a deferral with a detected
  correction.** **Added, 2026-10-15 review round** (Design decision 14)
  — rejected (**409 `DEFERRED_REVENUE_CORRECTION_EXISTS`**) in the
  preflight; stop does not recognize the remaining balance on a stale
  amount.
- **`stop` where the catch-up step skips a locked-period row or fails.**
  **Added, 2026-10-15 review round** (Design decision 13, gating rule)
  — the call ends in **409 `STOP_CATCH_UP_INCOMPLETE`**; the final step
  does not run, nothing is voided, and the retry resumes without
  re-posting what already posted.
- **`stop` with a `stopDate` outside the service period, or before the
  last accrued period's end.** **Added, 2026-10-15 review round**
  (Design decision 15) — **400**, or **409
  `STOP_DATE_BEFORE_LAST_ACCRUAL`**.
- **Deferring a line whose invoice's period is locked.** **Added,
  2026-10-15 review round, revised the same day** (Design decision 15) —
  rejected **409 `FISCAL_PERIOD_LOCKED`** with nothing written; the
  accountant either unlocks the period and repeats the call, or repeats it
  with `reclassificationDate: 'CURRENT_DATE'` (dated today as a correcting
  entry; the response reports `reclassificationDated: 'CURRENT_DATE'`).
  If today's period is locked or missing too, that retry ends in **409
  `FISCAL_PERIOD_LOCKED`** as well.
- **`cancelRevenueDeferral` after the first accrual.** **Added,
  2026-10-15 review round** (Design decision 16) — **409
  `DEFERRAL_HAS_ACCRUALS`**; no recovery is defined after that point.
- **`cancelRevenueDeferral` when the cancel date's period is locked.**
  **Added, 2026-10-15 review round** — **409 `FISCAL_PERIOD_LOCKED`**;
  neither the reversal nor the soft delete happens.

## Risks & Impact Review

**Severity and detection added to every entry below, maintainer-review
round (spec-checklist pass, 2026-09-21)** — the initial draft's Risk
entries had concrete scenarios and mitigations but, unlike Fixed
Assets' own Risk Register, no severity rating and no blast-radius/
detection discussion.

- **A `SalesCreditMemo`/`SalesReturn` against an already-deferred line
  has no defined *reconciliation* with this module — narrowed,
  maintainer-review round (Design decision 14).** The initial draft
  had no interaction at all; `accrueRevenueRecognition` now detects a
  matching credit memo/return and holds the entry
  (`blockedByCorrection`) instead of silently continuing to post the
  original amount. What remains unsolved, and stays a real gap: no
  command adjusts the remaining schedule's `plannedAmount` to match a
  partial reversal, and a held deferral needs a human to resolve it —
  there is no automated reconciliation path yet. **Severity: Medium**
  (a correction visible at the guard stops posting and adds work to
  the manual reconciliation backlog; the terminal race is assessed below). **Detection**: every `blockedByCorrection` count in
  `/accrue`'s response is directly observable per call; an operator
  dashboard/alert on a nonzero count is an operational follow-up, not
  designed here.
- **Design decision 6's "recognize immediately" policy on early stop —
  confirmed by the spec author on 2026-09-25 and by the domain expert on
  2026-10-16, for the no-refund case only.** The earlier wording ("an
  assumption") is superseded. **Severity: High if wrong** — using `stop`
  where a refund is due would recognize revenue that should not exist, a
  real overstatement — so the dialog warns and the refund route (credit
  note first, then the freeze) is documented; a business owner of the
  policy is not named, which no longer blocks. **Detection**:
  N/A pre-implementation, this is a design-time question, not a
  runtime condition to monitor.
- **The correction guard narrows the risk, it does not close it, and a
  guarded deferral is frozen — added, 2026-10-15 review round.**
  Design decision 14's match key cannot see a return against an
  invoice line whose `order_line_id` is null, nor a credit memo with
  neither an `invoice_id` nor a line link, so such a correction still
  leaves revenue overstated. A matching correction observed by the guard freezes the deferral for
  `accrue` and `stop` until a Phase 2 reconciliation command exists.
  **Severity: Medium** (a silent overstatement on an uncovered
  correction; a stuck deferral on a covered one). **Detection**: every
  `blockedByCorrection` count and every deferral with
  `correctionDetectedAt` set is the signal; an uncovered correction has
  none, which is why the gap is named here.
- **Deferring an invoice from a closed period leaves schedule rows in
  closed periods — added, 2026-10-15 review round.** When the
  accountant chooses `CURRENT_DATE` (Design decision 15), a deferral can be
  created for a service period that began in a locked period; the
  schedule rows whose own period is locked are skipped by `accrue`
  (reported in `skipped`) and make `stop` end in **409
  `STOP_CATCH_UP_INCOMPLETE`** until that period is unlocked.
  **Severity: Low** (visible, reported, no wrong posting).
  **Detection**: the `skipped` count and the 409 body's `skippedPeriods`.
- **A correction can still land inside the final detection window —
  added 2026-11-18 review round (Design decision 13).** The final step
  re-reads `correctionDetectedAt` and re-runs the Design decision 14
  match queries under the `RevenueDeferral` row lock immediately before
  posting, which closes the preflight-to-catch-up and catch-up-to-final
  windows. A correction that commits after the last guard read can leave
  one stale posting on a terminal `STOPPED` or `COMPLETED` deferral.
  **Severity: Medium** (revenue can be overstated until manually adjusted).
  **Detection and recovery:** The flag can remain null and subsequent calls
  can report no blocked rows. The accountant reconciles sales documents
  against terminal deferrals and their journal entries and posts the ledger
  adjustment described in Design decision 13.
- **The concurrency fix (Design decision 12) adds a row lock shared by
  `accrue` and `stop` — added, maintainer-review round.** Under high
  contention (many schedule entries due for the same deferral at once,
  or an `/accrue` sweep overlapping a `/stop`), callers serialize on
  that lock rather than running in parallel. Acceptable for Phase 1's
  manual-trigger, no-scheduler scope (Design decision 7) — no evidence
  of a throughput requirement this would violate — but worth
  monitoring once real accrual volume exists. **Severity: Low** (a
  wait, not a failure — the lock is held only for one entry's
  claim-and-post, not the whole `/accrue` run). **Detection**: lock
  wait time is observable at the database level (Postgres
  `pg_locks`/`pg_stat_activity`) if contention is ever suspected; no
  application-level metric is designed for Phase 1.
- **No supporting index is specified for `accrueRevenueRecognition`'s
  due-row scan, and no batch size or background-worker threshold is
  named — added, maintainer-review round (spec-checklist pass).** The
  spec claims to mirror `accrueDepreciation`'s mechanics exactly
  (Design decision 1), but Fixed Assets' own spec names both an
  explicit index (`(organization_id, asset_id, accrued_at)` on
  `depreciation_schedule_entry`) and an explicit batch size (500,
  Migration, "the due-entry scan pages in batches of 500... a request
  timeout mid-run is not designed around... within the request/command;
  a background-worker migration for [larger volumes] is a documented
  future option") for the identical `accrued_at IS NULL AND
  period_end_date <= :asOf` query shape — this draft specified neither
  (fixed in Architecture/Data Model below). **Severity: Medium** (a
  slow, unindexed scan degrades `/accrue` latency and risks a request
  timeout under real volume, but does not corrupt data — the
  claim-based concurrency contract from Design decision 12 stays
  correct regardless of scan speed). **Detection**: `/accrue` request
  duration is the direct signal; the same threshold Fixed Assets
  already names (move to a background worker once volume makes the
  in-request scan unreliable) applies here unchanged.
- **Integration prerequisites.** Ledger posting and reversal have shipped in
  #9860, and the Sales Invoice GL Posting module and revenue-account entity are
  registered in `ledger_invoices`. Deferred revenue still needs the
  ledger ambient-command adapter, the posting read path and the invoice action
  host in its implementation. Verify those dependencies and the failed-read
  behavior before enabling the feature (Design decisions 12 and 14, Frontend
  Architecture Contract).

## Alternatives considered

- **Extracting a shared generic scheduling module now, covering both
  this and Fixed Assets' RMK** — rejected for the reason Fixed Assets'
  own spec already gave for not doing this the first time: one clean
  extraction needs at least two real consumers whose actual shapes are
  known, and this document was specifically checked against the source
  material to confirm leasing/loan reuse has no signal there (see
  Problem Statement) — building a generic abstraction for a third
  consumer that doesn't exist yet would repeat the exact mistake Fixed
  Assets avoided. A real extraction is a legitimate future step once
  this module and Fixed Assets' both exist as real, running code and
  their actual overlap can be measured instead of guessed.
- **Intercepting `postSalesInvoiceToLedger` itself** so a deferred line
  never touches the income account in the first place (ERPNext/Odoo's
  approach) — rejected for Phase 1: it would require editing
  `sales-invoice-gl-posting.md`'s own posting logic, a sibling spec
  this document has no need to touch. The two-step reclassify-then-
  recognize approach costs one extra `JournalEntry` per deferral but
  keeps this module fully additive.
- **Percent-of-completion revenue recognition** — rejected per Design
  decision 4; the source material itself calls this undefined.

## Out of scope

- Percent-of-completion / milestone-based recognition.
- Multi-element contract allocation (SPEC-024 §3.5's larger "Revenue
  Recognition" topic).
- Reuse by a future leasing or loan/bond installment module — no
  signal for this in the source material this spec was checked
  against (see Problem Statement).
- An automated accrual scheduler (Phase 2, matching Fixed Assets'
  identical deferral).
- Refund-triggered early stop (routes through `SalesCreditMemo`/
  `SalesReturn` instead, per Design decision 6; confirmed 2026-10-16: the
  credit note reduces the remaining RMP balance, the remainder is not
  recognized).
- A reconciliation command for a deferral frozen by a detected
  correction (Phase 2, Design decision 14).
- Recovery after the first accrual (Design decision 16): only
  pre-accrual cancellation is designed.
- A generic, shared scheduling library covering both this module and
  Fixed Assets' RMK (see Alternatives considered).

## Implementation Plan

**Resequenced, maintainer-review round** — Design decision 6's
confirmation moved from last (step 7) to first (step 0), since steps 3,
5, and 6 all build on that assumption; confirming it after the fact
risked rebuilding commands, API, and UI if the answer differed.

0. **Confirmed 2026-09-25 by the spec author** — Design decision 6's
   early-stop policy ("recognize immediately, no refund path") matches
   how these contracts are actually sold, and by the domain expert on
   2026-10-16 (for the no-refund case). No longer a gate on the steps
   below; a business owner of the decision is not named and does not
   block (Design decision 6).
1. Document provisioning by chart state (Design decision 8 and
   Migration & Backward Compatibility). An accountant creates or selects
   the liability account for a non-empty chart. An empty chart also
   supports the template import once the importer ships. Configure
   `deferredRevenueLiabilityAccountId` before creating deferrals.
2. Scaffold `deferred_revenue`: entities (including
   `deferredRevenueLiabilityAccountId`, embedded amounts and `updatedAt` —
   Design decisions 9/10 and Data Model), `AGENTS.md`, module
   registration, a hard `ledger` dependency, registration-gated reads for
   optional peers, and the Access Control feature list. Embed one
   `MoneyColumns` per amount and generate the prefixed amount,
   currency-code and currency-decimal-places columns in each table.
   Convert with `moneyToColumns` on write and `moneyFromColumns` on read
   at command boundaries. Use the same allocation and ledger validation
   for preview and creation.
3. Add and verify ambient-write support in both ledger handlers (Design
   decision 12), including standalone and transaction-manager-only compatibility.
   Implement `deferRevenueRecognition` (reclassification post +
   schedule generation), including the base-currency rejection (Design
   decision 10), the anniversary-month schedule rule (Design decision
   11), the reclassification date and period check (Design decision 15)
   and the correction guard (Design decision 14).
4. Implement `accrueRevenueRecognition`, mirroring `accrueDepreciation`'s
   paging/lock-skip mechanics plus the locked-claim concurrency
   contract (Design decision 12), the correction guard (Design decision
   14) and the `COMPLETED` transition (Design decision 15).
5. Implement `stopRevenueRecognitionSchedule`, including the period
   preflight and atomic final step (Design decision 13), the gating
   rule, `stopDate` validation and the correction-guard preflight
   (Design decisions 13–15), and the optimistic-lock header on
   `.../stop`; and `cancelRevenueDeferral` with its route and the
   partial unique index (Design decision 16).
6. Implement the read routes (`GET .../deferrals/preview`, `GET
   .../deferrals`, `GET .../deferrals/:id`).
7. Build the deferrals list and schedule UI, and wire the preview into the
   confirmed posted-invoice host. Follow the Frontend Architecture Contract.
8. Run the Testing Strategy's concurrency and integration cases, the client
   boundary check, per-route hydration smoke tests and bundle comparison before
   merging the implementation.

## Migration & Backward Compatibility

**New section, added maintainer-review round** (finding 6 / Backward
compatibility note — the initial draft had none).

- **Additive ambient support.** The ledger handlers adopt the framework's
  existing `beforeTransactionalWrite` contract when given the owned
  transaction lifetime. Ordinary and manager-only callers keep their
  established behavior. Existing API, event and entity shapes are preserved.
  The merged chart-of-accounts specification includes template entry `840`.
- **Dependency/activation order.** `deferred_revenue` requires `ledger` and
  detects `sales` and `ledger_invoices` as optional peers. Creating a
  deferral requires a scoped posted invoice line from both peers. Saved schedules
  remain readable when a peer is disabled. Each organization must configure
  its deferred-revenue liability account before creating a deferral.
  Otherwise, `deferRevenueRecognition` fails closed with
  **422 `DEFERRED_REVENUE_ACCOUNT_UNSET`** (Design decision 5).
- **Account `840` provisioning.** Ledger activation leaves the chart
  empty. The default chart specification includes `840`, but
  `ledger.importDefaultChartOfAccounts` is still an implementation
  dependency (PR #6439). Each organization provisions its account as
  follows.
  - **Empty chart.** Once the importer is available, an accountant can
    opt in to import the template containing `840`. Manual creation of
    an equivalent liability account also works before the importer ships.
  - **Non-empty chart.** An accountant creates or selects the equivalent
    liability account manually. The importer refuses a chart with any
    non-deleted `LedgerAccountType` or `LedgerAccount` rows. This includes
    organizations that already imported a template without `840`.
  After either path, set `deferredRevenueLiabilityAccountId` in the
  module configuration. This is an operator setup step and requires no
  data migration.
- **Unconfigured-module behavior.** With
  `deferredRevenueLiabilityAccountId` unset, every
  `deferRevenueRecognition` call rejects (**422**); `ledger_invoices`
  keeps posting full revenue at invoice time exactly as it does today
  — the module is fully opt-in per tenant, and its absence changes no
  existing posting behavior.
- **Invoice amounts never change.** `deferred_revenue`'s `AGENTS.md`
  MUST NOT rule (Architecture) means `SalesInvoiceLine`/`SalesInvoice`
  totals are immutable from this module's perspective for the life of
  a tenant, migration or not — only GL-side reclassification entries
  move value between accounts.
- **Reversal/rollback of an erroneous deferral —
  `cancelRevenueDeferral` (Design decision 16, 2026-10-15 review
  round).** Before the first accrual, the command reverses the
  reclassification entry through `ledger.reverseJournalEntry`, deletes
  the unaccrued schedule rows and soft-deletes the `RevenueDeferral` in
  one transaction; the partial unique index then lets the line be
  deferred again. **After the first accrual** no recovery is defined —
  named here as a gap, not designed around.

## Testing Strategy

**New section, added maintainer-review round** (finding 1's explicit
"require a two-contender and crash-after-post retry test" plus finding
6's integration-matrix ask — the initial draft had no test plan at
all). This is a specification of the required test coverage, not
implementation tests in this documentation-only PR (matching the
review's own framing).

### Concurrency (Design decision 12/13 — required by finding 1)

| # | Case | Expected outcome |
|---|---|---|
| 1 | Two concurrent `POST /accrue` calls both select the same due entry | Second call blocks on the `RevenueDeferral` row lock, re-reads `accruedAt IS NULL` as false, skips — exactly one `JournalEntry` posted |
| 2 | `POST /accrue` racing `POST .../stop` on the same deferral | Whichever acquires the lock first completes; the other re-reads the now-current `status`/`accruedAt` state and reacts accordingly (accrue skips an entry `stop` already caught up or voided; stop's catch-up step correctly picks up an entry `accrue` just posted) — never a double-post, never a lost update |
| 3 | In each real composed posting and reversal path, inject a failure after the ledger command returns and before outer commit | A separate manager sees no journal, deferral change or child action-log row before commit or after rollback. No after-execute interceptor, cache invalidation, buffered CRUD effect or `ledger.journal_entry.posted` runs. Exercise defer, accrue, stop finalization and cancel |
| 4 | Retry after case 3 | The retry posts once. A separate manager sees the journal, deferral marker and child audit row together after commit. After-execute interceptors, cache invalidation, buffered effects and the ledger event run once after commit |
| 5 | `POST .../stop` with a locked `stopDate` period, after some catch-up entries already exist as `ACTIVE`-period entries | Rejects **409 `FISCAL_PERIOD_LOCKED`** before any catch-up posting — no catch-up entries exist afterward that wouldn't have existed before the call |
| 6 | Partial catch-up failure inside `stop` (one entry's `ledger.postJournalEntry` throws an unexpected error) | **409 `STOP_CATCH_UP_INCOMPLETE`** with the counts; the final recognition step does not run; the deferral stays `ACTIVE`; retrying `/stop` with the same `stopDate` is safe and does not re-post entries that already posted |
| 7 | `stop` where catch-up skips a row because its period is locked (**added 2026-10-15**) | **409 `STOP_CATCH_UP_INCOMPLETE`**; the skipped row's amount is not moved into the `stopDate` period; no row voided; status stays `ACTIVE` |
| 8 | A `SalesCreditMemo` with `invoice_id` equal to the deferral's invoice exists (**added 2026-10-15**) | `deferRevenueRecognition` rejects **422**; `accrue` holds the entry in `blockedByCorrection` and sets `correctionDetectedAt`; `stop` rejects **409** before any posting |
| 9 | A `SalesCreditMemoLine` or `SalesReturnLine` has `order_line_id` equal to the invoice line's `order_line_id` (**added 2026-10-15**) | Same three outcomes as #8 |
| 10 | The deferred invoice line has a null `order_line_id` and only a return exists (**added 2026-10-15**) | Not detected — documents the named gap in Design decision 14, so the limit is a tested fact rather than a surprise |
| 11 | `cancelRevenueDeferral` before any accrual (**added 2026-10-15**) | One transaction: reversal entry posted, schedule rows deleted, `deletedAt` set; the same `invoiceLineId` can then be deferred again |
| 12 | `cancelRevenueDeferral` after the first accrual (**added 2026-10-15**) | **409 `DEFERRAL_HAS_ACCRUALS`**; nothing changes |
| 13 | `accrue` posts the last schedule row (**added 2026-10-15**) | `status` becomes `COMPLETED` in the same transaction; a following `stop` returns 409 |
| 14 | `stop` with `stopDate` outside the service period, or before the last accrued `periodEndDate` (**added 2026-10-15**) | **400**, or **409 `STOP_DATE_BEFORE_LAST_ACCRUAL`** |
| 15 | `deferRevenueRecognition` where the invoice `issueDate`'s period is locked or missing, no `reclassificationDate` given (**added 2026-10-15, revised the same day**) | **409 `FISCAL_PERIOD_LOCKED`**; no `RevenueDeferral`, schedule or entry written; the error names the two ways out |
| 16 | The same call repeated with `reclassificationDate: 'CURRENT_DATE'` (**added 2026-10-15**) | Today's period open: succeeds, dated today, `reclassificationDated` is `CURRENT_DATE`, schedule generated as usual. Today's period locked or missing too: **409 `FISCAL_PERIOD_LOCKED`**, nothing written |
| 17 | `stop` where a matching `SalesCreditMemo` commits **between the correction preflight and catch-up** (**added 2026-11-18**) | Catch-up holds the affected row as `blockedByCorrection` and sets `correctionDetectedAt`; step 3's gate rejects it → **409 `STOP_CATCH_UP_INCOMPLETE`** with the correction count; no row voided, status stays `ACTIVE` |
| 18 | `stop` where a matching `SalesCreditMemo` commits **after catch-up but before step 3's final correction read** (**added 2026-11-18**) | Step 3's under-lock re-read of `correctionDetectedAt` and the match queries aborts before posting: the transaction rolls back, no final `JournalEntry` is posted, no row is voided, status stays `ACTIVE`, **409 `STOP_CATCH_UP_INCOMPLETE`** |
| 19 | Each financial command passes the `withAtomicFlush` manager and the exact `getTransactionLifetime(em)` token | Ledger checks final input on that manager before posting. Missing or mismatched lifetime is refused for this composition path. Ordinary and manager-only ledger callers keep their existing behavior |
| 20 | Disable `sales` or `ledger_invoices` individually | The adapter performs no reads against the disabled peer. Authorized preview/create receives its usual 404 for the unavailable source/posting row. Scoped saved schedules remain readable. Previously recorded correction holds remain effective |
| 21 | A registered sales module lacks metadata or a required correction table, or its correction query fails | Preview/create or stop preflight returns the documented 503. During accrual or catch-up the affected row counts as `failed`. A stop finalization failure rolls back that step and retains committed catch-up. No ledger write or `correctionDetectedAt` is created for the failed unit |
| 22 | Run both stop with a remaining balance and ordinary accrual of the last pending row. Pause each posting transaction at a barrier after its last negative correction read. On a second connection commit a matching credit memo before releasing the barrier. | Assert one posting for the stale amount and a null flag. Stop removes the pending rows and commits `STOPPED`; last-row accrual posts the row and commits `COMPLETED`. For each case, repeat accrue and stop. Assert zero blocked rows for accrual, terminal 409 for stop, no further posting and a still-null flag. |

### Integration matrix (finding 6)

| Scenario | Covered by |
|---|---|
| Competing accrue/accrue requests | Concurrency #1 |
| Competing accrue/stop requests | Concurrency #2 |
| Interrupted posting, completion timing and retry | Concurrency #3/#4/#19 |
| Optional peers disabled or registered with missing schema / failed correction reads | Concurrency #20/#21 |
| Currency-aware allocation | Retain the 12-period PLN example. At zero decimals split 10 over 3 into 3, 3, 4; at three decimals split 1.000 over 3 into 0.333, 0.333, 0.334. Assert each row fits its currency and sums exactly to the source. |
| Persistence and HTTP round trip | Write both embedded amounts, change the configured currency precision, reload with a fresh manager and assert the stored code, exact value and original precision survive. Assert preview and persisted DTOs use `serializeMoney` and that the legacy journal command receives the exact decimal string. |
| Posting limits | Preview and create reject excess source precision, zero installments and amounts outside ledger range or scale before writing a deferral or journal entry. |
| Locked periods (accrue) | Edge Cases — skipped, not failed |
| Locked periods (stop) | Concurrency #5 |
| Source correction (`SalesCreditMemo`/`SalesReturn`) | Design decision 14 — Concurrency table #8–#10 (guard in all three commands, named gap) |
| Configuration change mid-schedule (liability account) | Design decision 9 — snapshot unaffected by later config change |
| Currency rejection | Design decision 10 — `422 DEFERRED_REVENUE_CURRENCY_UNSUPPORTED` |
| Scope/permission denial | Access Control feature checks per route |
| Preview/commit agreement | `GET .../deferrals/preview` output must equal the schedule `POST .../deferrals` actually persists for the same input |
| Restoration/correction after an erroneous pre-accrual deferral | Design decision 16 — Concurrency table #11–#12 |
| Posting dates, `stopDate` validation, `COMPLETED` | Design decision 15 — Concurrency table #13–#16 |
| Correction between stop's preflight and catch-up / catch-up and finalization | Concurrency table #17–#18 |

#### API and key-UI integration coverage (**added 2026-11-18**, review round, Medium)

Root `AGENTS.md` requires integration coverage for every affected API
path and key UI path; the matrix above named "Access Control feature
checks per route" without defining a single route case. These cases
ship with the implementation PR (Implementation Plan step 8), are
self-contained (each creates its own invoice/line fixtures through the
API and deletes the deferral, schedule rows and any ledger entries in
`finally`; nothing depends on seeded demo data), and each asserts the
HTTP status, not just the UI state:

| Route / path | Cases |
|---|---|
| `GET /api/deferred_revenue/deferrals/preview` | 200 for a caller with both deferral view and invoice access on a scoped, posted line without an existing deferral. Each single-feature role receives 403 for a known line and an unknown ID, without schedule amounts. Unauthenticated requests receive 401. With both features, an unknown line, a deleted parent invoice and a line from another organization or tenant return the same 404. Disabled source/posting peers return 404 where applicable. A failed correction read for a registered sales peer returns 503. |
| `POST /api/deferred_revenue/deferrals` | 201 and a persisted schedule with both deferral management and invoice access. Each single-feature role receives 403 and creates no deferral or journal entry. Unauthenticated requests receive 401. With both features, an unknown or out-of-scope source or a missing GL posting returns 404. Invalid service dates and a duplicate live deferral return 400. An unset account, correction or unsupported currency returns its documented 422. A locked fiscal period returns 409. Test 404 for the disabled posting peer and 503 for a failed correction read. |
| `GET /api/deferred_revenue/deferrals` and `/:id` | 200 for deferral view with `updatedAt` present, including for a reader without invoice access. Missing deferral view returns 403. The list omits other organizations' deferrals and detail returns 404 for their IDs. |
| `POST /api/deferred_revenue/accrue` | 200 with `accrued`, `skipped`, `blockedByCorrection` and `failed`. Missing `deferred_revenue.accrue` returns 403. Concurrent runs post each due row once (case 1). A failed correction read counts as `failed` and leaves the row pending. |
| `POST /api/deferred_revenue/deferrals/:id/stop` | 200 with `finalRecognitionJournalEntryId`. Missing management access returns 403. A date outside the service period returns 400. A date before the last accrual returns 409 `STOP_DATE_BEFORE_LAST_ACCRUAL`. Exercise the documented 409s for terminal status, locked periods, existing corrections and incomplete catch-up. A stale supplied version returns 409 with no change. Force correction read failure in the preflight and final step for the 503 cases, and in catch-up for the incomplete-catch-up 409. |
| `POST /api/deferred_revenue/deferrals/:id/cancel` | 200 with the reversal entry ID. Missing management access returns 403. Exercise the documented 409s for terminal or cancelled deferrals, accrued rows and a locked fiscal period. A stale supplied version returns 409 with no change. |

UI acceptance cases (Playwright, same self-contained fixtures):

- **Preview → confirm → persisted schedule** — the preview rows the
  accountant sees are exactly the rows the list/detail shows after
  confirming, including the rounding remainder on the last row.
- **Invoice action access** — an invoice reader without deferral management cannot start the action. A deferral viewer without invoice access can still open an existing deferral's schedule.
- **Stop with the no-refund confirmation** — the dialog states that the
  remaining amount is recognized immediately and cannot be refunded
  (Design decision 6), requires the confirmation, and the detail view
  then shows `STOPPED` with the final entry id.
- **Correction freezes the deferral** — with a matching credit memo, the
  detail view shows the `blockedByCorrection` `Alert` and both the
  accrue and stop actions are disabled/rejected.
- **Locked period choice** — deferring with a locked `issueDate` period
  shows the two-way `Alert` (unlock and retry, or date it today) and the
  `CURRENT_DATE` retry produces `reclassificationDated: 'CURRENT_DATE'`.
- **Cancellation availability** — cancel is offered only before the
  first accrual, and after a successful cancel the line can be deferred
  again.
- **Stale-version conflict recovery** — a save submitted with an
  outdated `updatedAt` surfaces the conflict bar, and the retry after a
  refresh succeeds.

## Canonical Mechanisms

**New section, added maintainer-review round**, per `om-spec-writing`'s
Review Heuristic 6.

- **CRUD routes**: none — every write is a custom command route
  (`deferRevenueRecognition`, `accrueRevenueRecognition`,
  `stopRevenueRecognitionSchedule`), matching
  `ledger_invoices`'s own precedent for a posting action that
  isn't a `makeCrudRoute` list/detail surface. The two list/detail read
  routes (`GET .../deferrals`, `GET .../deferrals/:id`) use
  `makeCrudRoute`'s read side with `indexer: { entityType:
  'deferred_revenue.RevenueDeferral' }`.
- **Forms**: the "Defer recognition" and "Stop" actions are
  non-`CrudForm` writes (they trigger commands with side effects
  beyond a field edit) and so use `useGuardedMutation`, matching
  `lockFiscalPeriod`/`unlockFiscalPeriod`'s own precedent for the same
  reason.
- **HTTP**: all client calls go through `apiCall`/`apiCallOrThrow`,
  never raw `fetch`.
- **Cache**: read routes (`GET .../deferrals`, `GET .../deferrals/:id`)
  are DI-resolved-cache-backed, tenant-scoped tags, invalidated on
  every write command (`deferRevenueRecognition`,
  `accrueRevenueRecognition`, `stopRevenueRecognitionSchedule`, `cancelRevenueDeferral`) for the
  affected `deferralId` and the list tag.
- **Events**: none declared in Phase 1 — no downstream consumer named
  yet, the same explicit "named, not silently skipped" posture
  `ledger_invoices` already adopted for the identical
  situation.
- **Design System**: the schedule preview/read views use `DataTable`
  for the row list, `StatusBadge` for `RevenueDeferral.status`, and
  `Alert` for the `blockedByCorrection` state and for the locked-invoice-period choice
  (unlock and retry, or date it today — Design decision 15) — no
  hardcoded status colors, no arbitrary text sizes, no inline `<svg>`.
  The "Stop" confirmation dialog follows Cmd/Ctrl+Enter submit /
  Escape cancel with `aria-label` on its icon-only close control, the
  same DS contract every other financial-module dialog in this family
  already follows.

## Internationalization (i18n)

**New section, added spec-checklist pass, 2026-09-21** — the initial
draft had no i18n treatment at all. All user-facing strings resolve
through `useT()` client-side / `resolveTranslations()` server-side —
never hard-coded labels — matching Fixed Assets' own minimal i18n
section exactly. In scope: the "Defer recognition"/"Stop"/"Cancel deferral" action labels
and confirmation-dialog copy, `RevenueDeferral.status` display labels
(`StatusBadge`), the schedule table's column headers, and every new
error code's user-facing message (`DEFERRED_REVENUE_ACCOUNT_UNSET`,
`DEFERRED_REVENUE_CURRENCY_UNSUPPORTED`, `DEFERRED_REVENUE_CORRECTION_EXISTS`,
`STOP_CATCH_UP_INCOMPLETE`, `STOP_DATE_BEFORE_LAST_ACCRUAL`,
`DEFERRED_REVENUE_CORRECTION_CHECK_UNAVAILABLE`, `DEFERRAL_HAS_ACCRUALS`,
`FISCAL_PERIOD_LOCKED`, the
`409` "already `STOPPED`/`COMPLETED`" message, and the optimistic-lock
conflict message). No new locale infrastructure — this module adds
translation keys under its own namespace, following the same
per-module key convention every other module in this family already
uses.

## File Manifest

| File | Change |
|---|---|
| `.ai/specs/2026-09-17-deferred-revenue.md` | New (this document) |
| `packages/core/src/modules/deferred_revenue/data/entities.ts` | New — `RevenueDeferral`, `RevenueRecognitionScheduleEntry` |
| `packages/core/src/modules/deferred_revenue/AGENTS.md` | New |
| `packages/core/src/modules/deferred_revenue/commands/deferRevenueRecognition.ts` | New |
| `packages/core/src/modules/deferred_revenue/commands/accrueRevenueRecognition.ts` | New |
| `packages/core/src/modules/deferred_revenue/commands/stopRevenueRecognitionSchedule.ts` | New |
| `packages/core/src/modules/deferred_revenue/commands/cancelRevenueDeferral.ts` | New (**added, 2026-10-15 review round**) |
| `packages/core/src/modules/deferred_revenue/api/deferrals/route.ts` | New — list and create routes |
| `packages/core/src/modules/deferred_revenue/api/deferrals/preview/route.ts` | New — preview route with the invoice read permission |
| `packages/core/src/modules/deferred_revenue/api/deferrals/[id]/route.ts` | New — detail route (**added, maintainer-review round**) |
| `packages/core/src/modules/deferred_revenue/api/deferrals/[id]/stop/route.ts` | New |
| `packages/core/src/modules/deferred_revenue/api/deferrals/[id]/cancel/route.ts` | New (**added, 2026-10-15 review round**) |
| `packages/core/src/modules/deferred_revenue/api/accrue/route.ts` | New |

## Literature & Prior Art

### Step 1 — Cross-spec consistency

Checked directly against the actual Event Storming source files
(`Claude outputs/eventstormingpodsumowanie.md`, `eventstormingfinal.md`,
`eventstormingwall.html` — **external working materials, not committed to
this repository**, so the quotes taken from them cannot be checked from
the repo; they are cited as external sources, **noted 2026-10-15**)
rather than an earlier, informal paraphrase of
them — see Problem Statement for the correction this produced (no
leasing/loan signal anywhere in the source; RMP/AR is the only "own
spec" the wall actually names). Fixed Assets
(`2026-09-06-fixed-assets.md`) is the direct structural precedent —
its own Design decisions and Out of scope ("Generic RMK/scheduled-
recognition extraction... deliberately deferred architectural debt")
are the basis for Design decisions 1 and the Alternatives-considered
entry on shared extraction. `sales-invoice-gl-posting.md` checked
directly for `SalesInvoiceLineRevenueAccount`'s existence (Design
decision 5) and confirmed `SalesInvoiceLine`/`SalesInvoice` have no
service-period or deferral fields of their own (checked directly
against `packages/core/src/modules/sales/data/entities.ts`).
`2026-09-15-default-chart-of-accounts.md` checked directly for the
missing `840` account (Design decision 8).

### Step 2 — Literature grounding

- **Kieso, Ch.3, Illustration 3.21 "Categories of Adjusting Entries" —
  Confirmed.** Prepaid expenses and unearned revenues named as the two
  deferral categories, mirror images of each other. Ch.3, "Unearned
  Revenues" section — Confirmed, directly on point: *"When companies
  receive cash before services are performed, they record a liability
  by increasing (crediting) a liability account called unearned
  revenues... Intel subsequently recognizes revenue when it performs
  the service. However, making daily entries to record this revenue is
  impractical. Instead, Intel delays recognition of revenue until the
  adjustment process."* — grounds this spec's core mechanism almost
  word for word (defer to a liability, recognize periodically, exactly
  the wall's own "Zawieszono na koncie bilansowym → Wygenerowano
  harmonogram").
- **Ustawa o rachunkowości, Art. 54 — Confirmed (2026-10-15).**
  Paraphrase from two legal-text sites
  (standardyprawa.pl/akt/459/art/52559 and
  lexlege.pl/ustawa-o-rachunkowosci/art-54/), not checked against
  ISAP: ust. 1 — after the statements are prepared but before
  approval, the statements are changed and the entries go to the books
  of the year concerned; ust. 2 — after approval, to the books of the
  year in which the information was received; ust. 3 — an error of
  earlier years goes to equity as "zysk (strata) z lat ubiegłych". It
  concerns events after the balance-sheet date, not a monthly close,
  and is not a ban on dated entries. **Art. 20 ust. 1 and the
  closed-month practice — Unverified against the statute** (secondary
  source, poradnikprzedsiebiorcy.pl, 2026-10-15).
- **Ustawa o rachunkowości, Art. 6 — Confirmed** (closed, 2026-09-21;
  was Unverified in the initial draft, since this session's earlier
  extracted statute text ran only Art. 9 through roughly Art. 25).
  Checked directly against the current consolidated text (Dz.U.2026.0.522,
  effective as of 21 August 2026 — the announcement of this unified
  text, `WDU20260000522`, is dated 30 March 2026), cross-checked across
  two independent sources (lexlege.pl's full article text and
  przepisy.gofin.pl's matching excerpt): *"Art. 6. 1. W księgach
  rachunkowych jednostki należy ująć wszystkie osiągnięte, przypadające
  na jej rzecz przychody i obciążające ją koszty związane z tymi
  przychodami dotyczące danego roku obrotowego, niezależnie od terminu
  ich zapłaty."* (ust. 1 — the accrual principle itself: revenue and
  its related costs are recorded for the fiscal year they belong to,
  regardless of payment timing) — directly grounds this spec's premise
  (revenue must be recognized in the period it's earned, not when cash
  arrives). **Ust. 2 is even more directly on point than ust. 1**, and
  was not anticipated before this check: *"Dla zapewnienia współmierności
  przychodów i związanych z nimi kosztów do aktywów lub pasywów danego
  okresu sprawozdawczego zaliczane będą koszty lub przychody dotyczące
  przyszłych okresów oraz przypadające na ten okres sprawozdawczy
  koszty, które jeszcze nie zostały poniesione."* — this clause names
  "przychody dotyczące przyszłych okresów" (**revenues relating to
  future periods**) as something the matching principle requires to be
  allocated to the correct reporting period, which is a near-literal
  statutory description of RMP/deferred revenue itself, not merely the
  general accrual principle this spec initially cited it for. Upgrades
  this citation from a generic accrual-principle grounding to the
  specific statutory basis for the deferral mechanism this module
  implements.
- **Fowler, Hay — Confirmed absence**, consistent with the established
  pattern for both books: zero hits for "deferred revenue," "unearned
  revenue," "prepaid," or "amortization schedule" in either full text.

### Step 3 — Real-system comparison

- **ERPNext, "Deferred Accounting"** (docs.frappe.io/erpnext/deferred-accounting,
  docs.erpnext.com/docs/user/manual/en/deferred-accounting, verified
  2026-09-17): a native, built-in feature handling deferred revenue and
  deferred expense with the same underlying logic — mirrored debit/
  credit direction, not two separate mechanisms. Confirms Design
  decision 2's implicit assumption (a deferral mechanism is naturally
  direction-symmetric) even though this spec only builds the revenue
  side. Offers both a manual trigger ("Process Deferred Accounting")
  and an optional scheduler — the same duality this spec's own Design
  decision 7 adopts.
- **Odoo, "Deferred revenues"** (odoo-users.readthedocs.io/en/latest/accounting/receivables/customer_invoices/deferred_revenues.html,
  verified 2026-09-17): confirmed to be an **optional, separately
  enabled** module ("Assets management & revenue recognition" — not
  part of default accounting), directly supporting Design decision 7's
  claim that this capability is not foundational. Once enabled, the
  mechanism matches this spec's own shape closely: a deferred-revenue
  liability account credited at invoice time, drawn down monthly
  against the income account, worked example given as a $24,000/24-month
  contract recognizing $1,000/month — the same straight-line, "1/12
  per period" shape as this spec and the Event Storming wall's own
  example.

- **How ERPNext and Odoo handle a correction against a deferred
  invoice (checked 2026-10-15, for Design decision 14; documentation
  only, not code).** ERPNext's Deferred Revenue page (docs.frappe.io/erpnext/deferred-revenue)
  does not describe credit notes or sales returns against a deferred
  invoice beyond a caution that a credit note, cancellation or amended
  invoice may need corresponding deferred processing and verification
  (paraphrase), that recognition entries must not be deleted by hand,
  and that an early end is recorded as a service stop date; it does not
  say that a credit note stops or adjusts the schedule. Its Credit Note
  page (docs.frappe.io/erpnext/credit-note) does not mention deferred
  revenue at all. Odoo 17's Deferred revenues page
  (odoo.com/documentation/17.0/applications/finance/accounting/customer_invoices/deferred_revenues.html)
  says nothing about credit notes or cancellation; it describes entries
  generated per invoice line from the line's start and end dates, with
  the reclassification entry dated on the invoice date. Neither system,
  as documented, freezes or adjusts a schedule on a correction; both
  leave it to the accountant. **Deliberate divergence:** Design decision
  14 blocks posting on a detected correction rather than warning and
  continuing, because a stale recognition entry is a posted
  overstatement. **Not checked:** how either system behaves in code,
  Comarch Optima, Symfonia and enova365 (no public documentation was
  read), and the literature (Kieso, Hay, Fowler were not read for this
  question).

## Final Compliance Report — 2026-09-21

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
| root AGENTS.md | No direct ORM relationships between modules | Compliant by design | `deferred_revenue` owns registration-gated, scoped source/correction lookups and stores cross-module IDs (Architecture, Design decision 14) |
| root AGENTS.md | Filter by organization_id / tenant_id | Compliant | All entities carry both (Data Model); Tenant & Organization Scoping (Architecture) states every command/query and cross-module read is scoped by both |
| root AGENTS.md (Design System Rules) | No hardcoded Tailwind status colors / arbitrary text sizes; semantic tokens | Compliant | Canonical Mechanisms — `StatusBadge` for `status`, `Alert` for blocked/locked states |
| `.ai/ds-rules.md` + `.ai/ui-components.md` | Shared UI primitives; dialog Cmd/Ctrl+Enter + Escape; `aria-label` on icon-only buttons | Compliant | Canonical Mechanisms — `DataTable`, Stop dialog contract |
| packages/core/AGENTS.md → API Routes | CRUD routes use `makeCrudRoute` with `indexer: { entityType }` | Compliant | Canonical Mechanisms — read routes only; writes are custom command routes, matching `ledger_invoices`'s own precedent |
| packages/core/AGENTS.md → Encryption | Sensitive/GDPR fields declared in `encryption.ts`, read via `findWithDecryption` | N/A | No PII/GDPR/free-text-about-people fields — `RevenueDeferral`/`RevenueRecognitionScheduleEntry` are pure financial/date/amount records, same posture as `DepreciationScheduleEntry` |
| packages/ui/AGENTS.md | Backend forms use `CrudForm`; lists use `DataTable`; non-`CrudForm` writes use `useGuardedMutation` | Compliant | Canonical Mechanisms |
| packages/ui/src/backend/AGENTS.md | All HTTP via `apiCall`/`apiCallOrThrow` | Compliant | Canonical Mechanisms |
| packages/cache/AGENTS.md | Cache resolved via DI; tenant-scoped tags; tag-based invalidation declared per write path | Compliant | Canonical Mechanisms |
| packages/events/AGENTS.md | Cross-module side effects via `createModuleEvents`, not direct imports | Compliant | No events in Phase 1 (named explicitly, not silently skipped, Canonical Mechanisms); the only cross-module traffic is the sanctioned direct-entity-read pattern (soft dependency) and `commandBus.execute('ledger.postJournalEntry'/'ledger.reverseJournalEntry', ...)` — a command call, not a service import |
| root AGENTS.md | Singular naming | Compliant | `RevenueDeferral`, `RevenueRecognitionScheduleEntry` — singular throughout |
| root AGENTS.md | FK IDs only for cross-module links | Compliant | `invoiceLineId`, `invoiceId`, `originalRevenueAccountId`, `deferredRevenueLiabilityAccountId` — all FK-ids, no ORM relations |
| root AGENTS.md | Undoability is the default for state changes | Compliant / Non-compliant | Reversal of the reclassification entry is possible via `ledger.reverseJournalEntry` (any time); full undo of `deferRevenueRecognition`'s own state is only defined pre-accrual (Migration & Backward Compatibility) — **flagged as a named gap, not silently missing**, matching this module's own "no redeferral" one-per-line constraint |
| root AGENTS.md | Zod validation for all API inputs | Compliant | All API Contracts bodies are typed, finite shapes suitable for Zod schemas (dates, uuids, enums) |
| packages/core/AGENTS.md | API routes MUST export `openApi` | Compliant | **Added, spec-checklist pass, 2026-09-21** — Access Control (Architecture) now states this per route; missing from the first compliance pass |
| packages/core/AGENTS.md | `metadata` export with per-method `requireAuth`/`requireFeatures` | Compliant | **Added, spec-checklist pass** — Access Control (Architecture); missing from the first compliance pass |
| packages/core/AGENTS.md → API Routes | Custom (non-`makeCrudRoute`) write routes use the mutation guard registry | Compliant | **Added, spec-checklist pass** — Access Control (Architecture) now names the `create`/`update` mapping for the four command routes (`cancelRevenueDeferral` added 2026-10-15); missing from the first compliance pass |
| packages/core/AGENTS.md | Cross-module touchpoints name mechanism, owner, and module-absent behavior | Compliant by design | The optional read adapter checks active registration before accessing metadata. Registered-peer read failures block posts (Architecture, Design decision 14) |
| `BACKWARD_COMPATIBILITY.md` | Ambient command completion uses the owned manager and lifetime | Compliant by design | Framework completion is tied to actual commit or rollback. The ledger write-hook prerequisite and composed tests are specified in Design decision 12 |
| Frontend Architecture Contract | Server/client boundaries, client ledger, scoped providers, budgets and evidence | Compliant by design | The invoice action awaits a confirmed host. Step 8 requires the static check, route hydration and bundle/build evidence for the implementation |
| root AGENTS.md → UI & HTTP | `pageSize` at or below 100 | Compliant | **Added, spec-checklist pass** — `GET .../deferrals` (API Contracts) now states the cap; missing from the first compliance pass |
| root AGENTS.md | i18n keys planned for user-facing strings | Compliant | **Added, spec-checklist pass** — new Internationalization section; missing entirely from the first compliance pass |
| root AGENTS.md (soft-delete column convention) | Mutable/removable entities carry `deletedAt` where the project's own sibling entities do | Compliant | **Added, spec-checklist pass** — `RevenueDeferral.deletedAt` (Data Model), matching `FixedAsset.deletedAt`'s exact shape; `RevenueRecognitionScheduleEntry` deliberately has none, confirmed correct against `DepreciationScheduleEntry`'s identical hard-delete-while-unposted precedent (Data Model) |
| root AGENTS.md (query/index strategy) | Every query pattern identifies supporting index(es) | Compliant | **Added, spec-checklist pass** — new Migration subsection (Architecture) names the due-row-scan index and the 500-row batch size, mirroring Fixed Assets' own named index/batch size for the identical query shape; missing from the first compliance pass |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | `deferredRevenueLiabilityAccountId`/`currencyCode`/`updatedAt` (Data Model) are exactly the fields the new error codes and optimistic-lock header (API Contracts) depend on |
| API contracts match UI/UX section | Pass | `GET .../deferrals/preview` and `GET .../deferrals/:id` (API Contracts) back the preview and schedule-view UI (UI/UX) exactly |
| Risks cover all write operations | Pass | `deferRevenueRecognition` (currency/config risk — Design decisions 9/10), `accrueRevenueRecognition` (concurrency, correction risk — Design decisions 12/14), `stopRevenueRecognitionSchedule` (concurrency, period-lock risk — Design decisions 12/13) all have a corresponding Risks & Impact Review entry |
| Commands defined for all mutations | Pass | Four commands (`deferRevenueRecognition`, `accrueRevenueRecognition`, `stopRevenueRecognitionSchedule`, `cancelRevenueDeferral`) cover every write path; no direct entity writes bypass them |
| Cache strategy covers all read APIs | Pass | Canonical Mechanisms declares tag-based invalidation for both new read routes |

### Non-Compliant Items

None outstanding as of this update. **Correction, spec-checklist pass,
2026-09-21**: the *first* run of this report (same date, earlier in the
day) claimed "Fully compliant" while genuinely missing seven rows a
proper `references/spec-checklist.md` pass then caught — `openApi`,
mutation-guard-registry wiring, per-method `requireAuth`/
`requireFeatures` metadata, i18n, `pageSize` cap, the `deletedAt`
column contract, and named indexes/batch size — all now fixed above.
Recorded honestly rather than silently backfilled, matching this
project's own "AFS never actually ran its compliance gate the first
time either" precedent (knowledge base) — a Final Compliance Report is
only as good as the checklist actually run against it, and the
original om-spec-writing Heuristics pass is not a substitute for the
separate, more mechanical `spec-checklist.md` sweep. The one remaining
partial item (Undoability, post-accrual) is recorded as an explicit,
reasoned gap in Migration & Backward Compatibility rather than an
unaddressed rule violation — matching how Annual Financial Statements
(#6188) and Multi-Currency (#6190) each recorded their own remaining
⚠-flagged open points in this same report rather than treating "Fully
compliant" as requiring every business question to be pre-answered.

### Verdict

- **Fully compliant** — approved for implementation. Implementation
  Plan Step 0 (Design decision 6 confirmation) was the one remaining
  gate and was resolved with the user on 2026-09-25 (see Design
  decision 6 and Changelog).

### Re-check — 2026-10-16 (domain-expert answers)

The controller answered the three open questions
by email on 2026-10-16: the correction freeze (Design decision 14) is
confirmed, the locked-month choice stays with the accountant with an added
manual option (c) (Design decision 15), and the no-refund early stop is
confirmed with the refund case routed through a credit note (Design decision
6). Every ⚠ NEEDS HUMAN CONFIRMATION in this spec is closed; no business owner
of Design decision 6 is named, which is recorded and does not block. The
"Fully compliant" verdict above stands, with the 2026-10-15 re-check below as
its latest full read.

### Re-check — 2026-10-15 (review round, head `b0536e298`)

Re-run after this round's edits by checking the proposed deferred-revenue
design against itself. Every new error code
(`DEFERRED_REVENUE_CORRECTION_EXISTS`, `STOP_CATCH_UP_INCOMPLETE`,
`STOP_DATE_BEFORE_LAST_ACCRUAL`, `DEFERRAL_HAS_ACCRUALS`) appears in API
Contracts, Edge Cases, Testing Strategy and i18n; the new command,
route and `correctionDetectedAt` appear in Architecture, Access
Control, Data Model, API Contracts, UI/UX and File Manifest; the stale
"Not designed here" and "an assumption" wording is gone. **Verdict:
compliant**, with one autonomous default awaiting confirmation
(**resolved 2026-10-16**, see the re-check above; ⚠ NEEDS HUMAN CONFIRMATION: the correction freeze, Design decision 14;
Design decisions 15 and 16 were decided by the spec author on
2026-10-15) and one open attribution (the business owner of Design
decision 6).

### Re-check — 2026-12-04 (PR #9790 review)

The current design traces composed writes through the shipped ledger manager
contract and the framework-owned lifetime. The implementation still needs to
prove the additive ledger write hook and its rollback/commit behavior. Optional
reads distinguish missing registrations from broken schema or queries, and the
frontend contract records the outstanding invoice host dependency and required
implementation evidence. This review round updates the specification only.

## Changelog

- **2026-12-16** — References to the `sales_invoices_gl_posting` module updated to its new id `ledger_invoices` (`.ai/specs/2026-12-16-module-id-rename.md`).

- **2026-12-08** — Specified scoped Money allocation, per-amount precision
  snapshots, API serialization and tests across currency precisions.

- **2026-12-08** — Documented the terminal correction race, manual ledger
  reconciliation, sales event timing and deterministic two-transaction coverage.

- **2026-12-05** — Clarified the empty-chart import prerequisite and the
  manual account setup required for existing charts. The importer
  implementation remains an explicit dependency (PR #6439).
- **2026-09-17** — Initial draft. Step 1 corrected a scope
  misattribution from an earlier informal summary (no leasing/loan
  signal in the actual Event Storming source files — see Problem
  Statement); scope narrowed to exactly what the wall names ("own
  spec": revenue recognized over time for sales/AR). Steps 2–3
  completed; Design decision 6 (early-stop policy) flagged **⚠ NEEDS
  HUMAN CONFIRMATION**.
- **2026-09-21 (maintainer-review round, PR #6193)** — Addressed all 7
  maintainer-review findings: added Design decisions 9–14 (liability
  account snapshot, currency-basis restriction, anniversary-month
  schedule rule with worked examples, shared locked-claim concurrency
  contract for `accrue`/`stop`, `stop`'s period preflight + atomic
  final step, and a Phase 1 correction/credit-memo guard); resequenced
  Design decision 6's confirmation to Implementation Plan Step 0; added
  `deferredRevenueLiabilityAccountId`/`currencyCode`/`updatedAt` to
  `RevenueDeferral` (Data Model); added `GET .../deferrals/preview`,
  `GET .../deferrals`, `GET .../deferrals/:id`, and an
  optimistic-lock header + new error codes on `.../stop` and
  `.../deferrals` (API Contracts); added Access Control and Tenant &
  Organization Scoping subsections (Architecture); added Migration &
  Backward Compatibility, Testing Strategy, and Canonical Mechanisms
  sections; ran the `om-spec-writing` Compliance Gate for the first
  time (Final Compliance Report). Findings verified directly against
  primary sources per `financial-spec-citation-check`: GL core engine's
  `journal_entry` reference index (confirmed non-unique), Fixed Assets'
  `disposeAsset` period-preflight text (`:1226-1233`), Multi-Currency's
  (#6190) `SELECT ... FOR UPDATE` concurrency pattern (Design decision
  10), and `sales-invoice-gl-posting.md`'s Phase 1 base-currency
  restriction (`:1007`).
- **2026-09-21 (cont. — literature grounding closed, `spec-checklist.md`
  review run for the first time)** — Closed the UoR Art. 6 Unverified
  flag from the initial draft: checked directly against the current
  consolidated statute text (Dz.U.2026.0.522), cross-checked across two
  independent sources, both ust. 1 (accrual principle) and ust. 2
  (matching principle, naming "przychody dotyczące przyszłych okresów"
  almost verbatim as RMP itself) now Confirmed with literal quotes
  (Literature & Prior Art). Ran `references/spec-checklist.md` in full
  for the first time (previously only the narrower om-spec-writing
  Heuristics + the 7 maintainer-review findings had been checked) —
  delegated the §1 scope-cohesion item to a fresh-context subagent
  given only this file (verdict: **KEEP TOGETHER**, the three commands
  form one inseparable lifecycle and share a lock — see Review below),
  and ran the remaining sections adversarially. Found and fixed seven
  real gaps the first Final Compliance Report had missed: no `openApi`/
  mutation-guard-registry/`requireAuth`-`requireFeatures` metadata
  statement, no i18n section, no `pageSize` cap on `GET .../deferrals`,
  no `deletedAt` on `RevenueDeferral` despite a hard-delete recovery
  path already described in Migration, no supporting index or batch
  size for `accrueRevenueRecognition`'s due-row scan despite claiming
  to mirror `accrueDepreciation` exactly (which names both), no
  module-absent-behavior statement for the two soft cross-module
  dependencies, and one wrong citation (Design decision 12 pointed at
  knowledge base §3, which is "External sources," not where that fact
  lives). Confirmed, not fixed: `RevenueRecognitionScheduleEntry`
  correctly has no `deletedAt` — checked directly against
  `DepreciationScheduleEntry`, which is also genuinely hard-deleted
  while unposted, so a soft-delete column there would have been a
  deviation from the precedent this spec explicitly copies, not a
  compliance fix. Added severity/detection to every Risks & Impact
  Review entry (absent from the first pass) and a fifth risk entry for
  the newly-found scale gap. Updated the Final Compliance Report's
  Compliance Matrix and Non-Compliant Items to record this correction
  honestly rather than silently backfilling a "Fully compliant" claim
  that was wrong when first written.

### Review — 2026-09-21
- **Reviewer**: Agent (adversarial re-read against `references/spec-checklist.md`; §1's scope-cohesion item delegated to a separate fresh-context subagent given only this spec file, per the checklist's own instruction)
- **Design Logic**: Passed — TLDR/MVP/phasing/terminology all explicit; §1's scope-cohesion sub-item verdict: **KEEP TOGETHER** (the three commands share one lock and one lifecycle — `defer` without `accrue` would leave revenue permanently stuck in RMP with no recognition path; no "functions without the other" language anywhere in the spec's own text)
- **Architecture**: Passed (after fixes) — cross-module touchpoints now name mechanism, owner, and module-absent behavior for both soft dependencies (new Cross-module touchpoints table); FK-id-only links, tenant scoping, and module placement were already correct
- **Security**: Passed (after fixes) — `deletedAt` added to `RevenueDeferral` matching `FixedAsset`'s exact contract; `RevenueRecognitionScheduleEntry`'s lack of `deletedAt` confirmed correct against `DepreciationScheduleEntry`'s identical precedent, not a gap; zod-suitable typed API bodies throughout; no PII/GDPR fields (N/A, confirmed); tenant isolation explicit everywhere
- **Commands**: Passed — singular naming; all mutations are commands; undo/rollback specified per mutation with the one post-accrual gap self-disclosed (Migration & Backward Compatibility), not silently missing
- **API/UI**: Passed (after fixes) — `openApi`/mutation-guard-registry/`requireAuth`-`requireFeatures` metadata now stated; i18n section added; `pageSize <= 100` now stated on `GET .../deferrals`; canonical mechanisms (`makeCrudRoute` for reads, mutation guard registry for the three command routes, `CrudForm`/`DataTable`/`apiCall`/`useGuardedMutation`) and Design System compliance were already correctly specified
- **Performance/Cache**: Passed (after fixes) — supporting index and 500-row batch size now named for `accrueRevenueRecognition`'s due-row scan, mirroring Fixed Assets' identical query shape exactly; cache tag invalidation per write path was already specified
- **Risks**: Passed (after fixes) — severity and detection added to all five Risk entries (a new fifth entry covers the scale gap this same pass found); concrete scenarios and mitigations were already present
- **Verdict**: Approved — ready for implementation. Implementation Plan Step 0 (Design decision 6 confirmation) was resolved with the user on 2026-09-25 (see Changelog); unchanged otherwise from the Final Compliance Report's own verdict

### 2026-09-25 — Design decision 6 confirmed with the user

Implementation Plan Step 0's open question — whether "recognize
immediately, no refund" matches how these contracts (non-refundable
annual license / prepaid service) are actually sold — was put to
Mikołaj directly and confirmed: yes, the default matches actual
practice. This closes the last **⚠ NEEDS HUMAN CONFIRMATION** flag in
this document. Design decision 6, Implementation Plan Step 0, the
Final Compliance Report's Verdict, and the 2026-09-21 Review's Verdict
are all updated to record the confirmation and drop the conditional
("once ... is resolved") language — this spec is now unconditionally
ready for implementation.

*Update, 2026-10-15: the business owner of this decision is still to be named, and Design decisions 14–16 carry new autonomous defaults, so "unconditionally ready for implementation" no longer holds as written — see the 2026-10-15 entry below.*

### 2026-10-15 — Review round (PR #6193, `@adeptofvoltron`, reviewed head `b0536e298`)

Addressed every finding of the review that requested changes:

- **Major — correction guard.** Checked against `sales`' entities (develop,
  2026-10-13): no row references `SalesInvoiceLine.id`, so Design decision
  14's guard could never match. Replaced the key with
  `SalesCreditMemo.invoice_id` and the `order_line_id` of credit-memo and
  return lines, named what stays uncovered, extended the guard to
  `deferRevenueRecognition` and `stopRevenueRecognitionSchedule`, and
  replaced the "note" with `correctionDetectedAt`.
- **`stop` catch-up.** Added the gating rule (Design decision 13): the final
  step runs only when no catch-up row was skipped or failed; otherwise **409
  `STOP_CATCH_UP_INCOMPLETE`**. The response no longer carries
  `catchUpSkipped`/`catchUpFailed`.
- **Recovery.** Added `cancelRevenueDeferral` (Design decision 16), its
  route, feature mapping and tests; the unique index on `invoiceLineId`
  becomes partial.
- **Dates and state.** New Design decision 15: reclassification date (invoice
  `issueDate`), final entry date (`stopDate`), `stopDate` validation and the
  `COMPLETED` transition.
- **Consistency.** Removed the stale "Not designed here" and "an
  assumption" text, the "Temporary location" banner, and marked the Event
  Storming source files as external.
- **Question Q1.** The confirmation of Design decision 6 is recorded as given
  by the spec author; the business owner is not named in the source
  material and is left as an open ⚠ NEEDS HUMAN CONFIRMATION item.
- **Base branch.** The PR now targets `develop`.

Decided by the spec author on 2026-10-15: Polish law is the reference for
accounting questions. Applied to Design decision 15 — a locked invoice period
is no longer redated automatically; the call rejects with **409
`FISCAL_PERIOD_LOCKED`** and the accountant either unlocks the period or
repeats the call with `reclassificationDate: 'CURRENT_DATE'` — and to Design
decision 14, which now cites the Accounting Act (art. 6 ust. 1, art. 54) before
Kieso. Pre-accrual recovery is a `cancelRevenueDeferral` command (Design
decision 16). Still awaiting confirmation (⚠ NEEDS HUMAN CONFIRMATION): the
correction freeze with no release command in Phase 1 (Design decision 14) —
the question for the domain expert is whether to freeze, warn only, or give the
accountant a release/adjust command.

### 2026-10-16 — Domain-expert answers (the controller's e-mail of 2026-10-16)

The three questions sent on 2026-10-15 were answered by email:

1. **Correction or return on an invoice with an active schedule
   (Design decision 14).** Confirmed: freeze; the accountant corrects by
   hand, including the schedule when the correction affects it. ⚠ removed.
2. **Locked month of the invoice (Design decision 15).** Confirmed: the
   accountant decides. In the year: (a) correct and spread evenly, or (b)
   correct in an open period with the future-year part as next year's RMP.
   After the year end: unapproved statements → (a); approved → (b) in the new
   year's open period, or (c) through prior years' result for a material error
   (immaterial → current result). Option (c) is manual and outside the
   module; the `Alert` mentions it.
3. **Cancellation without a refund (Design decision 6).** Confirmed:
   recognize the remainder on the cancellation date. **New:** with a refund the
   process is accrue over time → cancellation stops accruals → credit note →
   the credit note reduces the remaining RMP balance; the remainder is not
   recognized as revenue. The "Stop" dialog now warns, an Edge Case documents
   the refund route, and the Out of scope bullet records it.

The business owner of the policy in Design decision 6 is still not named; it
is recorded as informational. Not yet reviewed by a maintainer.

### 2026-11-18 — Review round (PR #6193, `@haxiorz`, reviewed head `68d0d2b`)

Cleared the four findings of
[the 2026-11-05 re-review](https://github.com/open-mercato/open-mercato/pull/6193#pullrequestreview-5789100622)
as specification edits (no implementation in this PR):

- **Blocker — explicit ledger transaction and after-commit contract.**
  Design decision 12 no longer claims a nested `commandBus.execute()`
  joins the caller's transaction. It requires every ledger call to run
  on the callback's `EntityManager` passed as `ctx.transactionalEm`,
  assigns `ledger.journal_entry.posted` emission to the composing caller
  after its own commit, and pins the assumed ledger contract to the
  unmerged work in PR #6340 at `91e0e529`. The
  "not reachable" crash assertion in Testing Strategy #3 was wrong and
  is replaced by a composed-path rollback/commit case (new #3, #4, #19).
- **Major — correction holds block `stop`'s finalization.** The gating
  rule now includes `blockedByCorrection = 0`, step 3 re-reads
  `correctionDetectedAt` and the correction match queries under its
  lock as its last reads before posting, and the ordering/coordination
  policy for concurrent correction creation (detect-then-freeze, with
  the residual window recorded as a risk) is stated. New tests #17–#18.
- **Medium — account `840` provisioning.** Corrected: the sibling spec
  is the opt-in `ledger.importDefaultChartOfAccounts` command, not an
  activation-time seed, and `840` must be imported or created manually
  for new **and** existing organizations before configuring
  `deferredRevenueLiabilityAccountId`. The stale "patch the sibling
  spec" instruction is replaced by pinned dependencies (that patch
  already landed upstream as `592356afda`, PR #6137).
- **Medium — API and key-UI integration coverage.** The Testing
  Strategy gains explicit route cases (permission denied, wrong scope,
  unauthenticated, stale-version conflict, every documented 4xx) and
  UI acceptance cases (preview→confirm→persisted schedule, stop/no-refund
  confirmation, correction alert, locked-period choice, cancellation
  availability, conflict recovery), all self-contained with fixture
  creation and cleanup.

### 2026-11-29 — Invoice access on preview and creation

Preview and create require the sales invoice read permission as well as
their operation-specific deferral permission. The API and UI acceptance
cases cover each permission independently and check source scope before
financial amounts are calculated. The route matrix also follows the
documented create, accrue, stop and cancel responses.

### 2026-12-03 — Confirmed the shipped ledger dependency

PR #9860 superseded #6340 and shipped the transaction and event contract on
`main`. Design decision 12 now references the merged implementation.

### 2026-12-04 — Completed the transaction, optional-read and frontend design

Documented the owned command lifetime and ledger write-hook prerequisite,
fail-closed correction checks for registered peers, and the frontend boundaries,
invoice host dependency, budgets and implementation evidence requested in the
[PR #9790 review](https://github.com/open-mercato/open-mercato/pull/9790#pullrequestreview-6173907214).
