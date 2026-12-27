# CRM deal line items and amount authority

## 📝 TLDR

Let sales teams describe a deal with manually entered product or service lines and calculate its value consistently across UI, API and import. Make the amount source explicit: calculated from lines or manually overridden. This independently deployable capability implements the line-item requirement of [issue #7700](https://github.com/open-mercato/open-mercato/issues/7700); it does not turn CRM deals into invoices, orders or subscriptions.

## Overview

Proposed 2026-10-22, based on `main` `0c886d0a14c02106ff2abc9728be36c04c5a2ccd`. Follow the [Phase 1 shared contract](2026-10-22-crm-field-model-phase-1.md). `CustomerDeal.valueAmount` is already an exact nullable `numeric` (`ExactDecimalType`), currency is nullable text, and there is no deal-line entity. This capability requires no catalog selection or pricing integration. Nullable scalar source IDs and local snapshots reserve an additive seam for the separate [catalog selection capability](2026-10-22-crm-deal-catalog-selection.md). Research and product-pattern sources were read on 2026-10-22; source dates, citations and limitations remain in the [research evidence](assets/crm-field-model-phase-1/research.md).

## Resolved assumptions (autonomous defaults)

| Question | Default | Reason |
|---|---|---|
| Which amount wins? | Persist `valueMode=manual\|line_items`; existing deals start manual, new UI selects calculated mode when adding the first line only after confirmation if an amount exists. | Avoid erasing historic estimates. |
| Taxes, subscriptions and discounts? | Net one-time values only; per-line fixed or percent discount; no invoice taxes, ARR/MRR, schedules, stock or currency conversion. | Keep opportunity valuation separate from financial documents. |
| Does a future source update change a saved line? | Never automatically; line-owned name/price/currency snapshots remain authoritative. | Historic negotiation values belong to the deal; concrete catalog selection is separate. |
| Precision? | Four decimal internal money through the shared `Money` helpers; the existing amount column is already exact, so it is not altered. | Match the currencies module's precision requirement without floating-point drift. |
| Which currency can a line use? | The deal currency, resolved through the `currencies` module for the deal's organization. | Repository rule: every new monetary value is `Money`, and a `Currency` has no ISO fallback. |

## 📝 Problem Statement and evidence

An unexplained difference between line totals and headline amount undermines forecasts. [Pipedrive](https://support.pipedrive.com/en/article/how-can-i-link-products-to-a-deal) allows deal-specific prices and one currency per deal; [SuiteCRM](https://docs.suitecrm.com/user/sales-relationships/quotes-invoices-contracts/) separates quantities, discounts and totals. A [HubSpot user report](https://community.hubspot.com/t/why-isn-t-deal-amount-updating-after-importing-line-items-in-hubspot/147312) describes associated imported lines not updating deal amount. These sources motivate a common server calculation and visible authority; they do not prescribe Mercato's exact schema. See [research limits](assets/crm-field-model-phase-1/research.md).

## 📝 Proposed Solution

Deal detail gets a Lines section and an amount-source control. Once the parent deal has a valid currency, a manual line needs only name, quantity and unit price. For an existing currency-null deal, explicitly select and save the parent currency first; no default currency or catalog installation is required. The saved line always owns its price. Nullable source identity fields allow a separately installed source adapter to populate a snapshot, but this spec adds no catalog picker or price resolution. The summary always displays calculated total, authoritative deal value and a Manual override badge when they differ.

Deleting the last line in calculated mode produces exactly zero, never restores an old manual value. Switching to manual initializes the override from the current authoritative amount unless the caller provides one. Switching to calculated always recomputes from current active lines. A legacy update that explicitly supplies `valueAmount` switches the deal to manual in the compatibility adapter; an unrelated update never changes mode. New clients cannot send `valueMode=line_items` plus an arbitrary `valueAmount`; the server rejects contradictory intent.

## 📝 Architecture

Customers owns entities, validators, `commands/dealLineItems.ts`, a pure bounded calculator built on `@open-mercato/shared/lib/money`, and `DealLineItemsSection`/`DealValueModeField`. The calculator does not select catalog prices, exchange currency or reproduce the sales calculation engine.

Customers exposes an optional source seam without depending on any concrete catalog implementation. `source`, `productId` and `variantId` are scalar references plus local snapshot fields, never ORM relationships. Base manual writes leave them null. A non-null new source/reference requires an enabled adapter that validates source identity/scope; without one, return a provider-unavailable field error (`DEAL_LINE_SOURCE_UNAVAILABLE`) instead of trusting caller-supplied IDs. This capability ships only the optional lookup: when the DI key `customersDealProductSources` is registered, its `resolve({source,productId,variantId,quantity,currency}, {tenantId,organizationId,userId})` must return the same reference, otherwise the write fails with `DEAL_LINE_SOURCE_NOT_FOUND`. It ships no adapter, so every new reference is rejected until the catalog selection capability registers one. Existing snapshots remain readable when the source is absent, and unrelated manual price/name edits do not require live source resolution. The concrete `customersDealProductSources` registration, resolver and product picker are specified by the separate catalog selection capability.

The base commands own arithmetic and persist the already validated source snapshot. They perform no catalog price selection or network calls. No direct customers-to-catalog entity imports or mandatory module dependency are introduced; stored source data remains sufficient for lists, totals, undo and export.

## 📝 Data Model

`CustomerDealLineItem`, table `customer_deal_line_items`:

| Field | Type / invariant |
|---|---|
| `id`, `tenant_id`, `organization_id`, `created_at`, `updated_at`, `deleted_at` | Standard UUID/scope/lifecycle; every child read returns `updatedAt`. |
| `deal_id` | Same-scope live deal, same-module FK; index with scope/deleted/order. |
| `source`, `product_id`, `variant_id` | Nullable provider token/UUIDs; scalar cross-module IDs only; manual lines have nulls. |
| `name`, `sku` | Name 1–200 chars, optional SKU ≤100, snapshotted; name encrypted as potentially customer-specific free text. |
| `quantity` | Decimal(18,4), strictly positive, maximum 1,000,000; up to four fractional digits. |
| `unit_price_*` | `MoneyColumns`, nonnegative; up to 14 integer and four fractional digits. |
| `discount_type`, `discount_percent`, `discount_*` | `none`, `percent`, `fixed`. `discount_percent` is a plain numeric 0..100, set only for `percent`. A fixed discount is a nullable `MoneyColumns` embed, set only for `fixed`, and applies to the whole line, not per unit. |
| `line_total_*` | `MoneyColumns`, server computed, nonnegative, same bounds. |
| `position` | Nonnegative integer; stable ordering by position then ID. |

Money shape per layer: `Money` in the calculator and commands, `MoneyInput` (`{amount,currencyCode}`, decimal-string amount) in request and response payloads, `MoneySnapshot` in undo snapshots, `MoneyColumns` in entities. The embeds are:

| Entity | Prefix | Columns |
|---|---|---|
| `CustomerDealLineItem.unitPrice` | `unit_price_` | `unit_price_amount`, `unit_price_currency_code`, `unit_price_currency_decimal_places` |
| `CustomerDealLineItem.discountAmount` (nullable) | `discount_` | `discount_amount`, `discount_currency_code`, `discount_currency_decimal_places` |
| `CustomerDealLineItem.lineTotal` | `line_total_` | `line_total_amount`, `line_total_currency_code`, `line_total_currency_decimal_places` |
| `CustomerDeal.calculatedValue` (nullable) | `calculated_value_` | `calculated_value_amount`, `calculated_value_currency_code`, `calculated_value_currency_decimal_places` |

The line currency is the currency of these snapshots; it always equals the normalized deal currency, so there is no separate `currency` column. Add `CustomerDeal.valueMode` (`manual` default) and `calculatedValue`, which is null while the deal has no active lines. The existing `value_amount` pair keeps its column, null values and serializer types. Amounts, line totals and deal totals over 14 integer digits, and inputs with more than four fractional digits, are 400 field errors, never rounded into an unrelated value. There is no new monetary FX posting: existing reporting's date-based conversion and missing-rate disclosures remain; this feature produces no ledger entries or realized gains/losses.

Formula: `gross = quantity × unitPrice` at exact intermediate precision; `discount = gross × percent/100` or fixed amount; `lineTotal = roundHalfUp(gross − discount,4)`; calculated total is the exact sum of stored four-place active line totals. Validate fixed discount ≤gross before rounding. No tax included. Display uses currency precision but expandable detail/export exposes four-place values; display rounding never feeds back into storage. Example: 3 × 0.3333 = 0.9999; 10% discount → 0.8999. All public samples say net value. Do not aggregate different currencies without the existing currency conversion services and date policy.

Index `(tenant_id, organization_id, deal_id, deleted_at, position, id)` supports bounded paged lines and sums; FK/command checks prevent cross-scope attachment. No uniqueness by product: the same product may appear twice at different negotiated terms. Maximum 1000 active lines/deal, pages ≤100. Every line update or delete increments both line and parent versions within the same transaction. Sensitive `name` and future free text use `defaultEncryptionMaps` and the existing-tenant map backfill migration; no credentials or raw provider payloads are stored.

## 📝 API Contracts

| Route | Request / response | Features |
|---|---|---|
| `GET /api/customers/deal-line-items?dealId=UUID` | Paged existing CRUD envelope; `id` query for a single row. Child fields camelCase, `MoneyInput` amounts, decimal-string quantity, `updatedAt`; the envelope includes `dealUpdatedAt` for related-write context, also when the page is empty. | `customers.deals.view`, authorized parent. |
| `POST /api/customers/deal-line-items` | `{dealId,clientMutationId,expectedDealUpdatedAt,name,quantity,unitPrice,discountType?,discountPercent?,discountAmount?,valueMode?,position?,sku?,source?,productId?,variantId?}` → `{id,updatedAt,dealUpdatedAt,valueMode,value,calculatedValue,replayed:false}`; replay returns the original result with `replayed:true`. Parent expectation and UUID `clientMutationId` are required. `unitPrice` and `discountAmount` are `MoneyInput` and state the currency the user priced in. The optional `valueMode:'line_items'` switches the deal to calculated value in the same write. | `customers.deals.manage`. |
| `PUT /api/customers/deal-line-items` | `{id, ...editable fields, expectedDealUpdatedAt?}` with child-version header; dealId immutable. Returns the same totals/version envelope. | Same manage feature. |
| `DELETE /api/customers/deal-line-items?id=UUID` | Child-version header, optional parent expectation; soft delete then recompute. Returns the same totals/version envelope. | Same manage feature. |
| `PUT /api/customers/deals` | Existing route gains `{id,valueMode,valueAmount?}` with parent-version header. Currency recovery uses its existing `{id,valueCurrency}` input with the parent-version header, then reads the fresh parent version; ordinary deal edits remain compatible. | Same manage feature. |
| Existing deal list/detail/aggregate/summary/map | Existing `valueAmount` stays authoritative; optional `valueMode`, `calculatedValue` (`MoneyInput` or null) on detail; the list keeps its snake_case row and adds `value_mode`, `calculated_value_amount`, `calculated_value_currency_code`. Existing aggregation helpers remain currency-aware. | Existing view guards. |

New CRUD routes use `makeCrudRoute`, indexer, Zod, command bus, `metadata`, OpenAPI and standard 400/401/403/404/409 envelopes. Read-only `lineTotal`/calculated total cannot be trusted from caller input. Parent-scope authorization precedes child lookup output. A caller whose access policy masks or hides the deal amount gets 404 for the lines, a null `calculatedValue` on the deal detail, and no calculated columns to read or filter by in the list. Calls without a user must name their tenant. New forms send child `updatedAt` and parent `expectedDealUpdatedAt`; aggregate operations cannot accidentally reuse a parent optimistic header against a child. Create requires `expectedDealUpdatedAt` in its payload and has no preexisting child version: missing expectation returns 428, a stale expectation returns the standard 409 conflict after locking the parent. Apply the same requirement to imports/service line-create calls; parentless retries must not bypass it. Legacy direct deal writes retain no-header compatibility.

All line mutations, including import/service calls, invoke the same command calculator. Serialize mutations by locking parent deal, then child rows in stable ID order; compare expected versions after lock. Recompute `SUM(line_total_amount)` within that transaction, update `calculatedValue`, and copy to `valueAmount` only in calculated mode. A concurrent manual-mode toggle conflicts or serializes, never loses authority. Command metadata does not deduplicate execution at this baseline. Require UUID `clientMutationId` on every browser/import/service create and reuse it after an unknown outcome. Add internal `customer_deal_line_create_receipts`: UUID ID, tenant/org/deal IDs, client mutation UUID, encrypted canonical creation request and original response snapshot, created/updated timestamps; unique `(tenant_id, organization_id, deal_id, client_mutation_id)`. It is command-owned operational state with no public mutation API. Validate scope and lock the parent first, then look up the receipt **before** checking the expected parent version. A matching prior request returns the stored result (200, `replayed:true`) without touching rows or emitting effects, even if the parent or line changed later; a different request using the key returns 409 `IDEMPOTENCY_KEY_REUSED`. A fresh key checks the parent expectation, writes the line/totals and receipt in one transaction (201). Missing key is 400. Replayed versions describe the original result; the UI refetches current state. A deleted line is never recreated by replay. Canonical comparison includes the original expected version and all normalized create fields. Receipt snapshots use framework encryption maps, including no raw sensitive logs. Do not expire receipts while the deal exists; delete/restore lifecycle follows the parent snapshot contract below.

For a fresh line create, validate the locked parent's `valueCurrency` after receipt replay handling and the expected-parent-version check. Null/absent/blank currency returns 400 `DEAL_CURRENCY_REQUIRED`; a nonblank value that cannot normalize to three alphabetic uppercase characters returns 400 `DEAL_CURRENCY_INVALID`. A well-formed code that the `currencies` module cannot resolve as active for the deal's organization returns 400 `DEAL_CURRENCY_UNAVAILABLE`; the deal currency picker reads the wider customers dictionary, so this state is reachable and the message points to the currency settings. Return the standard field-error envelope with a `valueCurrency` field error and translated messages (`customers.deals.lineItems.errors.currencyRequired` / `currencyInvalid` / `currencyUnavailable`). No line, total, value-mode change, receipt or side effect commits. These are preconditions of the new line API/command, including browser/import/service calls; do not tighten the legacy deal schema or fabricate currency for existing records. Normalization trims/uppercases a valid parent code for the line snapshot and comparison, without silently rewriting stored parent data. The existing currency dictionary still supplies the choices. An input amount in a different currency than the deal returns 400 `DEAL_LINES_CURRENCY_MISMATCH`, so a price entered before a concurrent currency change is never relabeled. Editing or deleting an existing line uses the currency already stored on the line and works after that currency was deactivated.

Recovery is a separate guarded `PUT /api/customers/deals` with `{id,valueCurrency}` and the deal's current optimistic-lock header. It keeps normal manage authorization, mutation guards, snapshots/undo and post-commit effects. Obtain the authoritative new `updatedAt` from the normal deal read after success, verify that its normalized currency still equals the user's saved choice, and use that version as `expectedDealUpdatedAt` for the subsequent line POST. A different currency on that read requires explicit conflict/review recovery, never silently relabeling the pending price. A stale parent update or line create returns the standard 409 and requires refresh; line create never silently selects or overwrites parent currency. A matching receipt replay still returns its original result without revalidating today's currency.

Changing deal currency with active lines returns 400 `DEAL_LINES_CURRENCY_MISMATCH`; user clears/rebuilds lines or keeps currency. No silent conversion. With zero active lines currency remains editable. Selecting currency does not change the numeric manual estimate or imply conversion. A future source snapshot in another currency must be rejected at the seam; manual same-currency price remains available. Concrete catalog lookup behavior is specified separately.


Parent deal deletion and undo of deal creation currently physically remove the deal. Both commands lock the parent with the same lock line writes use, and delete compares the reviewed deal version again under that lock. Parent delete captures all active/deleted line rows and creation receipts in the encrypted aggregate snapshot inside its write transaction, removes these children before the parent, and its undo restores the parent before its children. If undoing an earlier update already recreated the parent without lines, the delete undo adds them back and recalculates. The audit entry shows the deal without its lines and receipts; only the encrypted undo payload holds them. Undo of deal creation has no log entry that could hold rows written after the creation, so it returns 409 while the deal has any line row or receipt; deleting the deal stays available and is itself undoable. Never rely on ON DELETE CASCADE without snapshot restoration. Normal line-create undo preserves its receipt so replay cannot recreate the removed line. Parent delete/restore retains the original line and receipt IDs, amounts and line versions; the restored deal gets a new version, as it does today. Usual post-commit cache/index effects still apply.

Person erasure removes the lines and receipts of the deals it deletes. When it anonymizes a deal instead, it replaces the line names, clears the SKUs and deletes the receipts.

## Undo, events and cache

Commands snapshot before/after line, amount mode, authoritative amount, computed amount, parent version and custom fields. Undo and redo lock the parent, then require the line to match the logged state including its version and the deal value state (currency, mode, authoritative and calculated amounts) to match the logged state, then recalculate from active lines. Any later line or value edit conflicts with no partial restoration. Comparing the value state instead of the deal timestamp keeps an unrelated title edit, or the undo of a later line, from blocking the operation. Undo of adding a first line restores the previous manual null/value and mode if that compound action changed them. Undo of a deal update restores currency, mode and amount only when that update changed them, recalculates in calculated mode, and rejects a prior currency that active lines do not use. When it would change the value but the mode has changed since, it returns 409. An external source read is not undoable, but stored snapshots are.

The company and person detail caches are tagged with the deal resource, so their deal KPIs and linked deal values follow both line writes and ordinary deal updates.

Declare typed `customers.deal_line_item.created/updated/deleted` events plus normal deal-updated effects after commit; use singular entity IDs even though existing command IDs may be plural. Emit compatible payloads containing scoped IDs/versions (`dealId`, `updatedAt`, `dealUpdatedAt`), not full sensitive snapshots. Execute/undo invalidate deal detail/list and linked-company/person deal KPI tags, summary/map/aggregate caches and query indexes after commit. Resolve cache through DI; no new child cache is required. The normal parent/detail read uses one paged child query, not one query per product; a source adapter is never called while rendering saved lines. Default read cache TTL/invalidation follows the existing parent route, with tenant/org tags; immediate mutation response carries authoritative totals to avoid stale visual sums.

## 📝 UI/UX and Frontend Contract

Use `DataTable` for line rows, a `CrudForm` line dialog, existing amount inputs with locale parsing, and a plain read-only list for totals. The header labels Net value and Manual override/Calculated from lines explicitly. Keep quantity, price, discount and computed total visible without opening advanced tax/accounting controls. Empty, read-only, saving, validation and conflict states are distinct. Source-bearing rows always render their stored snapshot even if no adapter is installed; the optional catalog capability adds source-selection/deleted-product states.

On Add line with a missing/invalid parent currency, show a translated prerequisite state with the existing customers `DealCurrencyField`/currency-dictionary selection and explicit Save currency action before enabling line submission. Explain that any existing manual estimate is retained as a number and no conversion occurs. Use `CrudForm` or guarded scoped parent headers for this parent write, never a child header. Preserve entered line values while selecting currency or recovering from a server precondition/conflict error; refresh the parent version before retry. Canceling selection writes nothing and creates no line. Canceling line creation after a successful separate currency save leaves that explicit parent change in place; its normal undo remains available, subject to the active-line currency invariant. Dictionary unavailable/empty/error states stay actionable through existing currency settings for authorized users, without selecting a tenant, product or hard-coded default currency. Catalog is absent in this complete manual flow.

The deal form shows the amount read-only while the deal is calculated and leaves `valueAmount` out of its payload, so saving other fields never switches the mode. Two client leaves, `DealLineItemsSection` and `DealValueModeField`, own line-dialog and mode-confirmation state respectively; the separate catalog capability may inject a lazy route-scoped picker through the optional seam. No new root `use client`, global pricing provider, sales editor or heavy browser dependency. New leaves ≤300 LOC; existing deal page root remains a temporary legacy exception with no new calculation logic. `apiCall`, guarded writes, parent/child-specific versions, current `Alert` props, semantic tokens, localization, keyboard submit/cancel and mobile stacked rows are mandatory. Hydration tests cover deal create/detail and mode dialog.

## Migration & Backward Compatibility

Expand schema and encryption maps, retain existing amount/currency fields, seed no invented lines. Existing deals get `valueMode=manual` from the column default and a null `calculatedValue`; null amount remains null. Legacy `valueAmount` updates explicitly select manual via compatibility adapter and update calculated value only through line mutations. Preserve existing JSON types, serializer behavior and numeric input acceptance; append fields without replacing response shapes. New line APIs are separate contracts. Document in `upgrade-notes/unreleased/` that calculated deals can carry four-place values and that an explicit `valueAmount` selects manual mode, with API tests for clients using old two-place values; never narrow an existing schema to new stricter child rules.

Disable the new UI on rollback but retain child data/mode; the amount column is unchanged, so earlier releases keep reading it. Do not drop lines after production writes. Base flows are tested with no source adapter and with retained source-bearing snapshots before release. No database migration is applied by spec authoring.

## 📝 Risks & Impact Review

| Scenario / severity | Mitigation | Residual risk |
|---|---|---|
| Import leaves stale headline amount / high | One command/recompute for every writer, verify raw API/import paths. | Direct SQL outside contracts remains unsupported. |
| Simultaneous line edits/manual override / high | Parent lock and expected parent/child versions; atomic totals. | Legacy clients omit versions but still serialize safely. |
| Currency/rounding drift / high | One currency, four-place exact arithmetic, bounds, golden edge fixtures. | UI may show fewer places; explicit exact-detail disclosure. |
| Optional source absent / medium | Scalar IDs + local snapshot, no source read during rendering, manual path remains usable. | New source attachments require the separate adapter. |
| Four-place calculated values surprise downstream formatting / medium | Preserve type, upgrade notes and compatibility fixtures. | Consumers may elect to round for their own presentation. |
| Deal currency is not active in the currencies module / medium | `DEAL_CURRENCY_UNAVAILABLE` field error before any write; existing lines stay editable. | An administrator has to activate the currency. |

## Integration Coverage

`customers/__integration__/TC-CRM-LINES-001.spec.ts` covers the API, `TC-CRM-LINES-UI.spec.ts` covers the browser flows, and `commands/__tests__/dealLineItems.integration.test.ts` covers transactions against Postgres. Together: all child verbs/list/detail; parent create/update mode changes; line create missing parent expectation (428), stale expectation (409), valid expectation and concurrent create; stale child/parent, simultaneous edits, delete-last, zero price, 100%/fixed discounts, overflow, fractional quantity, null legacy values and old number payloads. Verify required parent expectation and derived totals after imports/service calls, child undo and deal undo, and linked KPI/summary/map invalidation with warm caches. Two-tenant/two-org fixtures cover hidden parent IDs and viewer/wildcard permissions. With no source adapter installed, verify manual CRUD and retained snapshots remain usable while new non-null source attachments fail safely. UI covers add/edit/delete, mode confirmation/cancel, locale decimal display, mobile and keyboard, hydration. Also cover unknown-outcome create replay after parent/line edits and after line deletion, mismatched-payload key reuse, concurrent same-key calls, missing key, rollback before receipt commit, physical parent delete with children, delete-undo restoration of rows/receipts, and create-undo rejection while children exist. Clean fixtures in finally; unit golden vectors verify exact arithmetic. Concrete catalog access/pricing/picker integration tests ship in the catalog selection spec.

Currency-null matrix: create a deal omitting `valueCurrency`, then POST a manual line with valid key/version and assert 400 `DEAL_CURRENCY_REQUIRED`, translated `valueCurrency` error and unchanged parent mode/amount/totals with no line/receipt/effects. Seed malformed legacy parent currency for `DEAL_CURRENCY_INVALID` and a well-formed inactive one for `DEAL_CURRENCY_UNAVAILABLE`, and test trimmed/lowercase normalization without narrowing existing deal writes. Recover via guarded parent currency PUT, refetch its version, and successfully create a manual line with catalog/source adapters absent. Cover manage denial, stale currency save, concurrent currency changes before the post-save read and between that read and line POST, import/service preconditions, and receipt replay after a later currency change. Browser tests retain entered line values, prevent submission until explicit save, show empty/error dictionary states, handle cancel at each step, surface both translated errors and stale 409, require review of a changed post-save currency, and keep the manual estimate intact. Currency-save undo after lines exist must reject an incompatible prior currency rather than corrupt snapshots.

## Final Compliance Report — 2026-12-22

| Area | Result |
|---|---|
| Ownership and coupling | Everything lives in `customers`. The product source is an optional DI lookup; no module imports catalog. |
| Tenant and organization scope | Every line and receipt read or write is scoped, and hidden parents answer like missing ones. |
| Amount precision | `Money` in domain code, `MoneyInput` in requests, `MoneyColumns` in the line table. No float arithmetic. |
| Concurrency | Line writes and deal value changes lock the deal, then check the expected deal and line versions. |
| Commands and undo | Every write is a command with undo and redo. Events, cache and index effects run after commit. |
| Privacy | Names and receipt payloads have encryption maps. SKUs are stored in plain text, as in sales. Erasure locks the affected deals first. Erasure and data exit include both tables. |
| Compatibility | Schema, routes, fields and events are additive. An explicit `valueAmount` still selects a manual value. |
| UI | Shared `DataTable`, `CrudForm`, dialogs and semantic tokens, translated into five languages. |

## Changelog

- 2026-10-22: Initial design with explicit value authority, import-safe recalculation, four-place precision and optional source boundary. Split concrete catalog selection/pricing into its own capability after scope review; retain source IDs/snapshots as additive seam fields.
- 2026-10-25: Define missing/invalid parent-currency errors, separate guarded currency selection, retry/cancel/undo behavior and API/UI coverage for currency-null manual deals without catalog.

- 2026-12-22: Corrections against `main` `e4e1707309` before implementation. `value_amount` is already exact, so the widening step is gone. New amounts follow the repository `Money` rule (`MoneyInput` payloads, `MoneyColumns` embeds) instead of bare decimals, which replaces the `currency` and `discount_value` columns and adds `DEAL_CURRENCY_UNAVAILABLE`. `calculatedValue` is null without lines because a zero needs a currency. Line create accepts `valueMode` for the first-line switch the undo section already described. Undo of deal creation conflicts while line rows exist, because its log entry cannot hold them. Undo compares the deal value state instead of its timestamp. Added the person-erasure behavior and moved upgrade notes to `upgrade-notes/unreleased/`.

- 2026-12-22: Implemented phase 1. Documented the optional product source lookup, the deal tag on the company and person detail caches, and the test files.

- 2026-12-22: Changes after the code review. Hide the calculated value with a masked amount, require a tenant for system calls, compare the deal version under the delete lock, lock deals before erasure, restore lines onto a recreated deal, keep lines out of the delete audit entry, return 409 when undoing an update would overwrite a newer value mode, and add versions to line events. SKUs are not encrypted; the compliance table said they were.

## 📋 Implementation Plan

### Phase 1 — Manual lines and amount authority

1. Add schema/migration, calculator and compatibility mode adapter; migration/golden numeric tests preserve existing estimates.
2. Ship commands, CRUD/OpenAPI and scoped integration suite with parent locking/recompute/undo. Manual deal flows remain usable without any catalog package.
3. Add lines UI and amount-mode controls with all browser states and version-conflict tests.
