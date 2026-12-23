# Customer Groups & B2B Commercial Terms

| Field | Value |
|-------|-------|
| **Status** | Specification |
| **Created** | 2026-08-14 |
| **Suite** | [Ecommerce Suite Roadmap](./2026-08-14-ecommerce-suite-roadmap.md) — spec 1, Phase 0 |
| **Modules** | `customer_groups` (new), `customers` (extended), `catalog` (admin UI), `sales` (admin UI) |
| **Related** | [ADR-6](./2026-08-14-ecommerce-suite-roadmap.md#adr-6--customergroup-is-a-real-entity-and-it-is-a-prerequisite), [ADR-7](./2026-08-14-ecommerce-suite-roadmap.md#adr-7--buyer-context-is-resolved-once-at-the-edge), [SPEC-055 Promotions](./SPEC-055-2026-02-23-promotions-module.md) |

---

## TLDR

**Key Points:**
- `customer_group_id` is consumed today by `catalog/lib/pricing.ts` (specificity score +3), `catalog/api/prices`, `catalog/commands/prices.ts`, `catalog` AI price tooling and `sales.SalesTaxRate` — **with no table behind it anywhere in the repo**. This spec gives it an owner.
- A new `customer_groups` module introduces `CustomerGroup`, time-bounded `CustomerGroupMembership`, and group-level commercial terms (price kind, tax display mode, payment terms, credit limit, approval threshold).
- Credit is a **ledger, not a counter**: `CustomerCreditAccount` holds the limit, `CustomerCreditLedgerEntry` is append-only, and exposure is derived. Concurrent purchase-on-account checkouts cannot jointly overshoot the limit.
- No FK constraint is added to `catalog_product_prices.customer_group_id` or `sales_tax_rates.customer_group_id` in this release. Existing rows carrying arbitrary UUIDs keep resolving exactly as they do today; a reconciliation report surfaces orphans instead of a migration breaking them.

**Scope:**
- `CustomerGroup`, `CustomerGroupMembership`, `CustomerGroupTerms`, `CustomerCreditAccount`, `CustomerCreditLedgerEntry`, `CustomerPurchaseApproval`
- Three DI contracts: `customerGroupsService` (group, terms and assortment resolution, unchanged by Phases 3–4), `customerCreditService` (credit check, reservation, release, settlement) and `customerPurchaseApprovalService` (approval requests and decisions)
- Buyer-side approval API on the customer portal, so a B2B buyer's own approver can decide without a first-party storefront (Phase 4)
- Admin CRUD for groups, membership, terms and credit; a group picker replacing the free-text UUID in catalog price rows and sales tax rates (§7.2–7.3)
- Orphan reconciliation report and CLI

**Concerns:**
- Credit reservation must be serialized per credit account or concurrent checkouts overshoot the limit — the same class of race promotions solved for budget caps in Release 4 (D-R4-12), with a worse consequence (unsecured trade credit). Reservations take a `PESSIMISTIC_WRITE` row lock on the credit account (§6.3)
- Group membership is time-bounded, which means price resolution becomes time-dependent; cached prices must not outlive a membership boundary
- Overlapping memberships are legitimate (a customer can be in "Wholesale" and "Q3 Promo Tier"), so every consumer must handle a **set** of group ids, while `catalog` and `sales` today match a **single** `customer_group_id` column

---

## 1) Overview

This is the first spec of the ecommerce suite and a hard prerequisite for the rest of it. Every B2B behaviour downstream — contract pricing, group tax treatment, restricted assortment, purchase on account, buyer approvals — resolves through a customer group id that currently has no owning table.

The module is deliberately narrow. It owns *who belongs to which commercial group and on what terms they buy*. It does not own price rows (`catalog`), tax rates (`sales`), promotions (`promotions`) or identity (`customers`, `customer_accounts`).

---

## 2) Problem Statement

### 2.1 The dangling column

`customer_group_id` appears across the codebase as a plain nullable UUID with no referential integrity and no way for an operator to discover valid values:

| Consumer | File | Behaviour |
|---|---|---|
| Price specificity scoring | `catalog/lib/pricing.ts:66,84` | `if (row.customerGroupId && ctx.customerGroupId !== row.customerGroupId) return false`; matching row scores +3 |
| Price rows | `catalog/data/entities.ts` (`CatalogProductPrice.customerGroupId`) | Stored, never validated |
| Price API | `catalog/api/prices/route.ts` | Accepted as a filter and a write field |
| Price commands | `catalog/commands/prices.ts`, `catalog/commands/variants.ts` | Written through to price rows |
| AI price tooling | `catalog/ai-tools/prices-offers-pack.ts` | Exposed to an LLM as a settable field |
| Tax rates | `sales/data/entities.ts` (`SalesTaxRate.customerGroupId`) | Participates in priority-based tax resolution |

An operator wanting wholesale pricing today must invent a UUID, paste it into every relevant price row, and remember it. Nothing lists the groups that exist, nothing prevents a typo, and a typo silently means "this price never applies" rather than an error.

### 2.2 Missing B2B commercial terms

Beyond grouping, B2B selling needs terms that have no home:

- **Tax display mode** — B2B buyers expect net prices, B2C gross. `CatalogPriceKind.displayMode` sets this per price kind, not per buyer.
- **Payment terms** — `CustomerCompanyBilling.paymentTerms` exists as free text on the company profile, unused by any commerce path.
- **Credit limit and exposure** — nothing anywhere. Purchase on account cannot be gated.
- **Approval thresholds** — a junior buyer placing a 200 000 PLN order should route to an approver. `CustomerEntityRole` models roles on a customer entity but carries no purchase authority.

### 2.3 Single-value matching vs. real membership

`catalog` and `sales` each match one `customer_group_id` per row against one context value. Real customers belong to several commercial groups at once — a base tier plus a campaign tier plus a contract. The single-column shape on the *rule* side is fine and stays; the *context* side must become a set, and specificity scoring must define which of several matching groups wins.

---

## 3) Proposed Solution

A `customer_groups` module in `packages/customer-groups/src/modules/customer_groups/` owning seven entities (six plus the Phase 5 override of §5.7), three DI services (§6), admin CRUD, portal approval routes, and a reconciliation report. Consumers change only in that they resolve a **set** of group ids from the service instead of receiving a single opaque value from the caller.

### 3.1 Resolution model

```
CustomerEntity (customers)
      │
      │ CustomerGroupMembership  (time-bounded, many-to-many)
      ▼
CustomerGroup  ──── CustomerGroupTerms (1:1, commercial terms)
      │
      │ consumed as a SET of ids by:
      ├──► catalog pricing        (row.customerGroupId ∈ ctx.customerGroupIds)
      ├──► sales tax resolution   (row.customerGroupId ∈ ctx.customerGroupIds)
      ├──► promotions rules       (CustomerGroupRule)
      ├──► ecommerce assortment   (channel binding scope)
      └──► cart / checkout        (terms, credit, approval)
```

### 3.2 Group precedence

When several of a customer's groups match a rule row, the winner is the group with the highest `priority` (integer, descending), ties broken by the most recently created membership. `priority` is authored by the operator, is unique within a tenant, and is shown in the admin list so precedence is never implicit.

This rule is stated once here and referenced by every consumer. Consumers MUST NOT invent their own tie-breaking.

---

## 4) Architecture

### 4.1 Ownership boundaries

| Owns | Does not own |
|---|---|
| Group definition, hierarchy, priority | Price rows — `catalog` |
| Membership and its validity window | Tax rates — `sales` |
| Commercial terms attached to a group | Promotion rules — `promotions` |
| Credit limit, ledger and exposure | Payment execution — `payment_gateways` |
| Purchase approval policy and requests | Identity and authentication — `customers`, `customer_accounts` |

### 4.2 Dependency direction

`customer_groups` depends on `customers` by FK id only (`CustomerEntity.id`). Phases 3–4 read another module's rows (`customer_entities`, `customer_users`, `sales_orders.status`) by FK id with SQL through the caller's `em.execute`, always filtered by `tenant_id` and `organization_id`, never through a second connection (`getConnection()`) and never through an ORM import. `catalog`, `sales`, `cart`, `checkout`, `promotions` and `ecommerce` depend on `customer_groups` through `customerGroupsService` in DI. `customer_groups` MUST NOT import from any of them. The order-lifecycle subscribers (§6.5) interpret `sales_orders.status` with the pure predicate `isCancelledOrderStatus`. It lives in `sales/lib/orderCancellationGuard.ts` on `main`, a file that also imports `sales` entity classes, so the port first moves the predicate to `@open-mercato/shared` (re-exported from its current path, a small `sales` change, D-R5-CG10) and imports it from there. `customer_groups` never imports `sales`.

### 4.3 Why credit is a ledger

A `credit_used` counter updated in place has two failure modes that a ledger does not: concurrent updates lost to last-write-wins, and no audit trail when a dispute arises about why a customer was blocked. The ledger is append-only, exposure is `COALESCE(SUM(amount_amount), 0)` over the account's entries, and the limit check plus the reserve entry happen in one transaction under a row lock on the credit account (§6.3). This is the mechanism promotions adopted for budget caps in Release 4 (D-R4-12), where the same race exists with lower stakes.

---

## 5) Data Models

All entities carry `id` (UUID PK), `tenant_id`, `organization_id`, `created_at`, `updated_at`, `deleted_at` unless noted.

### 5.1 `CustomerGroup` (`customer_groups`)

| Column | Type | Notes |
|---|---|---|
| `code` | text | Unique within tenant; stable identifier used in imports and rules |
| `name` | text | Display name |
| `description` | text, nullable | |
| `kind` | text | `b2c \| b2b \| internal \| partner` |
| `parent_id` | uuid, nullable | FK → `customer_groups`; membership in a child implies the ancestors |
| `priority` | integer | Precedence per §3.2; unique within tenant |
| `is_default` | boolean | At most one per tenant; assigned to customers with no explicit membership |
| `is_active` | boolean | Inactive groups are excluded from resolution but retain history |
| `metadata` | jsonb, nullable | |

Constraints: unique `(tenant_id, code)`; unique `(tenant_id, priority)`; at most one `is_default = true` per tenant; `parent_id` must not form a cycle (enforced in the command, depth capped at 5).

### 5.2 `CustomerGroupMembership` (`customer_group_memberships`)

| Column | Type | Notes |
|---|---|---|
| `group_id` | uuid | FK → `customer_groups` |
| `customer_id` | uuid | `customers.CustomerEntity.id` — FK id only, no ORM relation |
| `source` | text | `manual \| import \| rule \| onboarding` |
| `valid_from` | timestamptz, nullable | null = always |
| `valid_until` | timestamptz, nullable | null = indefinite |
| `assigned_by_user_id` | uuid, nullable | Audit |
| `notes` | text, nullable | |

Constraints: unique `(tenant_id, group_id, customer_id)` among rows with `deleted_at IS NULL`. Overlapping memberships in *different* groups are legitimate and expected.

Index: `(tenant_id, customer_id, valid_from, valid_until)` — this is the hot path for buyer-context resolution.

### 5.3 `CustomerGroupTerms` (`customer_group_terms`)

One row per group. Absent row means "inherit from parent group, then tenant defaults".

| Column | Type | Notes |
|---|---|---|
| `group_id` | uuid | FK → `customer_groups`, unique |
| `price_kind_id` | uuid, nullable | `catalog.CatalogPriceKind.id` — the price kind this group buys at; its own `displayMode` (`including-tax` \| `excluding-tax`) is the **only** source of gross/net display for this group — see §6.1a. No separate `tax_display_mode` column: a `/om-pre-implement-spec` audit found the original draft stored gross/net twice (here, independently of `price_kind_id`), with no reconciliation rule and no codebase precedent for a buyer-level tax preference independent of the selected price kind (`catalog`'s own `LineItemDialog.tsx` derives mode from `displayMode` 1:1 everywhere). |
| `payment_terms_days` | integer, nullable | Net days; `0` = prepayment |
| `allow_purchase_on_account` | boolean, nullable | `null` = not set on this group, inherit from the parent chain; the tenant default is `false` |
| `default_credit_limit` | numeric, nullable (`ExactDecimalType`, shipped by #7324) | Pre-fills the limit when an operator creates a credit account for a member (D-R5-5; the pre-fill is deferred with the banner, §7.3). Never creates an account by itself |
| `credit_currency_code` | text, nullable | Currency pre-filled with `default_credit_limit` in the account form. ISO 4217, three uppercase letters (`/^[A-Z]{3}$/`) |
| `approval_required_above` | numeric, nullable (`ExactDecimalType`, shipped by #7324) | A cart whose goods gross (cart `totals.grandTotalGrossAmount`: goods after promotions, no delivery) is above this routes to approval; null = never. Compared only in `terms_currency_code` (below) |
| `min_order_value` | numeric, nullable (`ExactDecimalType`, shipped by #7324) | Rejected below this at checkout, on the same goods-gross basis, only in `terms_currency_code` |
| `terms_currency_code` | text, nullable | Added Release 5 (D-R5-4). Currency of `approval_required_above` and `min_order_value`. The validator accepts only ISO 4217 codes of three uppercase letters (`/^[A-Z]{3}$/`), the same rule as the credit-account currency, so `eur` is refused with `400` instead of sending every cart to approval. Inherited like the other terms; tenant default `null`. A cart in another currency always requires approval (fail-closed) and is not checked against `min_order_value`. No FX conversion. **Base-currency fallback (D-R5-37).** When no group in the chain sets it, `resolveTerms` returns the organization's base currency (`currencies.Currency` with `is_base = true` in the buyer's organization) and records `sources.termsCurrencyCode = 'base_currency'`. Only when the organization has no base currency does it stay `null`; a non-null threshold with a `null` resolved currency then behaves as "every currency differs": approval always required |
| `approval_policy` | text, nullable | Added Release 5 (D-R5-1). `buyer \| merchant \| both`: which side signs an approval request. `null` = inherit from the parent chain; tenant default `buyer`. No `either` value. Snapshotted on each request (§5.6) |
| `allow_quote_requests` | boolean, nullable | Added Release 5 (D-R5-20). Whether checkout offers the `request_quote` payment method. `null` = inherit; tenant default `false` |
| `requires_po_number` | boolean, nullable | Added Release 5 (D-R5-28). Whether checkout requires a purchase-order number, written to `SalesQuote.customer_reference`. `null` = inherit; tenant default `false` |
| `assortment_scope` | jsonb, nullable | `AssortmentScope \| null` — `{ categoryIds?, tagIds?, excludeProductIds?, excludeCategoryIds?, excludeTagIds? }`, the shared type from `packages/shared/src/lib/catalog-visibility/` ([Buyer-Scoped Catalog Visibility](./2026-08-21-buyer-scoped-catalog-visibility.md) §3.3). Same shape as the channel binding scope. `excludeCategoryIds`/`excludeTagIds` added 2026-09-06 for symmetry with `excludeProductIds`; additive jsonb keys, no migration. Resolved by `resolveAssortmentScope()`, **not** by `resolveTerms()` — §6.4 |
| `metadata` | jsonb, nullable | |

> **Status 2026-10-05: `assortment_scope` is not on `develop`.** #6709 shipped `CustomerGroupTerms` without this column. As a result, `resolveAssortmentScope()` is a stub: every matching group contributes `null`, so every buyer resolves to `scope: null` (unrestricted) (`customer_groups/services/customerGroupsService.ts:103-111`). The stub's comment calls the column "Phase 5 scope", which is wrong. Phase 5 is the per-customer override (§5.7); this column belongs to Phase 2's terms and is specified in this row. The column (additive, nullable `jsonb`, no backfill) and the group-terms pickers ship with the storefront release (owner decision D13, `.ai/specs/analysis/ANALYSIS-2026-10-05-storefront-release-decisions.md`), replacing the stub's body with a read of the column.

### 5.4 `CustomerCreditAccount` (`customer_credit_accounts`)

One row per customer per currency. The limit on the account is authoritative; the group's `default_credit_limit` only pre-fills it.

| Column | Type | Notes |
|---|---|---|
| `organization_id` | uuid, **NOT NULL** | The customer's organization. Groups are tenant-scoped (`organization_id` nullable, §5.1), but customers, carts and orders are organization-scoped, and so is credit |
| `customer_id` | uuid | `customers.CustomerEntity.id`, FK id only. For a B2B buyer this is the **company** entity (§6.5 identity rule, G11) |
| `currency_code` | text | ISO 4217, three uppercase letters (`/^[A-Z]{3}$/`). The account's identity currency (unique key, list filter). Only currencies with 2 minor units (D-R5-CG5, below) |
| `credit_limit` | `MoneyColumns`, `@Embedded(() => MoneyColumns, { prefix: 'credit_limit_' })`: `credit_limit_amount` numeric, `credit_limit_currency_code` text, `credit_limit_currency_decimal_places` integer | Authoritative limit (RL-13, §5.5 Money). `credit_limit_currency_code` always equals `currency_code` (set by the create route and the `customer_groups.credit_account.update` command; check constraint `credit_limit_currency_code = currency_code`). `credit_limit_currency_decimal_places` is the **account precision**, fixed at create from `resolveCurrency`; every ledger entry of the account is written at it. May be set below current exposure; the account then refuses new reservations and the admin UI shows `available < 0` |
| `is_on_hold` | boolean | Manual block; blocks regardless of exposure |
| `hold_reason` | text, nullable | Required when `is_on_hold = true` (validator). Cleared when the hold is turned off. Free text, encrypted (§16) |
| `updated_by_user_id` | uuid, nullable | Audit |

**Currency precision (D-R5-CG5, amended by RL-13).** Credit accounts are 2-dp only in Release 5. `POST …/credit-accounts` resolves the currency with `resolveCurrency(container, { code, tenantId, organizationId })` (`@open-mercato/shared/lib/money`) in the account's organization and refuses with `400 credit_currency_unsupported` a currency whose `decimalPlaces` is not 2, and a code `resolveCurrency` cannot resolve (`CurrencyNotResolvedError`: no `currencies` module, unknown or inactive code). The resolved precision is stored as `credit_limit_currency_decimal_places`. The former fallback "2 is assumed when the `currencies` module is absent" is withdrawn: `Money` has no ISO fallback, so credit accounts need the `currencies` module. A 0-dp currency (JPY) or a 3-dp currency (BHD) is therefore never rounded silently. `Money` itself does not restrict a currency to 2 dp; this refusal stays an owner rule.

**Provisioning (D-R5-5).** Accounts are created by an operator only. Nothing creates one lazily: with no account in the requested currency, `checkCredit` returns `no_account`, and checkout offers prepayment or, where `allow_quote_requests` allows it, `request_quote` (D-R5-20). For a B2B buyer the operator creates the account on the company (company-first resolution, §6.5, never uses a person-level account while the person has a company). A banner on the credit panel that lists customers whose resolved terms allow purchase on account but who have no account in their resolved `terms_currency_code` is **deferred to a follow-up** (D-R5-CG4, §7.3).

**Limit and hold changes (D-R5-CG6).** Changing `credit_limit`, `is_on_hold` or `hold_reason` is the audited, undoable command `customer_groups.credit_account.update`, not a plain CRUD write. It records an audit entry with the before and after values; its undo restores the previous values. A limit change is a change of financial authority (§9.1 keeps `credit.manage` separate for this reason).

Optimistic locking uses the platform's standard `updated_at` mechanism (already present per the §5 header), not a `version` counter — this entity is `CrudForm`-edited, so the header is auto-derived from `initialValues.updatedAt`. List and detail responses return the version (`updated_at` in the list rows, like the shipped group routes, mapped to `initialValues.updatedAt` by the form). Reservations lock the row (§6.3) but never write to it, so they do not bump `updated_at` and cannot cause a false 409 on an admin edit. Decide routes also pass the optional expected version into the service, which compares it inside the same SQL update at serialized millisecond precision. A decision in the other slot between the route read and the write therefore returns the standard optimistic-lock conflict; headerless and disabled-lock calls retain their existing behavior. No separate `version` column.

Constraint: unique `(tenant_id, organization_id, customer_id, currency_code)` among rows with `deleted_at IS NULL`. Accounts are never hard-deleted while ledger entries reference them; Release 5 has no delete route (§9).

### 5.5 `CustomerCreditLedgerEntry` (`customer_credit_ledger_entries`)

Append-only. No `updated_at`, no `deleted_at`; corrections are compensating entries. `organization_id` is the account's organization.

| Column | Type | Notes |
|---|---|---|
| `credit_account_id` | uuid | FK → `customer_credit_accounts` (same module, so an ORM relation is allowed) |
| `entry_type` | text | `reserve \| release \| settle \| adjust` |
| `amount` | `MoneyColumns`, `@Embedded(() => MoneyColumns, { prefix: 'amount_' })`: `amount_amount` numeric, `amount_currency_code` text, `amount_currency_decimal_places` integer | Signed, in the account's currency and at the account precision (§5.4). `reserve` positive, `release`/`settle` negative, `adjust` either. Never zero. The service refuses a `reserve` or `settle` input amount that is not greater than zero with `400 invalid_amount`, and an `adjust` amount of zero likewise |
| `source_type` | text | `checkout \| order \| invoice \| payment \| manual` |
| `source_id` | uuid, nullable | For a checkout reserve, the checkout session id; for a reinstatement (§6.5), the order id |
| `related_entry_id` | uuid, nullable | The `reserve` entry a `release` or `settle` belongs to, or the `adjust` entry an undo compensates. A same-table reference; the FK constraint is optional |
| `linked_order_id` | uuid, nullable | `sales.SalesOrder.id`, FK id only. Set on a `reserve` entry by `linkCreditReservationToOrder` (C6). It is the one column that is written after insert, and only once: either `UPDATE … SET linked_order_id = ? WHERE id = ? AND linked_order_id IS NULL`, or an ORM write under the account row lock; both are safe. It does not change the amount or the exposure |
| `idempotency_key` | text | Required on every entry. `reserve`, `settle`: the caller's key; `release`: `release:{reserveKey}`; reinstatement: `reinstate:{reserveKey}`; `adjust`: `adjust:client:{key}` when the client sends `idempotencyKey`, otherwise `adjust:auto:{uuid}`; undo of an adjust: `undo:{entryId}`. Rules in §6.5 |
| `balance_after` | `MoneyColumns`, `@Embedded(() => MoneyColumns, { prefix: 'balance_after_' })`: `balance_after_amount` numeric, `balance_after_currency_code` text, `balance_after_currency_decimal_places` integer | Exposure after this entry, in the account's currency and precision, computed under the account row lock (§6.3), for audit reconstruction |
| `created_by_actor_type` | text | `staff_user \| system`. Service calls made by checkout or a subscriber are `system`; `/adjust` is `staff_user` |
| `created_by_user_id` | uuid, nullable | Staff user for `staff_user` entries |
| `note` | text, nullable | Required on `adjust`. Free text, encrypted (§16) |

Constraints: unique `(tenant_id, idempotency_key)`. A key is therefore unique across every account of the tenant, which lets `releaseCredit` and `linkCreditReservationToOrder` address a reservation by key alone (G2). Indexes `(tenant_id, credit_account_id, created_at)`, `(tenant_id, related_entry_id)` and `(tenant_id, linked_order_id)` (partial on non-null or full; either is acceptable).

**Exposure** = `COALESCE(SUM(amount_amount), 0)` over the account's entries (an account without entries has exposure zero), computed with SQL `SUM` through the caller's `em.execute`, never by loading every entry into memory, and restored as a `Money` in the account's currency and precision (`restoreMoney({ amount: sum, currencyCode, currencyDecimalPlaces })` with the account's `credit_limit_` code and precision; a trusted, system-written value).

**Exposure floor (D-R5-CG3).** Exposure may go below zero after an `adjust`, a `settle` or an undo. `available` is then greater than `credit_limit`, which means prepaid credit. This is allowed. The credit panel shows a warning whenever `available > credit_limit`, so an operator notices a mistaken adjustment. `balance_after` is written for audit only and MUST NOT be read as the source of truth. Because every write happens under the account row lock, the latest `balance_after_amount` equals `COALESCE(SUM(amount_amount), 0)` whenever no bug exists; the daily audit (§11) checks exactly that.

**Open amount of a reservation** = the `reserve` amount plus the (negative) amounts of every `release` and `settle` entry whose `related_entry_id` points at it. A release releases this open amount, never the original amount.

**Money (RL-13, 2026-12-11; supersedes the C1 `ExactDecimalType` model for the new columns).** Every new money value of Phases 3–4 uses the platform Money value object (`@open-mercato/shared/lib/money`, [Money and Currency Value Objects](./2026-10-22-money-value-object.md)), as root `AGENTS.md` requires since #9978. One shape per layer:

| Layer | Shape | Where |
|---|---|---|
| Entities | `MoneyColumns` (`@open-mercato/shared/lib/db/moneyColumns`), converted with `moneyToColumns` / `moneyFromColumns` at the service or command boundary; entities never hold `Money` | §5.4 `credit_limit_*`, §5.5 `amount_*` and `balance_after_*`, §5.6 `amount_gross_*` |
| Domain code and the DI service contracts | `Money` | §6 (`CustomerCreditService`, `CustomerPurchaseApprovalService`) |
| Request and response payloads | `MoneyInput` `{ amount: string, currencyCode: string }`: requests parsed with `moneyInputSchema` and converted by the route boundary rule below, responses written with `serializeMoney` | §9 |
| Event payloads (trusted messages) | `MoneySnapshot` `{ amount, currencyCode, currencyDecimalPlaces }` from `snapshotMoney`, read back with `restoreMoney` | §10.1 |

- **Account precision.** An account's currency and precision are fixed at create (§5.4). Every ledger `amount` and `balance_after` is written in that currency at that precision, so `SUM(amount_amount)` needs no rescale.
- **Boundary rule (service inputs).** Before any comparison, the service brings an input `Money` to the account: the account is the one whose `currency_code` equals `amount.currency.code` (none → `no_account`), and the amount is `rescaleMoney(amount, accountCurrency, { decimalPlaces: accountCurrency.decimalPlaces, mode: 'halfUp' })`, where `accountCurrency` is `moneyFromColumns(account.creditLimit).currency`. `halfUp` rounds half away from zero (`0.005 → 0.01`, `-0.005 → -0.01`). The rescaled value is the value checked and stored. This keeps an exact in-process total with more places (a payable total from `sales`) from reaching the ledger, so the exposure audit cannot report rounding as drift (G14). It also absorbs a later change of the currency's decimal places in the tenant: stored values keep their precision, new inputs are rescaled to it.
- **Boundary rule (staff route inputs).** A `MoneyInput` from a request is parsed with `moneyInputSchema` (decimal string only; a JSON number is refused). On a route that names an existing account (credit-account PUT, `/adjust`) the `currencyCode` must equal the account's, and the `Money` is built with `createMoney(input.amount, accountCurrency)`, the currency taken from the stored account (`moneyFromColumns`), never from the request; this keeps working when the tenant later changes or deactivates the currency. On account create (POST) the input is resolved with `resolveMoney`, which also proves the currency is active (D-R5-CG5). In both cases a currency other than the account's, or an amount for which `fitsCurrencyPrecision` is `false` (more decimal places than the account precision), answers `400 invalid_amount`; client input is refused, never rounded.
- **Arithmetic.** `addMoney`, `subtractMoney`, `negateMoney`, `compareMoney`, `isPositiveMoney`, `isZeroMoney`; never `number` arithmetic, `toFixed`, module-local BigInt minor-unit helpers, or the raw `@open-mercato/shared/lib/decimal` functions for these values. `CurrencyMismatchError` is never swallowed; the boundary rule makes it unreachable in normal operation, so a throw is a bug (`reportError`).
- **Existing and exempt.** The shipped terms columns `default_credit_limit`, `approval_required_above` and `min_order_value` on `customer_group_terms` (`ExactDecimalType` decimal strings, #7324; currency columns from CG1, #10005) and the `number` fields `approvalRequiredAbove` / `minOrderValue` of `ResolvedTerms` (§6.0) stay as they are; root `AGENTS.md` exempts existing money fields. A consumer that compares one of them with a `Money` compares the decimal amounts with `compareDecimals` after checking the currency code (§7.4). The deferred account-form pre-fill (D-R5-CG4) turns `default_credit_limit` and `credit_currency_code` into a `MoneyInput` when it ships.
- **No allowlist entry.** `.ai/money-allowlist.json` gains nothing for this module; `yarn money:check-new-code` must report no new `numeric` money column or `<field>Exact` key outside `MoneyColumns`.

### 5.6 `CustomerPurchaseApproval` (`customer_purchase_approvals`)

An approval is consent to spend up to an amount in a currency (D-R5-3). It has two decision slots, one per side, and the group's `approval_policy` snapshotted at creation decides which slots must sign (D-R5-1).

| Column | Type | Notes |
|---|---|---|
| `organization_id` | uuid, **NOT NULL** | The subject's organization |
| `customer_id` | uuid | `customers.CustomerEntity.id`, FK id only. The **company** entity for a B2B buyer (§6.5 identity rule), so every buyer-side approver of that company sees the request |
| `requested_by_actor_type` | text | `customer_user \| staff_user`. Release 5 writes only `customer_user`: only a buyer requests approval (proposals are never locked, cart K4). `staff_user` is reserved for a rep-authored request and no Release 5 route accepts it (X7) |
| `requested_by_actor_id` | uuid | `customer_accounts.CustomerUser.id` or `auth.User.id`, per the actor type |
| `subject_type` | text | `cart \| quote`. The cart is the one canonical subject of a purchase (D-R5-3); checkout reuses `Cart.approvalId` and creates no approval of its own. `quote` is reserved for a future approval at quote acceptance and nothing creates it in Release 5; instead, `sales` binds the cart approval to a checkout quote and re-reads it at public acceptance through `customerPurchaseApprovalServiceFactory` (checkout §8.6, SA3) |
| `subject_id` | uuid | |
| `amount_gross` | `MoneyColumns`, `@Embedded(() => MoneyColumns, { prefix: 'amount_gross_' })`: `amount_gross_amount` numeric, `amount_gross_currency_code` text, `amount_gross_currency_decimal_places` integer | Snapshot at request time, on the cart's goods-gross basis (cart `totals.grandTotalGrossAmount`, no delivery; cart K1), in the subject's currency at the precision the caller's `Money` carries (stored exactly, not rounded: it is a consent ceiling, not a ledger amount). Taken from server-side cart totals, never from a request body. `amount_gross_currency_code` is the subject's currency; there is no separate `currency_code` column |
| `approval_policy` | text | `buyer \| merchant \| both`, snapshotted from the resolved terms at creation. Changing the group's terms does not change the rules of a pending request |
| `status` | text | `pending \| approved \| rejected \| expired \| withdrawn` (§6.6) |
| `buyer_decision` | text | `pending \| approved \| rejected \| not_required`. `not_required` when the policy is `merchant` |
| `buyer_decided_by_actor_type` | text, nullable | Always `customer_user` when set |
| `buyer_decided_by_actor_id` | uuid, nullable | |
| `buyer_decided_at` | timestamptz, nullable | |
| `buyer_decision_note` | text, nullable | Free text, encrypted (§16) |
| `merchant_decision` | text | `pending \| approved \| rejected \| not_required`. `not_required` when the policy is `buyer` |
| `merchant_decided_by_actor_type` | text, nullable | Always `staff_user` when set |
| `merchant_decided_by_actor_id` | uuid, nullable | |
| `merchant_decided_at` | timestamptz, nullable | |
| `merchant_decision_note` | text, nullable | Free text, encrypted (§16) |
| `decided_at` | timestamptz, nullable | When `status` left `pending` |
| `withdrawn_reason` | text, nullable | `requester \| cart_merged \| cart_expired \| cart_purged \| cart_converted_as_quote`; set only with `status = 'withdrawn'` |
| `expires_at` | timestamptz | `created_at` + the tenant's approval expiry, default **14 days** (D-R5-27, `ModuleConfigService` key `customer_groups.approval_expiry_days`). Cart expiry withdraws a pending request earlier (cart K3) |

Constraints: a partial unique index `(tenant_id, subject_type, subject_id) WHERE status = 'pending'` — at most one pending request per subject, which makes `requestApproval` idempotent under concurrency (G8). Check constraints keep the slot actor types to their side. Indexes `(tenant_id, organization_id, customer_id, status)` and `(tenant_id, status, expires_at)` for the expiry job. The table has no e-mail timestamp columns (`requested_email_sent_at`, `decided_email_sent_at`); e-mail delivery is recorded in §5.6a.

**Derived expiry.** A `pending` row whose `expires_at <= now()` is reported as `status: 'expired'` by every read (`getApproval`, lists, the `approval_not_pending` body) even before the expiry job has updated it. `now()` is the database clock in every guard and read, never the application clock.

**Concurrency.** Every transition is a conditional update on `status = 'pending'` (and, for a decision, on the caller's slot being `pending`) — §6.6. That compare-and-set is what prevents a double decision (R8). The `updated_at` header stays as the UX layer: the decide routes wrap the write with `enforceCommandOptimisticLockWithGuards` (the OSS `updated_at` floor plus the optional enterprise record-locks check), and a client that decided against a stale snapshot gets the standard conflict, surfaced with `surfaceRecordConflict`. The header alone is not the guard: it is fail-open without a header or with `OM_OPTIMISTIC_LOCK=off`, and the expiry job sends none. No separate `version` column.

**Approver model (D-R5-1).** Buyer-side deciders are `CustomerUser`s whose company (`CustomerUser.customer_entity_id`) equals the approval's `customer_id` and who hold `customer_groups.portal.approvals.decide`. Merchant-side deciders are staff holding `customer_groups.approvals.decide` in the approval's organization. A requester can never decide their own request. `customers.CustomerEntityRole` is not the approver model — its `userId` is a staff user and it allows one holder per role per company; its `account_manager` rows only route staff notifications (§10).

### 5.6a `CustomerPurchaseApprovalEmailDelivery` (`customer_purchase_approval_email_deliveries`) — added 2026-11-19

Records each approval e-mail sent, so every recipient gets each e-mail exactly once even when the subscriber is redelivered (§10.2). Append-only: `id`, `tenant_id`, `organization_id`, `created_at`; no `updated_at`, no `deleted_at`.

| Column | Type | Notes |
|---|---|---|
| `approval_id` | uuid | FK → `customer_purchase_approvals` (same module) |
| `kind` | text | `requested \| approved \| rejected \| expired` |
| `recipient_key` | text | The recipient's `CustomerUser.id` |

Constraint: unique `(tenant_id, approval_id, kind, recipient_key)`. The subscriber skips a recipient that already has a row, and writes the row after `sendEmail` resolves. Only a crash between the send and the write can resend one e-mail. The migration that creates the table has a real `down()`.

`approval_id` is a foreign key to `customer_purchase_approvals` with `on delete cascade`; `kind` has a check constraint. The table holds ids only and has no encryption map. It belongs to the privacy class `customer_groups.purchase_approvals`: erasing a portal user deletes the ledger rows whose `recipient_key` is that user (§8.4).

### 5.7 `CustomerAssortmentOverride` (`customer_assortment_overrides`) — added 2026-09-16

One **optional** row per customer, carrying a catalog-visibility rule that applies to that customer alone, above and below whatever their groups grant. Absent row — the common case — means "this customer's assortment comes entirely from their groups," and resolves to a value byte-identical to the group-only result, which is what keeps that buyer sharing storefront cache entries with their group peers ([Buyer-Scoped Catalog Visibility](./2026-08-21-buyer-scoped-catalog-visibility.md) §3.7).

| Column | Type | Notes |
|---|---|---|
| `customer_id` | uuid | `customers.CustomerEntity.id` — FK id only, no ORM relation, same convention as §5.2 |
| `grant_scope` | jsonb, nullable | `AssortmentScope \| null` — the **widening** direction: joins the buyer's OR-list as one more branch, exactly like an additional group grant |
| `restrict_scope` | jsonb, nullable | `AssortmentScope \| null` — the **narrowing** direction: intersected over *every* branch, so it also cuts what the customer's groups grant |
| `valid_from` | timestamptz, nullable | null = always; same window semantics as a membership (§5.2) |
| `valid_until` | timestamptz, nullable | null = indefinite |
| `notes` | text, nullable | Why this account has a bespoke assortment — the first question support asks |
| `metadata` | jsonb, nullable | |

Constraints: unique `(tenant_id, customer_id)` among rows with `deleted_at IS NULL`. That unique partial index also serves the cached `EXISTS` probe the storefront uses to decide whether this buyer diverges from their group at all.

Declared as an **entity extension** of the customer, not as columns on `CustomerEntity`, per root `AGENTS.md`'s rule for extending another module's data — `customer_groups/data/extensions.ts` links `customers:customer_entity` → `customer_groups:customer_assortment_override` on `id` ↔ `customer_id`, `one-to-one`. Both scopes and the two-direction algebra are specified in the visibility spec §3.6/§4.4; this module owns the table because it already owns `resolveAssortmentScope()` and already owns validity-windowed buyer rows with exactly these semantics.

---

## 6) Service Contract

Three services are registered in `customer_groups/di.ts`, each with its own exported interface:

| DI key | Interface | Phase | Purpose |
|---|---|---|---|
| `customerGroupsService` | `CustomerGroupsService` | 1–2 (shipped) | Group, terms and assortment resolution. **No credit or approval method is added to it** (G26): an app that overrides this key through `entry.overrides.di` keeps satisfying its interface |
| `customerCreditService` | `CustomerCreditService` | 3 | Credit check, reservation, release, settlement, adjustment, exposure reads, order linkage |
| `customerCreditServiceFactory` | `(em: EntityManager) => CustomerCreditService` | 3 | Builds the credit service over the caller's `EntityManager` (§6.3) |
| `customerPurchaseApprovalService` | `CustomerPurchaseApprovalService` | 4 | Approval request, read, withdraw, decide |
| `customerPurchaseApprovalServiceFactory` | `(em: EntityManager) => CustomerPurchaseApprovalService` | 4 | Builds the approval service over the caller's `EntityManager` |

Consumers outside this module (`cart`, `checkout`) resolve the new keys with `tryResolve`, so an app without `customer_groups` keeps booting (D-R5-18).

**`EntityManager` binding.** `em` is registered per request, so `customerCreditService` and `customerPurchaseApprovalService` run on the request's `EntityManager`. A caller that already holds a transactional `EntityManager` (a command's `em`, a subscriber inside its own transaction, quote acceptance under a row lock) MUST use the factory with that `em`. Otherwise the service takes a second pooled connection while the first holds a lock, which exhausts the pool under parallel load (#8414). Both services resolve `customerGroupsService` from DI (so an `entry.overrides.di` override and the D-R5-37 base-currency fallback apply); they never construct their own `CustomerGroupsService`. Every `resolveTerms` call they make passes `organizationId`.

**Consumer call shapes.** The signatures below are authoritative. Cart §9a step 4 calls `requestApproval` with `buyer: { customerIds: cart.customerIds }`, not a top-level `customerId`. Checkout §7.2 step 4 calls `reserveCredit` with `buyer: { customerIds }` (or `{ customerId }`), `sourceType: 'checkout'` and `sourceId: sessionId`. Those two specs follow this contract in the same re-landing pass. **Amounts are `Money` (RL-13, §5.5).** Each credit and approval input carries one `Money`, whose currency replaces a separate `currencyCode` argument; the caller builds it with `resolveCurrency` and `createMoney` from the exact decimal total it already holds (cart: the goods gross for `requestApproval`; checkout: the payable total for `checkCredit` and `reserveCredit`). Outputs carry `Money` too; routes serialize them (§9), events snapshot them (§10.1).

```typescript
type GroupResolution = {
  groupIds: string[]              // ordered by priority desc — the winner is groupIds[0]
  groups: Array<{ id: string; code: string; name: string; kind: string; priority: number }>
}

type ResolvedTerms = {
  priceKindId: string | null   // gross/net display is derived downstream from this price kind's own `displayMode` — see §6.1a; ResolvedTerms does not carry a separate tax-mode field
  paymentTermsDays: number | null
  allowPurchaseOnAccount: boolean
  approvalRequiredAbove: number | null
  minOrderValue: number | null
  termsCurrencyCode: string | null                 // Release 5 (D-R5-4): currency of approvalRequiredAbove and minOrderValue; falls back to the organization's base currency (D-R5-37), null only without one
  approvalPolicy: 'buyer' | 'merchant' | 'both'    // Release 5 (D-R5-1): tenant default 'buyer'
  allowQuoteRequests: boolean                      // Release 5 (D-R5-20): tenant default false
  requiresPoNumber: boolean                        // Release 5 (D-R5-28): tenant default false
  sourceGroupId: string | null    // which group each value came from, for admin explainability
  // NOTE: no `assortmentScope` field — withdrawn 2026-09-06, see §6.4. Assortment scope is a
  // visibility grant, not a scalar term, so it cannot follow §6.1's highest-priority-wins rule.
}

// Shipped (#6709) inputs carry `tenantId` — groups are tenant-scoped, `organization_id` is nullable.
// `customerIds` added 2026-10-05 (additive; see §6.0): the storefront buyer is a person AND their company.
type BuyerIdentityInput =
  | { customerId: string | null; tenantId: string; at?: Date }          // shipped, kept
  | { customerIds: string[]; tenantId: string; at?: Date }              // new — person first, then company

interface CustomerGroupsService {
  resolveGroups(input: BuyerIdentityInput): Promise<GroupResolution>

  // `organizationId` added Release 5 (additive, optional): the buyer's organization, used only for
  // the D-R5-37 base-currency fallback of `termsCurrencyCode`. Without it the fallback never applies,
  // so every Release 5 caller (cart, checkout, the credit and approval services, explain-terms) passes it.
  resolveTerms(input: BuyerIdentityInput & { groupIds?: string[]; organizationId?: string }): Promise<ResolvedTerms>

  // Assortment scope resolves separately from the scalar terms above — §6.4.
  resolveAssortmentScope(input: BuyerIdentityInput): Promise<{
    scope: EffectiveAssortmentScope   // groups unioned, the customer's own grant unioned in and its restriction intersected over the result (§6.4); nothing matching → null (unrestricted)
    sourceGroupIds: string[]          // every group that contributed, for the explain-terms panel
    sourceCustomerOverrideId: string | null   // the customer's own §5.7 row, or null — the common case
  }>
}

// ---- Phase 3: customerCreditService ----

import type { Money } from '@open-mercato/shared/lib/money'

type CommerceScope = { tenantId: string; organizationId: string }
// Every amount is a Money (RL-13). Inputs are rescaled half-up to the account precision at the boundary (§5.5).

// The buyer as the caller knows it: person first, then company (§6.0). For carts outside the
// storefront channel the caller fills it from `storeContextService.resolveForBuyer` (D-R5-22).
// `customerId` alone is accepted for staff routes that already name the account holder.
type CreditBuyerInput = { customerIds: string[] } | { customerId: string }

type CreditCheck = {
  allowed: boolean
  reason: 'ok' | 'no_account' | 'on_hold' | 'limit_exceeded' | 'not_permitted'
  customerId: string                  // the resolved account holder (company first, §6.5)
  creditAccountId: string | null      // null with 'no_account'; set with 'not_permitted' when an account exists
  creditLimit: Money | null
  exposure: Money | null
  available: Money | null             // creditLimit − exposure; may be negative
  currencyCode: string                // the requested currency (amount.currency.code), also with 'no_account'
}

type CreditEntryView = {
  entryId: string
  creditAccountId: string
  entryType: 'reserve' | 'release' | 'settle' | 'adjust'
  amount: Money
  balanceAfter: Money
  idempotencyKey: string
  relatedEntryId: string | null
  linkedOrderId: string | null
}

type AccountExposureView = { exposure: Money; available: Money | null }

interface CustomerCreditService {
  // Read-only, no lock. A hint for the UI and checkout's payment-method list, never a guarantee.
  checkCredit(input: {
    scope: CommerceScope
    buyer: CreditBuyerInput
    amount: Money                    // its currency selects the account
  }): Promise<CreditCheck>

  // Read-only, no lock. Exposure of one account, or of many in one SQL query (the list route).
  getAccountExposure(input: { scope: CommerceScope; creditAccountId: string }): Promise<AccountExposureView>
  getAccountExposures(input: { scope: CommerceScope; creditAccountIds: string[] }): Promise<Map<string, AccountExposureView>>

  // Row lock on the credit account (§6.3); re-checks under the lock and appends the reserve entry.
  // `amount` is the caller's full payable total (D-R5-24): for checkout, goods gross after
  // promotions + selected delivery cost − delivery discount. Must be > 0 (`invalid_amount`).
  // `check` always describes the account at call time; `reason: 'ok'` only with `allowed: true`.
  reserveCredit(input: {
    scope: CommerceScope
    buyer: CreditBuyerInput
    amount: Money                    // its currency selects the account
    sourceType: 'checkout' | 'order'   // only these two; 'order' is the reinstatement (§6.5)
    sourceId: string
    idempotencyKey: string
  }): Promise<{
    reserved: boolean
    released: boolean                // true when this key's reservation was already released (§6.5 rule 3)
    entry: CreditEntryView | null
    check: CreditCheck
  }>

  // Releases the open amount of the reservation named by its key (§5.5). Second call is a no-op.
  releaseCredit(input: {
    scope: CommerceScope
    reserveIdempotencyKey: string
    reason: string
  }): Promise<{ released: boolean; entryId: string | null }>

  // Lowers exposure for a payment. With `reserveIdempotencyKey`, the settle belongs to that
  // reservation and may not exceed its open amount; without it, it is account-level.
  // A `reserveIdempotencyKey` that names no reservation is refused (`404 reservation_not_found`),
  // never turned into an account-level settle. `amount` must be > 0 (`invalid_amount`).
  settleCredit(input: {
    scope: CommerceScope
    buyer: CreditBuyerInput
    amount: Money                    // its currency selects the account
    sourceType: 'invoice' | 'payment'
    sourceId: string
    idempotencyKey: string
    reserveIdempotencyKey?: string
  }): Promise<{ settled: boolean; entry: CreditEntryView }>

  // The ledger write behind the `customer_groups.credit.adjust` command (§6.5). Called only by
  // that command, on the command's transactional `em` (factory), so the entry and the audit
  // log commit together. Signed amount, never zero; `note` required.
  adjustCredit(input: {
    scope: CommerceScope
    buyer: CreditBuyerInput
    amount: Money                    // signed; its currency selects the account
    note: string
    idempotencyKey: string           // adjust:client:{key} | adjust:auto:{uuid} | undo:{entryId} (§5.5)
    relatedEntryId?: string | null   // set by the undo
    createdByUserId?: string | null
  }): Promise<{ entry: CreditEntryView }>

  // C6: writes the order id on the reservation once, so the order-lifecycle subscribers
  // can find it (§6.5). Same order id again is a no-op; a different one is 409.
  // An unknown key answers { linked: false, entryId: null } and writes nothing.
  linkCreditReservationToOrder(input: {
    scope: CommerceScope
    idempotencyKey: string           // the reserve entry's key
    orderId: string
  }): Promise<{ linked: boolean; entryId: string | null }>
}

// Service errors carry a `code` (§9.2). Routes recognise them with the exported duck-typed guards
// `isCustomerCreditServiceError(err)` / `isCustomerPurchaseApprovalServiceError(err)`, which check
// `name` and `code`, never `instanceof` (it fails across bundles in a production build, #8820).

// ---- Phase 4: customerPurchaseApprovalService ----

type ApprovalActor =
  // `customerEntityId` is the company from the customer session. The service does not trust it:
  // it re-reads the user's company from `customer_users` by `actorId` and decides on that.
  | { actorType: 'customer_user'; actorId: string; customerEntityId: string }
  | { actorType: 'staff_user'; actorId: string }

type ApprovalWithdrawActor =
  | ApprovalActor
  | { actorType: 'system'; reason: 'cart_merged' | 'cart_expired' | 'cart_purged' | 'cart_converted_as_quote' }

type ApprovalSlotView = {
  decision: 'pending' | 'approved' | 'rejected' | 'not_required'
  decidedBy: { actorType: 'customer_user' | 'staff_user'; actorId: string } | null
  decidedAt: string | null
  note: string | null
}

type ApprovalView = {
  id: string
  customerId: string
  subjectType: 'cart' | 'quote'
  subjectId: string
  amountGross: Money                // its currency is the subject's currency
  approvalPolicy: 'buyer' | 'merchant' | 'both'
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'withdrawn'   // 'expired' derived once expires_at <= now() (§5.6)
  requestedBy: { actorType: 'customer_user' | 'staff_user'; actorId: string }
  buyer: ApprovalSlotView
  merchant: ApprovalSlotView
  withdrawnReason: 'requester' | 'cart_merged' | 'cart_expired' | 'cart_purged' | 'cart_converted_as_quote' | null
  decidedAt: string | null
  expiresAt: string
  createdAt: string
  updatedAt: string
}

interface CustomerPurchaseApprovalService {
  // No public create route: only cart commands call this, with server-side totals (G3).
  // Idempotent per (subject_type, subject_id) while a request is pending: returns it with created: false.
  requestApproval(input: {
    scope: CommerceScope
    buyer: { customerIds: string[] }   // resolved to the company inside the service (§6.5)
    requestedBy: ApprovalActor         // Release 5 callers pass only 'customer_user' (X7)
    subjectType: 'cart' | 'quote'      // Release 5 callers pass only 'cart' (D-R5-23)
    subjectId: string
    amountGross: Money                 // the subject's goods gross in its currency, stored exactly (§5.6)
    expiresAt?: Date                   // default: now + tenant expiry (14 days, D-R5-27)
  }): Promise<{ approval: ApprovalView; created: boolean }>

  getApproval(input: { scope: CommerceScope; approvalId: string }): Promise<ApprovalView | null>

  // Optional, read-only (rev for cart CA7, RL-65): the buyer checks of requestApproval that end in
  // invalid_buyer, answered as { eligible: false, reason: 'company_required' } instead of thrown.
  // requestApproval runs the same checks, so the two never drift. No write, no event.
  checkRequestEligibility?(input: {
    scope: CommerceScope
    buyer: { customerIds: string[] }
    requestedBy: { actorType: 'customer_user'; actorId: string }
  }): Promise<{ eligible: true } | { eligible: false; reason: 'company_required' }>

  // The pending request for the subject, or null.
  getActiveApprovalForSubject(input: {
    scope: CommerceScope
    subjectType: 'cart' | 'quote'
    subjectId: string
  }): Promise<ApprovalView | null>

  // A requester withdraws their own request; cart commands and sweepers withdraw as 'system'.
  withdrawApproval(input: {
    scope: CommerceScope
    approvalId: string
    actor: ApprovalWithdrawActor
  }): Promise<ApprovalView>

  // The actor's type selects the slot: customer_user → buyer, staff_user → merchant.
  // The optimistic-lock header is checked by the route with `enforceCommandOptimisticLock`
  // before this call (§5.6); the service takes no version field.
  decideApproval(input: {
    scope: CommerceScope
    approvalId: string
    decision: 'approved' | 'rejected'
    actor: ApprovalActor
    note?: string
  }): Promise<ApprovalView>
}
```

The feature check (`customer_groups.approvals.decide`, `customer_groups.portal.approvals.decide`) is the route's job. The service enforces everything that depends on the record: the slot must be required and `pending`, the actor must not be the requester, and a `customer_user` actor's company, read from `customer_users`, must equal the approval's `customer_id`. Decision notes are returned to both sides.

### 6.0 Multiple buyer identities (added 2026-10-05)

A storefront buyer is resolved as their person entity **and** their company entity (`CustomerUser.person_entity_id`, `CustomerUser.customer_entity_id`; SPEC-029 §6, roadmap ADR-7). Memberships can be attached to either one: the module injects group tabs on both `detail:customers.person` and `detail:customers.company`. `customerIds` is therefore accepted alongside the shipped single `customerId`. That is an additive input, and the single-id form stays valid and behaves exactly as today.

- **Groups** are the union of the memberships of every id in `customerIds` (each valid-at-`at`, active, not deleted, same as today), de-duplicated by group.
- **Ordering** of `groupIds`: `priority` descending; on equal priority, a membership of `customerIds[0]` (the person) comes before one of a later id (the company); then the newest membership first, as shipped.
- **Default group**: applied only when none of the ids has an effective membership, the same rule as shipped for one id.
- **Terms** (§6.1) and **assortment** (§6.4) run over that ordered union without any other change. Scalar terms follow it per field; assortment unions every contributing group regardless of order.

**Shipped `ResolvedTerms` differs from the type above (code = current behavior).** #6709 replaced the single `sourceGroupId` with a per-field `sources: Record<field, string | null>` map (`services/customerGroupsService.ts:25-43`), and `explain-terms` reads it per field. Treat the `sources` map as the contract; `sourceGroupId` above is the pre-implementation sketch. Release 5 adds `termsCurrencyCode`, `approvalPolicy`, `allowQuoteRequests` and `requiresPoNumber` to `TERMS_FIELD_NAMES`, so each gets its `sources` entry and its explain-terms row like the five shipped fields. **Sentinel source.** `sources.termsCurrencyCode` may hold the value `'base_currency'` (D-R5-37), which is not a group id. Explain-terms renders it as "organization base currency", and every reader that resolves `sources` values as group ids skips it. The shipped number fields (`approvalRequiredAbove`, `minOrderValue`) keep their `number` type (a STABLE type); callers compare them against their own decimal totals with `compareDecimals` from `@open-mercato/shared/lib/decimal`, never with float arithmetic.

### 6.1 Terms inheritance

`resolveTerms` walks, per field independently: highest-priority group with a non-null value → its ancestors → tenant default. Each field records its `sourceGroupId` so the admin UI can explain *why* a buyer got a given term — the single most common B2B support question.

### 6.1a Tax display mode is derived, not stored (fixed 2026-08-17)

An earlier draft gave `CustomerGroupTerms` its own `tax_display_mode: 'gross' | 'net'` column, independent of `price_kind_id`. A `/om-pre-implement-spec` audit found this created two unreconciled sources of truth: `catalog.CatalogPriceKind.displayMode` (`'including-tax' | 'excluding-tax'`, the field every existing gross/net computation in this codebase actually reads — `catalog`'s own `LineItemDialog.tsx` translates it 1:1) and this module's independent `tax_display_mode`, with no rule for what happens when an admin sets `price_kind_id` to an `excluding-tax` kind while leaving `tax_display_mode` at `'gross'`.

Fixed: `resolveTerms` resolves only `priceKindId` (§5.3). The consumer that needs a gross/net display mode (`ecommerce.storeContextService.resolve()`, spec 3, which already depends on `catalog` for price-kind data) derives it by reading the resolved price kind's `displayMode` and translating `'excluding-tax' → 'net'`, `'including-tax' → 'gross'` — the same translation `LineItemDialog.tsx` already performs. This module has no reason to depend on `catalog` just to duplicate that lookup; `ecommerce` already makes it as part of the same resolution step.

### 6.2 Anonymous and ungrouped buyers

`customerId: null` returns the default group (`is_default = true`) if one exists, otherwise an empty set and tenant-default terms with `allowPurchaseOnAccount: false`. The anonymous buyer's gross/net display mode falls out of §6.1a — derived from whichever price kind the channel binding resolves to for an anonymous request, not from a value returned here. Absence of a group MUST NOT be an error — an anonymous storefront visitor is the common case.

### 6.3 Concurrency Strategy

Every write that changes an account's exposure (`reserveCredit`, `releaseCredit`, `settleCredit`, `adjustCredit` and the undo of an adjust) serializes on the account row (G1, revised 2026-10-26 and 2026-11-19). It runs inside `withAtomicFlush(em, phases, { transaction: true })` on the `EntityManager` the service was built with (§6): it opens a transaction on that `em`, or joins the one that `em` is already in.

**Transaction model.** In Release 5 `reserveCredit` runs as its own transaction. Checkout §7.2 runs each submit step as a separate transaction, and step 4 calls `reserveCredit` through the DI key, with no outer transaction. The service never joins a transaction that runs on a different `EntityManager`; a caller that wants the write inside its own transaction (the adjust command, the order-lifecycle subscribers, quote acceptance) builds the service with `customerCreditServiceFactory(em)` over its transactional `em`.

1. `findOne(CustomerCreditAccount, { id, tenantId, organizationId, deletedAt: null }, { lockMode: LockMode.PESSIMISTIC_WRITE })`. `releaseCredit` and `settleCredit` with a reservation key first read the reserve entry by key, without a lock, only to learn its account; they then take this lock and re-read the entry and its open amount under it;
2. the idempotency lookup by `(tenant_id, idempotency_key)` (§6.5); a replay returns here, still under the lock;
3. `COALESCE(SUM(amount_amount), 0)` over the account's entries, in SQL, restored as `Money` with the account's stored currency and precision (§5.5);
4. for a reserve: refuse when `is_on_hold`, or when `exposure + amount > credit_limit` (`compareMoney(addMoney(exposure, amount), creditLimit) > 0`, all in the account's currency and precision, §5.5);
5. append the entry with `balance_after` computed under the lock.

A parallel caller blocks at step 1 until the first commits, then reads the new sum. No retry loop is needed and no isolation level is requested. This is the Release 4 promotions mechanism (`promotions/lib/promotion-usage-service.ts`, D-R4-12), which replaced the same `SERIALIZABLE` design because `withAtomicFlush` ignores `isolationLevel` when it joins an existing transaction (`packages/shared/src/lib/commands/flush.ts`). The row lock is correct both standalone and when joined. No retry-on-40001 helper is built.

Rules that keep the lock cheap:

- The lock covers only steps 1–5. No gateway or network call runs while it is held (checkout reserves before payment).
- Identity reads (§6.5) run before the lock, through the same `em` (`em.execute`), never through `getConnection().execute` or another connection.
- `checkCredit` takes no lock. It is a hint; only `reserveCredit` decides.
- The amount checked under the lock is the amount appended. `reserveCredit` is a service operation, not a command with interceptors; if a later release wraps it in a command, the check under the lock MUST use the post-interceptor amount, with a regression test for an interceptor that changes it (G25).

**Events after commit.** When the service opened the transaction, it emits its events after that commit. When it joined a caller's open transaction (factory path), it does not emit: it queues the events, and the caller emits them after its own commit through the factory service's `drainPendingEvents(): Array<{ eventId, payload }>`. A rolled-back caller therefore never publishes an event for work that did not happen.

The acceptance gate is the N=20 parallel-reservation test, the same test with each reservation called inside an outer transaction through the factory (kept as a guard), and a real-Postgres run with the pool size equal to the concurrency (§13). All ship with the lock path, before any route (§14).

### 6.4 Assortment scope resolves separately from the scalar terms (amended 2026-09-06)

`ResolvedTerms` originally carried an `assortmentScope` field resolved by §6.1's generic per-field algorithm. That is wrong, and [Buyer-Scoped Catalog Visibility](./2026-08-21-buyer-scoped-catalog-visibility.md) §1.1 shows why: §6.1's rule picks the highest-`priority` group's value and discards the rest, which is correct for a scalar setting (exactly one payment term must win) and incorrect for a **visibility grant**. A buyer in both "Wholesale" (scoped to a bulk-goods category) and "Q3 Preview" (scoped to a launch tag) would see only whichever group happens to carry the higher `priority` integer — a number the operator set to tie-break price rows, not to rank visibility. Adding a second, more permissive group would silently be a no-op.

Fixed: the `assortmentScope` field is **withdrawn** from `ResolvedTerms`, and `resolveAssortmentScope()` (§6) replaces it. It returns an `EffectiveAssortmentScope` — an OR-list of AND-scopes, one branch per contributing group — so grants combine additively regardless of priority. The type and its pure combinators (`matchesOne`, `matchesScope`, `unionScopes`, `intersectScopes`) live in `packages/shared/src/lib/catalog-visibility/`; that spec owns their definition and this one consumes it. Every other `ResolvedTerms` field is untouched and keeps resolving via §6.1 exactly as before — this is a single-field exception, stated once, not a change to the algorithm.

`customerId: null` (anonymous, or no matching groups) returns `{ scope: null, sourceGroupIds: [], sourceCustomerOverrideId: null }` — `null` meaning unrestricted, consistent with §6.2's rule that absence of a group MUST NOT be an error.

**Per-customer overrides resolve in the same call (added 2026-09-16).** A customer's own `CustomerAssortmentOverride` (§5.7) is applied here, inside this method, so that every consumer keeps receiving one finished `EffectiveAssortmentScope` and no caller learns how many sources produced it:

```
branches   = [ ...scopeOfEachMatchingGroup ]
if (override?.grantScope) branches.push(override.grantScope)   // omitted when absent — NEVER pushed as null,
                                                               // which unionScopes reads as "unrestricted source"
unioned    = unionScopes(branches)
buyerScope = intersectScopes(override?.restrictScope ?? null, unioned)
```

The grant widens (one more OR-branch, like an extra group) and the restriction narrows across every branch (the same operator the storefront channel's own scope uses). Setting both to the same scope yields "this customer sees only this," so no `mode` column exists. The override is bounded by the layers above it — `ecommerce` still intersects this result with the channel's own scope, and `require_authentication` short-circuits before this method is called at all — so an override can never reveal what a channel excludes. Full algebra, cache rule and risks: the visibility spec §3.6, §3.7, R8–R10.

### 6.5 Credit lifecycle (added 2026-10-26)

**Identity (G11, D-R5-22).** Credit and approvals belong to the company. From `customerIds` the service picks the first id that is a company entity. For credit, with no company it uses the person. For approvals, a buyer with no company entity (a single person id, or a `CustomerUser` without `customer_entity_id`) is refused with `400 invalid_buyer`: a person-level approval would match no company's buyer-side approvers. The service reads the entity kind by FK id with SQL through its own `em` (`em.execute`), filtered by `tenant_id` and `organization_id` (no import of `customers`, no second connection). Callers pass the ids they already hold: the storefront cart's `customerIds`, or, for carts outside the storefront channel (`pay_link`, `api`, `agent`), the `customerIds` returned by `storeContextService.resolveForBuyer` (SPEC-029). Every channel therefore resolves to the same account. The resolved `customerId` and `creditAccountId` are returned so the caller can snapshot them. `not_permitted` comes from `resolveTerms` over the same `customerIds`: `allowPurchaseOnAccount = false`.

**Reason order of `checkCredit` and `reserveCredit`:** `not_permitted` → `no_account` (no live account in the currency) → `on_hold` → `limit_exceeded` → `ok`.

**Who moves exposure (D-R5-2, hybrid settlement):**

| Entry | Written by | When | Amount |
|---|---|---|---|
| `reserve` | checkout submit, step 4 (`reserveCredit`, `sourceType: 'checkout'`, `sourceId` = session id) | On-account submit, after stock is held and before the document exists | The full payable total (D-R5-24). A refusal leaves no entry and no order behind |
| — (link) | checkout, after the order is created (`linkCreditReservationToOrder`, C6) | Order outcome only | No amount; writes `linked_order_id` |
| `release` | checkout compensation (`releaseCredit`) | A submit step after the reserve fails, before or after document creation | The reservation's open amount |
| `release` | `customer_groups` subscriber on `sales.order.cancelled` | An order with a linked reservation is cancelled (a failed or abandoned payment is compensated by cancelling the order) | The open amount: nothing already settled is released |
| `release` | `customer_groups` subscriber on `sales.order.deleted` (D-R5-CG1) | An order with a linked reservation is deleted and does not exist again | The open amount |
| `reserve` (reinstatement) | `customer_groups` subscribers on `sales.order.revived` and `sales.order.confirmed` (D-R5-CG1, D-R5-CG7, D-R5-CG9) | An order leaves a cancelled status (undo of a cancel, or a revival to any live status) or is restored by the undo of a delete | The released amount (below) |
| `settle` | An integration calling `settleCredit`, or an operator through `/adjust` | A payment is received. **Payments are not settled automatically in Release 5** | The paid amount, rescaled half-up to the account precision (§5.5) |
| `adjust` | Operator, `/adjust` command | Any correction, including manual settlement | Signed, with a required note |

The user documentation states plainly that without an integration calling `settleCredit`, exposure after payment is lowered manually through `/adjust`. Settling at invoice time would be wrong: an unpaid invoice is still exposure. The quote outcome (`request_quote`, D-R5-20) reserves nothing.

**Idempotency (G12).**

1. Same key, same `(amount, currency, sourceType, sourceId)` → the original entry is returned, nothing is written. Amounts are compared with `moneyEquals` after the §5.5 boundary rescale, so `10.004` and `10.00` in a 2-dp account are the same amount.
2. Same key, any difference → `409 idempotency_key_mismatch`. A checkout attempt that re-prices mints a new key.
3. A key whose reservation was released is not reusable: `reserveCredit` returns the original entry with `reserved: false, released: true`.
4. `releaseCredit` writes its entry with the key `release:{reserveKey}`, so a second call is a no-op returning `released: false` and the first entry's id. It releases the open amount; with an open amount of zero (fully settled) it writes nothing.
5. `settleCredit` with `reserveIdempotencyKey` refuses an amount above the reservation's open amount with `400 settle_exceeds_reservation`; the excess is settled on the account level, without the reservation key. A `reserveIdempotencyKey` that names no reservation is refused with `404 reservation_not_found`.
6. `linkCreditReservationToOrder` with the same order id is a no-op; with a different order id it answers `409 idempotency_key_mismatch`; with an unknown key it answers `{ linked: false, entryId: null }`.
7. A reinstatement reserves under `reinstate:{reserveKey}` (the released reservation's key), never under the released key itself (rule 3). A second pass finds that entry and writes nothing; if the entry exists but is not yet linked to the order, the pass links it.
8. `adjust` keys are `adjust:client:{key}` when the client sends `idempotencyKey`, else `adjust:auto:{uuid}`; a replay of a client key returns the original entry.

A redo of an undone adjustment posts a new entry under a fresh `adjust:auto:{uuid}` key. Re-sending the original client key would return the original entry and change nothing (2026-12-17, CG3b).

**Commands, audit and undo (G20).** `adjust` is a command (`customer_groups.credit.adjust`) with an audit entry; its undo appends the inverse entry with `related_entry_id` set to the original and the key `undo:{entryId}`, never a delete. The command writes the ledger entry through `customerCreditServiceFactory` on the command's transactional `em`, so the entry and the audit log commit together. Limit and hold changes are the command `customer_groups.credit_account.update` with an audit entry and an undo (D-R5-CG6, §5.4). `reserve`, `release`, `settle` and the order link are service operations, not undoable from the audit UI; reversal is always the counter-entry above. They write no action-log entry: the ledger row itself, with `created_by_actor_type`, `created_by_user_id`, `source_type`, `source_id` and `idempotency_key`, is their audit trail (D-R5-CG2).

**Order lifecycle (D-R5-CG1, D-R5-CG7, D-R5-CG8).** Persistent subscribers keep the credit hold in step with the order:

- **Release on delete.** `sales.order.deleted` releases the open amount of every reservation linked to the order, exactly like `sales.order.cancelled`. A delivery that arrives after the order exists again (an undo of the delete) does nothing. The audit-log undo of `sales.orders.create` and of `sales.quotes.convert_to_order` removes the order and emits `sales.order.deleted`, and the redo of an undone create emits `sales.order.revived` (step SA4d, #13313). The handlers treat them as a delete and the undo of a delete. A fenced cancellation replay (step SA4c) delivers `sales.order.cancelled` again with the same `transitionId`, and the release is then a no-op (rule 4).
- **Reinstatement on a transition out of a cancelled status.** When an order leaves a cancelled status — the undo of a cancellation, or a revival to any live status (`draft`, `sent`, `confirmed`, `in_fulfillment`, `fulfilled`, `on_hold`, directly or through intermediate statuses) — or is restored by the undo of a delete, each released reservation linked to the order is reserved again. `sales` emits `sales.order.revived` whenever an order leaves a cancelled status (D-R5-CG9, step SA2a); its payload has the shape of the other lifecycle events, `{ id, orderId, tenantId, organizationId, previousStatus, status }`, with `previousStatus` the cancelled status and `status` the live one. The trigger is the order's state, not the event's `previousStatus`: one state-based, idempotent handler subscribes to `sales.order.revived` and `sales.order.confirmed` (the undo of a delete restores the order without a revival), and acts only when the order is live and has a released reservation with no `reinstate:` entry. On an ordinary first confirmation it finds nothing and does nothing.
- **Amount.** The reinstated amount is the amount the release freed (`−release.amount`), not the original reserve amount, so a partial settle is not counted twice.
- **No floor (RL-10, D-CG5b-1).** A lifecycle release frees the reservation's open amount whatever the account's current exposure is. If the order's credit was already lowered by an account-level settle or adjust (one without `reserveIdempotencyKey`), the release takes exposure below zero and the account shows prepaid credit (D-R5-CG3, R9). The reinstatement reserves the amount the release freed, so a cancel followed by its undo leaves the account where it was.
- **Refusal.** A reinstatement goes through `reserveCredit` (`sourceType: 'order'`, `sourceId` = order id), so it can be refused (`limit_exceeded`, `on_hold`, `not_permitted`, `no_account`). A refusal leaves the order live; the subscriber does not undo the order. It calls `reportError` and sends the in-app notification `customer_groups.credit.reinstatement_refused` with a link to the order (§10.2).
- **Ledger note and list exposure.** A lifecycle release writes `note` = `order_cancelled` or `order_deleted`, and the credit panel translates both values (CG4). A reinstatement writes no note. A lifecycle pass changes no credit-account row, and the credit-account list computes `exposure` and `available` from the ledger in its `afterList` hook on every read, a CRUD-cache hit included, so the list shows the new exposure without a cache flush (CG5b).
- **Status read.** The subscriber reads `sales_orders.status` by the order's FK id with SQL through its transaction's `em` (§4.2) and interprets it with `isCancelledOrderStatus`, never with literal status strings. A row that no longer exists counts as not live.
- **Serialization.** Release and reinstatement for one order run inside one transaction that first takes `pg_advisory_xact_lock(hashtextextended('customer_groups_credit_lifecycle:' || orderId, 0))`, then re-reads the order status and the ledger, then writes through `customerCreditServiceFactory(tx)`. A delayed or redelivered event therefore never re-releases a reinstated reservation, nor reinstates credit for an order that was cancelled again.
- **Delivery.** These subscribers are persistent and idempotent. Redelivery after a failure depends on `sales` emitting `sales.order.cancelled`, `.confirmed`, `.deleted` and the new `.revived` as persistent events (`persistent: true`), which ships in step SA2a (D-R5-CG8, D-R5-CG9). Before SA2a lands, delivery is best-effort, a failed release or reinstatement is not retried, and a revival to a status other than `confirmed` is not seen at all; CG5b therefore depends on SA2a (§14). `customer_groups` never subscribes to `sales.order.updated`.

### 6.6 Approval lifecycle (added 2026-10-26)

Every transition is one conditional `UPDATE … WHERE id = ? AND tenant_id = ? AND organization_id = ? AND status = 'pending' …`, with `now()` taken from the database. Zero rows updated means `409 approval_not_pending`, with the current (derived, §5.6) `status`, both slots' decisions and both slots' deciders (`decidedBy`, `decidedAt`) in the body. Under Postgres's default isolation a concurrent update on the same row waits and then re-evaluates its `WHERE` and its `SET` expressions against the committed row, so with policy `both` two simultaneous decisions from different sides still produce the right final status.

| From | To | Actor | Guard (in the `WHERE` or before it) | Event |
|---|---|---|---|---|
| — | `pending` | cart command `cart.approval.request` on behalf of the buyer (`customer_user`) | No pending request for the subject (partial unique index); otherwise the existing one is returned with `created: false`. The insert is `INSERT … ON CONFLICT DO NOTHING` (or runs in a savepoint), followed by a re-read, so a lost race inside a caller's outer transaction does not abort that transaction. Amount from server-side cart totals. Policy snapshotted from `resolveTerms`; the slot the policy leaves out is `not_required`. A buyer with no company is refused with `400 invalid_buyer` (§6.5) | `customer_groups.approval.requested` |
| `pending` | `pending` (one slot decided) | Eligible decider of one side, policy `both` | Slot `pending`; `expires_at > now()`; actor ≠ requester; `customer_user` of the approval's company. Decision `approved` while the other slot is still `pending` | none (the other side was notified at request) |
| `pending` | `approved` | Eligible decider | Same guards; after this decision every required slot is `approved` | `customer_groups.approval.approved` |
| `pending` | `rejected` | Eligible decider of either required side | Same guards; one rejection from either side ends the request | `customer_groups.approval.rejected` |
| `pending` | `expired` | `expire-approvals` job (system) | `expires_at <= now()` | `customer_groups.approval.expired` |
| `pending` | `withdrawn` | The requester (portal withdraw), or the cart as `system` (merged source, expired, purged, converted as a quote; cart K3) | `expires_at > now()`; a `customer_user` actor must be the requester | `customer_groups.approval.withdrawn` |

`approved`, `rejected`, `expired` and `withdrawn` are terminal. Events follow the §6.3 rule: emitted after the service's own commit, or drained and emitted by the caller after its commit on the factory path. Decide and expire use disjoint conditions on `expires_at`, so a decision at the boundary instant either lands or expires, never both. A decision is not undoable: a recorded decision is authoritative, and a mistaken approval is answered by a new request.

**What an approval authorises (D-R5-3).** An `approved` request covers the subject while the subject's goods gross stays at or below `amountGross` in `amountGross.currency.code` (stored as `amount_gross_amount` and `amount_gross_currency_code`). Changed lines at the same or a lower total keep it; a higher total makes the cart re-request, and `Cart.approvalId` moves to the new request while the old one stays `approved` and no longer qualifies. There is no line digest. The policy is opaque to the cart: it reads only the final `status`.

**Out of scope (G24):** per-approver authority limits ("approves up to X") and multi-step approval chains (§15).

---

## 7) Consumer Changes

### 7.1 `catalog` pricing

`PricingContext.customerGroupId?: string | null` becomes `customerGroupIds?: string[]`, and the matcher at `catalog/lib/pricing.ts:66` changes from equality to set membership.

**Ownership split with [Pricing Engine](./2026-08-21-pricing-engine.md) (resolved 2026-09-06).** Both specs touch this type; each owns one half, and neither restates the other's:

| Concern | Owner |
|---|---|
| The `PricingContext` **type shape** — adding `customerGroupIds`, deprecating `customerGroupId`, adding `currencyCode`, and hardening `registerCatalogPricingResolver`'s registry | `2026-08-21-pricing-engine.md` Phase 2. It is `catalog`-internal infrastructure work in the module that owns the resolver. |
| The **group tie-break semantics** those ids resolve under | This spec, §3.2. Group precedence is the `customer_groups` domain rule. |

Pricing Engine's Edge Cases table names its tie-break a *provisional* default *"pending that sibling spec"* — this is that sibling spec, so the rule below is the one to implement, and Pricing Engine's provisional wording is superseded rather than contradicted.

**Tie-break, authoritative.** Resolution is unchanged at first order: `scorePrice`'s specificity score decides, and a matching group row still scores +3 at `catalog/lib/pricing.ts:84`. The second-order rule is what this spec adds — when two or more **equally-scored** rows match by way of *different* groups the buyer belongs to, the row whose group carries the highest `CustomerGroup.priority` wins (§3.2), ties broken by the most recently created membership. This is additive to `scorePrice`'s existing weights; it does **not** reorder them, and per `catalog/AGENTS.md` § Ask First, changing resolver priority semantics is explicitly out of scope for both specs.

**Backward compatibility.** `customerGroupId` is retained as a deprecated optional field for at least one minor version, normalized internally to `[customerGroupId]`. Marked `@deprecated` with a pointer to the replacement, per the deprecation protocol in `BACKWARD_COMPATIBILITY.md`. `PricingContext` is a public type consumed by third-party modules; this is an additive change plus a deprecation, not a break. The `UPGRADE_NOTES.md` entry is authored once, by whichever of the two specs' phases lands first.

### 7.2 `sales` tax resolution

Same substitution in tax-rate matching. `SalesTaxRate.customerGroupId` (the rule side) is unchanged. The rest of the matching, which row applies by address, date and the row's other columns (channel, priority, compound, validity), is specified by the `sales-tax-rates` provider of the tax-providers roadmap (`2026-10-03-tax-providers-roadmap.md`, its Spec 2, still to be written) and applies once the organization selects that provider: `resolveGroups` is its input, this substitution and the precedence of §3.2 stay this spec's rules, and how they combine with the row's `priority` is that provider's specification to state. The tax-rate dialog exposes the `crud-form:sales.sales_tax_rate:fields` spot through its entity ID (issue #6414). The `sales-tax-rates` provider extends that same dialog (tax-providers roadmap ADR-6 and §11).

### 7.3 Admin UI

The catalog price editor and sales tax-rate form replace the free-text UUID input for `customerGroupId` with a group picker sourced from `/api/customer_groups/customer-groups`. A row referencing an id with no matching group renders as an explicit `Unknown group (<uuid>)` error state — it is not hidden, because hiding it is how the orphan problem became invisible in the first place.

**Coupling direction (resolved).** The picker ships as a widget `customer_groups` injects into the `crud-form:catalog.catalog_product_price:fields` and `crud-form:sales.sales_tax_rate:fields` spots (see Widget Injection in `packages/core/AGENTS.md`). `catalog` and `sales` gain **no new `requires` entry** — `pricing.ts:66,84`'s matching logic already only compares against a `customerGroupId[s]` value the caller supplies, so neither module needs a runtime dependency on `customer_groups` to function; `catalog` in particular keeps its current zero-`requires` status. If `customer_groups` is ejected, both forms fall back to their present-day free-text UUID input — no error, no degraded matching behavior, just the loss of the picker convenience and the `Unknown group` explainer. The price API filter (`catalog/api/prices/route.ts`) is unaffected either way; it already accepts a raw UUID.

**Phases 3–4 admin UI (added 2026-10-26, Release 5 scope set 2026-11-19 by D-R5-CG4).** Release 5 ships the terms-form fields with both warnings and the credit panel (account, ledger, adjust). The "no credit account" banner, the account-form pre-fill and the staff approvals page are **deferred to a follow-up**; until then merchant deciders act through the staff approval API (§9).

- **Terms form (Release 5).** Adds `terms_currency_code`, `approval_policy`, `allow_quote_requests` and `requires_po_number`, each with Inherit / explicit value, like `allow_purchase_on_account`. When `approval_required_above` is set on the tenant's **default group**, the form shows a warning that it blocks guest orders and pay-link orders by guests above that amount: a guest cart over the threshold is refused at lock with `409 approval_requires_identified_buyer` (D-R5-12), and pay-link, `api` and `agent` carts get no channel exemption (D-R5-29). When a threshold or minimum order value resolves without a `terms_currency_code`, the form warns that every cart will then require approval and no minimum will be checked (D-R5-4).
- **Credit panel (Release 5).** A tab injected on `detail:customers.company` and `detail:customers.person` with the account, its ledger and the adjust dialog (§17 Epic E). Accounts are created on the company; a person page with a company links to the company's account instead of offering a person-level one. The panel shows `available < 0` explicitly, a warning when `available > credit_limit` (prepaid credit, D-R5-CG3), and the statement that payments are not settled automatically. The adjust dialog sends an `idempotencyKey` per dialog submit. Limit and hold edits run the `customer_groups.credit_account.update` command (D-R5-CG6). On a person page the panel reads the host's primary company; with a company it links to the company page and offers no person-level account; when the host cannot tell (no `customers.companies.view`) it offers none either. The adjust dialog mints its `idempotencyKey` when it opens, reuses it for an identical resubmit and mints a new one when the amount or note changes. A list answer of `403` renders a no-access state, distinct from the empty state (§17 cross-cutting rules). (2026-12-18, CG4)
- **Credit panel extensions (#8421).** Register a render widget on `detail:customer_groups.credit:sections` to append a section after the settlement notice. The host supplies `{ customerId }` for the viewed company or person after a successful account read, including an empty result. Changing customers remounts the section. Loading, failed and forbidden reads expose no section. Each widget declares its own required features and obtains any additional data through scoped APIs.
- **"No credit account" banner and pre-fill (deferred, D-R5-CG4).** The banner of D-R5-5 (customers whose resolved terms allow purchase on account and who have no live account in their resolved `terms_currency_code`) and pre-filling the create form from `default_credit_limit` and `credit_currency_code` ship in a follow-up.
- **Approvals page (deferred, D-R5-CG4).** A staff list of approval requests with a decide dialog for the merchant slot (§17 Epic F) ships in a follow-up. Until it ships, the in-app `customer_groups.approval.requested` notification links to the company's detail page.

### 7.4 `cart` (Phase 4 consumer)

What the cart relies on from this module; the cart spec (`2026-08-14-cart-module.md` §9, §9a, §11) owns the cart side.

- **Terms.** The cart resolves terms through `customerGroupsService.resolveTerms({ customerIds: cart.customerIds, tenantId })` in its totals phase, so every channel is covered. For carts outside the storefront channel, `customerIds` come from `resolveForBuyer` (D-R5-22).
- **`requiresApproval`.** Basis: `totals.grandTotalGrossAmount` (goods after promotions, no delivery). True when the cart's currency differs from `termsCurrencyCode` (fail-closed, D-R5-4), or when the basis exceeds `approvalRequiredAbove`.
- **Gate in `cart.lock`.** Unless `Cart.approvalId` names an approval that is `approved`, in the cart's currency (`amountGross.currency.code`), with `amountGross ≥` the current basis (read live through `getApproval`; the cart compares `serializeMoney(amountGross).amount` with its exact goods-gross string using `compareDecimals`, so a precision change between request and lock cannot throw `CurrencyMismatchError`), the lock refuses with `409 cart_requires_approval`. A guest cart over the threshold is refused with `409 approval_requires_identified_buyer` (D-R5-12). No channel is exempt (D-R5-29). With `purpose: 'quote'` the approval gate and the `min_order_value` check are skipped (D-R5-23); approval of a quote belongs to quote acceptance, outside Release 5.
- **Request.** `cart.approval.request` (route `POST /api/cart/current/request-approval`) calls `requestApproval` with the requester taken from the customer session, never the body, and stores the returned id in `Cart.approvalId`.
- **Withdraw.** Merging a cart away (source side), expiring it or purging it calls `withdrawApproval` with a `system` actor if the request is pending. Locking the cart with `purpose: 'quote'` withdraws a pending request with reason `cart_converted_as_quote`. Conversion leaves an approved request as it is.
- **Call shape.** `requestApproval` takes `buyer: { customerIds: cart.customerIds }` and `amountGross` as a `Money` of the goods gross in the cart currency (`createMoney(goodsGrossExact, await resolveCurrency(…cart.currencyCode…))`), with no separate `currencyCode` (§6, consumer call shapes; RL-13).
- **Signals.** `cart.approval.requested` is a cart state signal with no notification (D-R5-32). A cart subscriber on `customer_groups.approval.*` with `subjectType = 'cart'` maintains `Cart.awaiting_approval_since`.

### 7.5 `checkout` (Phases 3–4 consumer)

What checkout relies on; `2026-03-19-checkout-simple-checkout.md` §7–§8 owns the checkout side.

- **DI.** Checkout resolves `customerGroupsService`, `customerCreditService` and `customerPurchaseApprovalService` with `tryResolve`. Without `customer_groups`, on-account payment and approvals are unavailable; pay links keep working (D-R5-18).
- **Payment methods.** `on_account` is offered when `allowPurchaseOnAccount` is true and a live, not-on-hold account exists in the cart currency; `request_quote` when `allowQuoteRequests` is true (D-R5-20). A PO number is required when `requiresPoNumber` is true (D-R5-28).
- **Approval.** `POST /api/checkout/sessions/current/request-approval` delegates to `cart.approval.request`. The session stores no approval id and reads `Cart.approvalId`; it resumes on the `customer_groups.approval.*` events through its own subscriber. Checkout sends no approval notifications (D-R5-32).
- **Credit at submit.** After `availability.reserve`, as its own step and its own transaction (checkout §7.2 step 4), checkout calls `reserveCredit` with `buyer`, the full payable amount (D-R5-24) as a `Money` in the cart currency (RL-13; no separate `currencyCode`), `sourceType: 'checkout'`, `sourceId` = session id and a key minted per attempt. A refusal aborts with `402 credit_refused`, carrying the `CreditCheck.reason`; the buyer is offered prepayment or, where allowed, `request_quote`, never switched automatically. After the order is created it calls `linkCreditReservationToOrder` (C6); any later compensation calls `releaseCredit`. The quote outcome reserves nothing.

---

## 8) Migration & Backward Compatibility

### 8.1 No foreign key in this release

`catalog_product_prices.customer_group_id` and `sales_tax_rates.customer_group_id` remain plain nullable UUIDs. Adding a FK would fail the migration on any tenant that has been using invented ids, and would change effective prices for the rest.

### 8.2 Orphan reconciliation

A CLI command `yarn mercato customer-groups:reconcile [--tenant <id>] [--adopt]` reports every distinct `customer_group_id` referenced by price rows or tax rates with no matching group, including affected row counts and a sample. With `--adopt` it creates a placeholder inactive group per orphan id (`code: orphan-<short-uuid>`, `is_active: false`, priority at the bottom) so the operator can rename and activate rather than re-key every row.

The same report is surfaced in the admin UI as a banner on the groups list while orphans exist.

### 8.3 Sequencing

Adding the FK constraint is explicitly out of scope and requires its own spec once tenants have run reconciliation.

### 8.4 Phases 3–4 (added 2026-10-26)

Everything Phases 3–4 add is additive. Nothing shipped in #6709 is renamed or removed.

| Surface | Change | Classification |
|---|---|---|
| DI keys | New `customerCreditService`, `customerCreditServiceFactory`, `customerPurchaseApprovalService`, `customerPurchaseApprovalServiceFactory` with their own exported interfaces (§6). `CustomerGroupsService` gains no method (G26) | Additive |
| Types | `ResolvedTerms` gains optional `termsCurrencyCode`, `approvalPolicy`, `allowQuoteRequests`, `requiresPoNumber` and optional `sources` entries for them; the new `NormalizedResolvedTerms` / `NormalizedResolvedTermsSources` types carry the four as required. `sources.termsCurrencyCode` may hold the sentinel `'base_currency'` (§6.0). `resolveTerms` input gains optional `organizationId`. Additive for callers. `CustomerGroupsService.resolveTerms` keeps returning `ResolvedTerms`, so an override written before Release 5 and existing `ResolvedTerms` annotations keep type-checking (guarded by `customerGroupsService.typecheck.ts`); module consumers pass the result through `normalizeResolvedTerms`, which returns a `NormalizedResolvedTerms` with the four fields filled by their tenant defaults and a `null` source. An override should still return the four fields and handle `organizationId`. Recorded in `UPGRADE_NOTES.md` | Additive (override note) |
| DB | New tables `customer_credit_accounts`, `customer_credit_ledger_entries`, `customer_purchase_approvals`, `customer_purchase_approval_email_deliveries`; every money value is a `MoneyColumns` embed of three columns (`<prefix>amount` numeric, `<prefix>currency_code` text, `<prefix>currency_decimal_places` integer; prefixes `credit_limit_`, `amount_`, `balance_after_`, `amount_gross_`, §5.4–§5.6, RL-13); four nullable columns on `customer_group_terms`, no data backfill (null = inherit, tenant defaults per §5.3). Every schema migration has a real `down()` | Additive |
| Encryption-map backfill | Three `buildEncryptionMapBackfillSql` migrations (from `@open-mercato/shared/lib/encryption/migration-backfill`), each with an empty `down()`, precedent `customers/migrations/Migration20261030195138_customers.ts`: `customer_groups:customer_credit_account` → `hold_reason`; `customer_groups:customer_credit_ledger_entry` → `note`; `customer_groups:customer_purchase_approval` → `buyer_decision_note`, `merchant_decision_note`. Without them, tenants that existed before the upgrade store these notes in plaintext | Additive |
| Event ids and payloads | §10's `credit.reserved`, `.released`, `.settled`, `.adjusted`, `.limit_exceeded` and `approval.*` ids and their payload types become FROZEN when Phase 3 / Phase 4 ships. Payloads may only gain optional fields afterwards. `credit_account.*` is not declared in Release 5 (D-R5-CG2) | Additive, then frozen |
| Notification type ids | `customer_groups.credit.limit_exceeded`, `customer_groups.credit.reinstatement_refused`, `customer_groups.approval.requested` (§10) | Additive, then frozen |
| Commands | `customer_groups.credit.adjust`, `customer_groups.credit_account.update` (D-R5-CG6) | Additive |
| Schedules | `expire-approvals` (per tenant) and `credit-exposure-audit` (per organization) (§11) are registered by `seedDefaults` for new tenants, by `onOrganizationCreated` for new organizations (audit only), and by the module upgrade actions `customer_groups.register-approval-expiry-schedule` and `customer_groups.register-credit-exposure-audit-schedule` for existing ones (#8822) | Additive |
| Module dependency | Credit accounts resolve their currency with `resolveCurrency`, which reads `currencyPrecisionService` (`currencies` module) and has no ISO fallback; without it, or without an active currency row, `POST …/credit-accounts` answers `400 credit_currency_unsupported` (RL-13, §5.4). The former "2 dp assumed" fallback never shipped, so nothing existing changes | Deployment requirement |
| Environment | Approval e-mails need `PLATFORM_PORTAL_BASE_URL` in production (§10.2). Documented in `UPGRADE_NOTES.md` and `apps/mercato/.env.example` (mirrored into the create-app template) | Deployment requirement |
| Operator settings | `ModuleConfigService` keys `customer_groups.approval_expiry_days`, `customer_groups.approval_emails_enabled` and `customer_groups.approval_email_locale` (tenant row, with a global row as the instance default), documented in the user docs (`apps/docs/docs/user-guide/customers/purchase-approvals.mdx`) | Additive |
| ACL features | Five staff features, two portal features (§9.1) | Additive, then frozen |
| API routes | New staff routes under `/api/customer_groups/customer-groups/`, new portal routes under `/api/customer_groups/portal/` (§9) | Additive |
| Behaviour | Thresholds already stored on groups start to apply: Phase 2 stored `approval_required_above` and `min_order_value` but nothing read them. A threshold with no `terms_currency_code` is read in the organization's base currency (D-R5-37), so a single-currency tenant keeps working without a data change; carts in other currencies require approval (D-R5-4). Only an organization without a base currency sees every cart require approval. Recorded in `UPGRADE_NOTES.md` | Behaviour change, documented |

**Grants on existing tenants.** `setup.ts` grants apply to new tenants. Since #12151, `yarn mercato db migrate` also grants a module's newly added staff `defaultRoleFeatures` once to existing tenants, unless `OM_AUTO_GRANT_MODULE_ROLE_FEATURES=false`. `employee` therefore gets `customer_groups.credit.view` and `customer_groups.approvals.view` without a manual step.

That auto-grant does not cover `defaultCustomerRoleFeatures`. An existing tenant's portal `buyer` role gets `customer_groups.portal.approvals.view` only from `yarn mercato auth sync-role-acls`, which since #5900 also merges portal role defaults. The create-app Docker init runs it with `--if-changed`, so those deployments pick it up on the next start. A `portal_admin` (`isPortalAdmin`) already passes every portal feature check before the sync. The sync adds the two portal features to its role so that they also appear in its session's `resolvedFeatures`.

After upgrading, run:

```bash
yarn mercato auth sync-role-acls
yarn mercato customer_accounts sync-customer-role-acls
```

The first command covers staff roles (needed only when the auto-grant is off) and portal roles. The second does the portal half alone and is redundant after the first. Both steps are listed in the CG7 upgrade-notes fragment (`upgrade-notes/unreleased/`). The approval-expiry action has its own fragment (2026-12-19); the credit-exposure-audit action is in CG5a's fragment.

**Upgrade-notes fragments Phases 3–4 ship** (`upgrade-notes/unreleased/`, never `UPGRADE_NOTES.md` itself) (each in the step that introduces it, §14): the `ResolvedTerms` override note (four fields, `organizationId`, the `'base_currency'` sentinel); the behaviour change of stored thresholds; the ACL sync step; the schedule upgrade action; the `PLATFORM_PORTAL_BASE_URL` requirement.

---

## 9) API Contracts

All admin CRUD routes use `makeCrudRoute`, export `openApi`, validate with Zod, and support optimistic locking via `updated_at` per root `AGENTS.md`. The credit-account update action is bound to the command `customer_groups.credit_account.update` (D-R5-CG6), not a plain entity write. Action routes (`adjust`, `decide`, `withdraw`) are command routes that export `openApi` and validate with Zod. Every `ids` filter is validated as a list of uuids (invalid values answer `400`, never `500`), and every list caps `pageSize` at 100. Shipped routes live under the module prefix `/api/customer_groups/customer-groups/` (`api/customer-groups/` in the module); the new rows use the same prefix (G17).

**Money on the wire (RL-13, §5.5).** Every amount in a request or response of the Phase 3–4 routes is a `MoneyInput` object `{ amount: string, currencyCode: string }`, never a bare number or decimal string. Requests validate it with `moneyInputSchema` (the amount must be a decimal string; a JSON number answers `400`) and turn it into a `Money` by the §5.5 route boundary rule (`resolveMoney` on account create, `createMoney` in the stored account currency otherwise); responses write it with `serializeMoney`. Precision and symbol for display come from `/api/currencies/currencies`. The shipped terms routes keep their decimal-string fields (§5.3, exempt). The OpenAPI schemas of the new routes declare these fields with the shared `moneyInputSchema`.

| Method | Path | Feature |
|---|---|---|
| GET/POST | `/api/customer_groups/customer-groups` | `customer_groups.groups.view` / `.manage` |
| GET/PUT/DELETE | `/api/customer_groups/customer-groups/:id` | idem |
| GET/POST | `/api/customer_groups/customer-groups/memberships` | `customer_groups.memberships.view` / `.manage` |
| PUT/DELETE | `/api/customer_groups/customer-groups/memberships/:id` | idem |
| GET/PUT | `/api/customer_groups/customer-groups/:id/terms` | `customer_groups.terms.view` / `.manage` |
| GET/POST/PUT | `/api/customer_groups/customer-groups/credit-accounts` | `customer_groups.credit.view` / `.manage`. The module's CRUD convention: no `[id]` segment; detail is `GET ?id=`, PUT carries the id in the body. List filters `id`, `customerId`, `currencyCode`, `isOnHold`, `ids`; returns `currencyCode`, `creditLimit`, `exposure` and `available` per row (the three amounts as `MoneyInput`; one batched `getAccountExposures` query) and `updated_at`. POST body `{ customerId, creditLimit: MoneyInput, isOnHold?, holdReason? }`: the account currency is `creditLimit.currencyCode`. POST refuses an existing live account (`409 credit_account_exists`) and a currency `resolveCurrency` cannot resolve or without 2 minor units (`400 credit_currency_unsupported`). PUT edits `creditLimit` (a `MoneyInput` in the account's currency, otherwise `400 invalid_amount`), `isOnHold`, `holdReason` through the `customer_groups.credit_account.update` command, optimistic lock via `CrudForm`, and answers `{ ok: true }` |
| GET | `/api/customer_groups/customer-groups/credit-accounts/missing` | **Deferred (D-R5-CG4).** `customer_groups.credit.view`. The D-R5-5 banner: customers allowed on account with no account in their terms currency, with count |
| GET | `/api/customer_groups/customer-groups/credit-accounts/:id/ledger` | `customer_groups.credit.view`. Read-only, newest first, `pageSize ≤ 100`. Each row's `amount` and `balanceAfter` are `MoneyInput`. Each row also carries `orderId`: the entry's `linked_order_id`; otherwise `source_id` when `source_type = 'order'`; otherwise the `linked_order_id` of the reservation its `related_entry_id` names; otherwise `null`. A release entry therefore shows the order its reservation belongs to (§17 US-E1). Additive, 2026-12-18 (CG4) |
| POST | `/api/customer_groups/customer-groups/credit-accounts/:id/adjust` | `customer_groups.credit.adjust`. Body `{ amount: MoneyInput, note: string, idempotencyKey?: string }`, the amount signed and in the account's currency at its precision (otherwise `400 invalid_amount`); runs the `customer_groups.credit.adjust` command under the row lock (§6.3) |
| GET | `/api/customer_groups/customer-groups/approvals` | `customer_groups.approvals.view`. Organization-scoped list; filters `status`, `customerId`, `subjectType`, `ids`; returns `ApprovalView` with `updatedAt` and `amountGross` as `MoneyInput` (every approval route, staff and portal, serializes it the same way). Pending first, then newest. A `pending` row past `expires_at` is listed, filtered and ranked as `expired` (§5.6): `status=pending` matches only rows with `expires_at > now()`, `status=expired` also matches pending rows past `expires_at`, and "pending first" puts only those live pending rows first. The portal list ranks the same way |
| GET | `/api/customer_groups/customer-groups/approvals/:id` | `customer_groups.approvals.view`. One `ApprovalView`, organization-scoped; unknown or other-organization ids answer `404` |
| POST | `/api/customer_groups/customer-groups/approvals/:id/decide` | `customer_groups.approvals.decide`. Body `{ decision: 'approved' \| 'rejected', note?: string }` plus the optimistic-lock header; decides the merchant slot |
| GET | `/api/customer_groups/customer-groups/reconcile` | `customer_groups.groups.manage` |

There is no create route for approvals (requests come only from cart commands with server-side totals), no update or delete route for approvals, and no delete route for credit accounts.

**Portal routes (Phase 4, D-R5-1, G5).** Release 5 sells API-only, so a buyer-side approver acts through these routes. `requireCustomerAuth` and `requireCustomerFeatures` are page metadata, so these API routes follow the platform pattern for portal API routes: `requireAuth: false` in the route metadata, and the handler authenticates the customer session and checks the portal feature itself (customer RBAC, wildcard-aware), answering `401` without a session and `403` without the feature. Each takes the customer user and company from the customer session (never from the body), exports `openApi`, and is scoped to the session's tenant, organization and company. A request for an approval the caller cannot see (another company's, or, for a caller without the decide feature, another user's) answers `404`, the same body as an unknown id.

| Method | Path | Portal feature | Notes |
|---|---|---|---|
| GET | `/api/customer_groups/portal/approvals` | `customer_groups.portal.approvals.view` | Holders of `…decide` see their company's requests; others see only requests they made. Pending first, `pageSize ≤ 100` |
| GET | `/api/customer_groups/portal/approvals/:id` | `customer_groups.portal.approvals.view` | Same visibility rule |
| POST | `/api/customer_groups/portal/approvals/:id/decide` | `customer_groups.portal.approvals.decide` | Body `{ decision, note? }` plus the optimistic-lock header; decides the buyer slot |
| POST | `/api/customer_groups/portal/approvals/:id/withdraw` | `customer_groups.portal.approvals.view` | Requester only: `404` when the request is not visible to the caller, `403 approval_withdraw_forbidden` when it is visible but the caller is not the requester. No optimistic-lock header; the §6.6 conditional update is the guard |

`POST /api/customer_groups/customer-groups` returns `{ id, isDefault }`. When `isDefault: true` was requested but the default promotion lost a concurrent race, the group is still created (201) and the response carries `isDefault: false`; the admin UI warns about it.

The ledger has no update or delete route. Corrections go through `/adjust`, which appends a compensating entry.

### 9.1 ACL features (`acl.ts`)

```typescript
export const features = [
  { id: 'customer_groups.groups.view',       title: 'View customer groups' },
  { id: 'customer_groups.groups.manage',     title: 'Manage customer groups' },
  { id: 'customer_groups.memberships.view',  title: 'View group memberships' },
  { id: 'customer_groups.memberships.manage',title: 'Manage group memberships' },
  { id: 'customer_groups.terms.view',        title: 'View commercial terms' },
  { id: 'customer_groups.terms.manage',      title: 'Manage commercial terms' },
  { id: 'customer_groups.credit.view',       title: 'View credit accounts' },
  { id: 'customer_groups.credit.manage',     title: 'Manage credit limits',      dependsOn: ['customer_groups.credit.view'] },
  { id: 'customer_groups.credit.adjust',     title: 'Post credit adjustments',   dependsOn: ['customer_groups.credit.view'] },
  { id: 'customer_groups.approvals.view',    title: 'View purchase approvals' },
  { id: 'customer_groups.approvals.decide',  title: 'Decide purchase approvals', dependsOn: ['customer_groups.approvals.view'] },
  // Portal features (customer RBAC, granted through defaultCustomerRoleFeatures)
  { id: 'customer_groups.portal.approvals.view',   title: 'View purchase approvals (portal)' },
  { id: 'customer_groups.portal.approvals.decide', title: 'Decide purchase approvals (portal)', dependsOn: ['customer_groups.portal.approvals.view'] },
]
```

The snippet is abridged: as in the shipped `acl.ts`, every entry also carries `module: 'customer_groups'`, and each shipped `.manage` feature `dependsOn` its `.view`.

`credit.manage` (change the limit, through the audited `customer_groups.credit_account.update` command) and `credit.adjust` (move the balance) are separate on purpose — they are different kinds of financial authority and tenants will want to grant them to different roles.

**Grant plan (`setup.ts`, D-R5-7, least privilege):**

```typescript
defaultRoleFeatures: {
  superadmin: ['customer_groups.*'],
  admin: ['customer_groups.*'],
  employee: [/* shipped view features */, 'customer_groups.credit.view', 'customer_groups.approvals.view'],
},
defaultCustomerRoleFeatures: {
  portal_admin: ['customer_groups.portal.approvals.view', 'customer_groups.portal.approvals.decide'],
  buyer: ['customer_groups.portal.approvals.view'],   // own requests: view and withdraw
  // viewer: nothing
},
```

`credit.manage`, `credit.adjust` and `approvals.decide` stay with `admin` or are granted by hand. Existing tenants run the two sync commands of §8.4.

### 9.2 Error codes (added 2026-10-26)

Error bodies use the platform shape `{ error: <translated message>, code: <code>, … }`; the message comes from `customer_groups.errors.<code>`. Routes map service errors with the duck-typed guards of §6, never `instanceof`.

| Code | HTTP | Raised by | Meaning |
|---|---|---|---|
| `not_permitted` | — (reason) | `checkCredit`, `reserveCredit` | Resolved terms do not allow purchase on account. Returned as `CreditCheck.reason`, not thrown; checkout maps any refusal to `402 credit_refused` carrying the reason |
| `no_account` | — (reason) | idem | No live credit account in the currency (D-R5-5) |
| `on_hold` | — (reason) | idem | The account is on hold |
| `limit_exceeded` | — (reason) | idem | `exposure + amount > credit_limit` under the lock; also emits `customer_groups.credit.limit_exceeded` |
| `idempotency_key_mismatch` | 409 | `reserveCredit`, `settleCredit`, `adjustCredit`, `linkCreditReservationToOrder` | The key was used with different inputs or another order (§6.5) |
| `settle_exceeds_reservation` | 400 | `settleCredit` | The settle amount is above the reservation's open amount |
| `reservation_not_found` | 404 | `settleCredit` | `reserveIdempotencyKey` names no reservation (§6.5 rule 5) |
| `invalid_amount` | 400 | `reserveCredit`, `settleCredit`, `adjustCredit`, `/adjust`, credit-account PUT | A `reserve` or `settle` amount not greater than zero, an `adjust` of zero; on a route, also a body amount that is not a valid `MoneyInput` (a JSON number or a non-decimal string), is in another currency than the account, or has more decimals than the account precision (§5.5) |
| `invalid_buyer` | 400 | credit service methods, `requestApproval`, `/adjust` | `customerIds` empty or naming no customer of the scope; for approvals, a buyer with no company (§6.5) |
| `no_account` | 422 | `settleCredit`, `adjustCredit`, `/adjust` | No live credit account in the currency. For `checkCredit` / `reserveCredit` it is a reason, not an error (row above) |
| `credit_account_exists` | 409 | `POST …/credit-accounts` | A live account already exists for the customer and currency |
| `credit_currency_unsupported` | 400 | `POST …/credit-accounts` | `resolveCurrency` cannot resolve the currency, or its `decimalPlaces` is not 2 (D-R5-CG5, RL-13) |
| `approval_not_found` | 404 | approval reads, decide, withdraw | Unknown id, or not visible to the caller |
| `approval_not_pending` | 409 | decide, withdraw, expiry | The request, or the caller's slot, is no longer `pending` (decided, `not_required`, expired, withdrawn). Body carries `status`, `buyerDecision`, `merchantDecision` and both slots' deciders (`decidedBy`, `decidedAt`). A request past `expires_at` the job has not yet processed reports `status: 'expired'` (§5.6) |
| `approval_self_decision_forbidden` | 403 | decide | The actor is the requester (G24) |
| `approval_withdraw_forbidden` | 403 | portal withdraw | The request is visible to the caller, who is not the requester |
| optimistic-lock conflict | 409 | decide, credit account PUT, terms PUT | The standard platform conflict body; the client shows `surfaceRecordConflict` |

A portal request for another company's approval answers `404` with the unknown-resource body, never `403`, so it does not disclose that the id exists.

---

## 10) Events

```typescript
'customer_groups.group.created' | '.updated' | '.deleted'
'customer_groups.membership.added' | '.removed' | '.expired'
'customer_groups.terms.updated'
'customer_groups.credit.reserved' | '.released' | '.settled' | '.adjusted' | '.limit_exceeded'
'customer_groups.approval.requested' | '.approved' | '.rejected' | '.expired' | '.withdrawn'
'customer_groups.assortment_override.created' | '.updated' | '.deleted' | '.expired'
```

**Shipped on `develop` (2026-10-05):** `customer_groups.group.created|updated|deleted`, `customer_groups.membership.added|removed|expired`, `customer_groups.terms.updated` (`events.ts:4-10`). Everything else above is unshipped Phase 3–5 scope. **Later (D-R5-CG2):** `customer_groups.credit_account.put_on_hold` and `.released_from_hold` are not declared in Release 5; they may be added with the follow-up that gives them a consumer, emitted by the `customer_groups.credit_account.update` command. `customer_groups.membership.expired` is **declared but never emitted**; no worker or subscriber produces it. Consumers MUST therefore bound their membership-derived caches by TTL rather than rely on that event, until an expiry job emits it (§11). `terms.updated` and `group.*` carry `groupId` and no `customerId` (`lib/groupEvents.ts:19-49`). Consumers that cache per buyer need a per-group tag (for example `customer-group:{groupId}`) to honor the "every member of the group" duty below.

`customer_groups.membership.added` and `.removed` MUST invalidate any cached buyer context and any price cache keyed on that customer — see R2. `customer_groups.terms.updated` carries the same duty for every member of the group, since a terms change alters their resolved pricing.

`customer_groups.assortment_override.*` carries the same duty for catalog visibility: it MUST invalidate the cached buyer context, the cached "does this customer have an override" probe (visibility spec §3.7) and any storefront cache entry keyed on that buyer's `assortmentScopeHash`. It is also a buyer-identity-class change for `cart`, which re-runs its whole-cart re-visibility pass on it exactly as it does on a membership change (`2026-08-14-cart-module.md` §5.2 trigger 2) — otherwise an override's `valid_until` would be the one buyer-side change that reaches checkout unchecked.

### 10.1 Phases 3–4 payloads (added 2026-10-26)

Every new payload carries `tenantId` and `organizationId` (D-R5-32) and no personal data: no names, e-mails or notes, consistent with checkout's redaction rule (user ids are identifiers, not personal data). Amounts are `MoneySnapshot` objects `{ amount, currencyCode, currencyDecimalPlaces }` written with `snapshotMoney` (trusted messages, RL-13, §5.5); subscribers read them with `restoreMoney`, and webhooks deliver the same shape. Snapshot keys may be added, never renamed or removed. Events are emitted after the writing transaction commits; on the factory path the caller emits them after its own commit (§6.3).

**Credit entry events (D-R5-CG2).** `credit.reserved`, `.released`, `.settled` and `.adjusted` are declared and emitted, one per newly written ledger entry of that type: a reinstatement emits `credit.reserved`, the undo of an adjust emits `credit.adjusted`. An idempotent replay writes nothing and emits nothing. They are available to webhooks; no Release 5 module subscribes.

```typescript
import type { MoneySnapshot } from '@open-mercato/shared/lib/money'

type CreditEntryEventPayload = {   // credit.reserved | .released | .settled | .adjusted
  tenantId: string; organizationId: string
  creditAccountId: string; customerId: string; currencyCode: string   // the account's currency
  entryId: string; amount: MoneySnapshot; exposureAfter: MoneySnapshot
  sourceType: 'checkout' | 'order' | 'invoice' | 'payment' | 'manual'; sourceId: string | null
  relatedEntryId: string | null; linkedOrderId: string | null
}

type CreditLimitExceededPayload = {   // credit.limit_exceeded, emitted on a refused reserveCredit
  tenantId: string; organizationId: string
  creditAccountId: string; customerId: string; currencyCode: string   // the account's currency
  requestedAmount: MoneySnapshot; exposure: MoneySnapshot; creditLimit: MoneySnapshot   // requestedAmount after the §5.5 rescale
  sourceType: 'checkout' | 'order'; sourceId: string
}

type ApprovalEventPayload = {   // approval.requested | .approved | .rejected | .expired | .withdrawn
  tenantId: string; organizationId: string
  // Portal SSE audience (required, D-R5-6, C3): CustomerUser ids of the requester (when a customer_user
  // of the approval's company) and of the company's users holding customer_groups.portal.approvals.decide.
  // At most 100 deciders. Never empty: with no recipient it is ['00000000-0000-0000-0000-000000000000'],
  // so the portal stream never falls back to delivering to the whole organization.
  recipientUserIds: string[]
  approvalId: string; customerId: string
  subjectType: 'cart' | 'quote'; subjectId: string
  amountGross: MoneySnapshot   // its currencyCode is the subject's currency
  approvalPolicy: 'buyer' | 'merchant' | 'both'
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'withdrawn'
  buyerDecision: 'pending' | 'approved' | 'rejected' | 'not_required'
  merchantDecision: 'pending' | 'approved' | 'rejected' | 'not_required'
  requestedBy: { actorType: 'customer_user' | 'staff_user'; actorId: string }
  decidedBy?: { actorType: 'customer_user' | 'staff_user' | 'system'; actorId: string | null }
  withdrawnReason?: 'requester' | 'cart_merged' | 'cart_expired' | 'cart_purged' | 'cart_converted_as_quote'
}
```

`approval.*` events are declared with `portalBroadcast: true` (D-R5-6) and are available to webhooks. The portal stream scopes delivery by tenant, organization and `recipientUserIds` (`customer_accounts/api/portal/events/stream.ts`), so only the listed users of the approval's company receive an event; another company's users of the same organization never do. Every emitter (the service, the expiry job, withdraw by the cart) computes the audience with one shared helper. Release 5 checks the portal feature once per company user, within the cap of 100; a batched RBAC check is a follow-up (#8461). `cart` and `checkout` subscribe to them persistently and idempotently to resume or clear their subject (cart §11, checkout §8.2); `customer_groups` imports neither (§4.2).

### 10.2 Notifications and e-mail (added 2026-10-26)

`customer_groups` is the only module that notifies about approvals (D-R5-32). `cart.approval.requested` and `checkout.session.approval_*` are state signals with no notification.

**In-app notification types** (declared in `customer_groups/notifications.ts`, i18n under `customer_groups.notifications.*`; staff recipients only, since in-app notifications reach `recipient_user_id`):

| Type id | Trigger | Recipients |
|---|---|---|
| `customer_groups.credit.limit_exceeded` | `credit.limit_exceeded`; also the `credit-exposure-audit` worker for a drifting account whose exposure is above its limit | The company's `account_manager` (`customers.CustomerEntityRole`); without one, or when that user is deleted or belongs to another organization (the notification service refuses the recipient), staff holding `customer_groups.credit.manage` in the organization. Links to the Credit tab of the company page (`/backend/customers/companies-v2/{customerId}?tab=customer_groups.injection.credit-panel`), or of the person page (`people-v2`) for an account held by a person, when `customers` is enabled; no link otherwise. A refusal with `sourceType: 'order'` is a reinstatement (§6.5) and is notified only as `credit.reinstatement_refused`. The body shows the amounts exactly as stored and no customer name. One card per credit account; a later refusal or audit finding refreshes it. |
| `customer_groups.credit.reinstatement_refused` | A refused reinstatement (§6.5, D-R5-CG1), any reason | Same recipients as `credit.limit_exceeded`. Links to the order. For a `limit_exceeded` refusal it replaces the `credit.limit_exceeded` notification for that order, so the operator gets one notification |
| `customer_groups.approval.requested` | `approval.requested` with policy `merchant` or `both`, and the request is still pending | Staff holding `customer_groups.approvals.decide` in the organization. Links to the company's detail page until the staff approvals page ships (D-R5-CG4) |

**E-mail to buyer-side users** through the shared `sendEmail` pipeline, with templates and i18n in this module:

| Trigger | Recipients |
|---|---|
| `approval.requested` with policy `buyer` or `both` | Every `CustomerUser` of the approval's company holding `customer_groups.portal.approvals.decide`, except the requester (at most 100, the §10.1 audience cap) |
| `approval.approved`, `.rejected`, `.expired` | The requester, when a `customer_user` |

The e-mail link points into the customer portal, built with `urlForCustomerOrg` (`customer_accounts/lib/customerUrl.ts`). That helper requires `PLATFORM_PORTAL_BASE_URL` in production and throws without it, so the variable is a deployment requirement of this feature (§8.4). Before sending a `requested` e-mail the subscriber re-reads the request and skips it when it is no longer pending. Each sent e-mail is recorded in the delivery ledger (§5.6a), so a redelivered event does not send it twice. A failed send calls `reportError`.

**Re-check and failures (CG8).** Before either channel of `approval.requested` runs, the subscriber reads the request through `customerPurchaseApprovalService.getApproval`; when it is missing or no longer `pending` (derived expiry included), it sends neither the notification nor the e-mails. A failed recipient lookup, send or notification is reported and the subscriber rethrows, so the persistent bus redelivers; the ledger then sends only to recipients without a row. Recipient queries are scoped to the approval's tenant and organization, take active, non-deleted users ordered by id, and decrypt the address (`customer_accounts:customer_user`) before sending; a value that is not an address is skipped and reported.

**Rendering (CG8).** The notification body and every e-mail show `amountGross` as `{amount} {currencyCode}`, the amount exactly as stored. E-mails are written in the tenant's `customer_groups.approval_email_locale` when it names a locale the platform serves, otherwise in the platform locale (`OM_FORCE_LOCALE`, else the default); portal users carry no language of their own. The e-mail links to the portal root of the approval's organization. The staff notification links to the company page (`/backend/customers/companies-v2/{customerId}`) when the `customers` module is enabled, and carries no link otherwise. The decision note is not in the e-mail; portal users read it in the portal (RL-35).

E-mail is on by default and can be switched off per tenant through `ModuleConfigService` (key `customer_groups.approval_emails_enabled`), for integrators who notify through their own storefront (D-R5-6). Every eligible decider is notified; the first decision closes the slot (§6.6). A notification for a staff requester (`approval.decided`) is not declared in Release 5, because no Release 5 path creates a staff-requested approval (X7).

A blocked B2B checkout that nobody is told about becomes a support ticket; that is why `limit_exceeded` notifies.

---

## 11) Background Jobs

| Job | Cadence | Purpose |
|---|---|---|
| `expire-memberships` | hourly | Emit `.expired` for memberships whose `valid_until` has passed; invalidate caches |
| `expire-approvals` | hourly | Transition `pending` approvals past `expires_at` to `expired` with the §6.6 conditional update (`status = 'pending' AND expires_at <= now()`, database clock), per tenant in batches of 200. Emits `customer_groups.approval.expired` (with `recipientUserIds`) once per row actually updated; a row a concurrent decision won is skipped silently. Safe to re-run |
| `credit-exposure-audit` | daily (cron `0 3 * * *`) | Queue worker (`packages/queue/AGENTS.md`), one job per organization, idempotent. Recomputes `COALESCE(SUM(amount_amount), 0)` per account and compares it with the `balance_after_amount` of the entries at the latest `created_at`; the account is drifting when none of them equals the sum (entries written in the same millisecond tie, and `id` does not order them; a tied entry that happens to equal the sum hides that run's drift until the next write). `created_at` is set by the application clock; the account row lock serializes writes, so the order holds unless app-node clocks differ by more than the gap between two writes to one account. Sum and balances are read in one SQL statement per page of 200 accounts, so a concurrent write is never read as drift. The job never writes to the ledger and never emits `credit.limit_exceeded`. Both are restored as `Money` with the account's stored currency and precision (§5.5). An account without entries has zero exposure and no balance row to compare. Meaningful because §6.3 writes `balance_after` under the row lock. Drift means a bug, so each drifting account is logged and passed to `reportError`; the job logs the counts (accounts read, drifting, notified, failed) at the end of the run. A drifting account whose exposure is above its limit also gets the `credit.limit_exceeded` notification (§10.2). An on-demand "run now" trigger as a `ProgressJob` from the credit list, with the list of drifting accounts, is deferred to the follow-up of D-R5-CG4 |

**Registration.** One helper (`lib/scheduling.ts`) registers both schedules: `seedDefaults` calls it for a new tenant, and `onOrganizationCreated` registers the `credit-exposure-audit` schedule for each organization added later. Existing installations run two module-owned upgrade actions (0.12.0, #8822): `customer_groups.register-approval-expiry-schedule` once per tenant and `customer_groups.register-credit-exposure-audit-schedule` once per organization. Each skips a schedule that already exists, so a schedule an operator disabled stays disabled. The audit registration does not set `isEnabled` either, so registering it again (for example a redelivered `onOrganizationCreated`) keeps the operator's flag. Without them, approvals never expire and exposure drift is never audited on tenants that existed before the upgrade.

**Error reporting.** Every catch in these jobs and in the subscribers below that logs an error also calls `reportError` (root `AGENTS.md`, logging row); logging alone is not enough.

**Order-lifecycle subscribers** (persistent, idempotent; §6.5 "Order lifecycle"; prerequisite: step SA2a, D-R5-CG8):

| Event | Handler |
|---|---|
| `sales.order.cancelled` | Under the per-order advisory lock, if the order's current status is cancelled (`isCancelledOrderStatus`), release the open amount of every reservation with `linked_order_id = orderId` in the event's tenant and organization (D-R5-2). An order without a linked reservation is ignored; a replay is a no-op by rule 4 of §6.5 |
| `sales.order.deleted` | Same handler; acts only when the order row no longer exists (D-R5-CG1) |
| `sales.order.revived`, `sales.order.confirmed` | One state-based reinstatement handler: under the same lock, if the order exists and is not cancelled, reserve again the released amount of each released linked reservation under `reinstate:{reserveKey}` and link it (D-R5-CG1, D-R5-CG7, D-R5-CG9). A refusal calls `reportError` and notifies (`credit.reinstatement_refused`) |

Before SA2a adds `sales.order.revived` and makes `sales.order.cancelled`, `.confirmed`, `.deleted` and `.revived` persistent emits, delivery of these events is best-effort and a failed handler is not redelivered.

---

## 12) Risks & Impact Review

| # | Risk | Severity | Area | Failure scenario | Mitigation | Residual |
|---|---|---|---|---|---|---|
| R1 | Concurrent credit overshoot | **Critical** | `customer_groups`, `checkout` | Two purchase-on-account checkouts for the same company each read exposure 80k against a 100k limit, each reserves 30k, exposure lands at 140k. The tenant has extended 40k of unsecured credit it never approved. The same happens if the guard silently weakens when called inside a caller's transaction. | `PESSIMISTIC_WRITE` lock on the credit account row around re-sum and append, inside `withAtomicFlush(…, { transaction: true })` on the service's own `em`; checkout reserves in its own step transaction, other callers join through the factory (§6.3, the Release 4 promotions mechanism). Credit resolves to the company in every channel (§6.5), so a person and their company cannot hold two parallel limits. Merge gate: N=20 parallel reservations against a limit admitting 3 reserve exactly 3, standalone **and** each inside an outer transaction, on real Postgres with pool size = concurrency | Low. Same-company on-account checkouts serialize for the length of one short transaction |
| R2 | Stale group membership in cache | **High** | `catalog`, `ecommerce` | A customer is removed from "Wholesale" at 14:00; a price cached at 13:59 keyed only on product+channel keeps serving the wholesale price for the rest of its TTL. Revenue loss, and the reverse case discloses contract pricing. | Buyer-context digest (ADR-7) includes the sorted group id set; `membership.added`/`.removed` invalidate by tag `customer:{id}`; membership expiry runs hourly and also invalidates | Medium — a membership expiring between hourly runs serves a stale group for up to an hour; acceptable for `valid_until`, which is operator-scheduled, and documented |
| R3 | Orphan ids silently change prices | **High** | `catalog`, `sales` | An operator creates a group and, coincidentally or by copying, its id collides with an invented one already in price rows. Rows that previously never matched suddenly apply. | Generated UUIDs make accidental collision negligible; the real vector is `--adopt`, which is explicit and reversible; reconciliation report runs before any group creation is recommended in the rollout note | Low |
| R4 | Priority uniqueness blocks bulk import | Medium | `customer_groups` | Unique `(tenant_id, priority)` makes importing a group list fail on the first collision, mid-import. | Import assigns priorities in gaps of 10 and renumbers on conflict; the admin list supports drag-reorder which rewrites priorities in one transaction | Low |
| R5 | Terms inheritance is opaque | Medium | `customer_groups` | A buyer gets an unexpected payment term; support cannot tell which of four overlapping groups supplied it. | `ResolvedTerms.sourceGroupId` per field; admin "explain terms" panel on the customer detail page renders the resolution trace | Low |
| R6 | Deep group hierarchies degrade resolution | Low | `customer_groups` | Recursive ancestor walks on every price call. | Depth capped at 5; resolution result cached per `(customerId, date-bucket)` for 60s with tag `customer:{id}` | Low |
| R7 | `PricingContext` change breaks third-party modules | Medium | `catalog` | A third-party module constructs `PricingContext` with `customerGroupId` and stops matching after the change. | Field retained and normalized for ≥1 minor version with `@deprecated`; documented in `UPGRADE_NOTES.md`; per `BACKWARD_COMPATIBILITY.md` this is ADDITIVE plus deprecation | Low |
| R8 | Approval double-decision | High | `customer_groups`, `cart`, `checkout` | Two approvers of the same side open the request; both pass a header check made before either writes; one approves, one rejects, and the cart resumes on whichever event arrives last. Or the expiry job (no header) expires a request a decider just approved. | Every transition is a conditional update on `status = 'pending'` and on the caller's slot (§6.6); zero rows is `409 approval_not_pending`. Decide and expiry use disjoint `expires_at` conditions. The `updated_at` header stays as the UX layer for `surfaceRecordConflict` | Low |
| R9 | Exposure never decreases | High | `customer_groups`, operators | Release 5 has no automatic payment settlement. A customer pays every invoice and still reaches `limit_exceeded`; operators "fix" it with ad-hoc adjusts. | Hybrid settlement (D-R5-2, §6.5): automatic release on `sales.order.cancelled` and `sales.order.deleted`; payments settled by an integration through `settleCredit` or by an operator through `/adjust`, stated plainly in the user docs; the ledger and the audit job make every movement visible | Medium. Without an integration, settlement is manual work. An account-level settle for an order that is later cancelled lowers exposure twice; integrations pass `reserveIdempotencyKey` when a payment belongs to an order, and the ledger shows the pair |
| R10 | Duplicate approvals for one purchase | Medium | `customer_groups`, `cart`, `checkout` | Cart and checkout each create an approval for the same purchase; one is approved, one rejected; the subject resumes on whichever arrives last. | The cart is the one subject (D-R5-3); checkout delegates to `cart.approval.request`; a partial unique index allows one pending request per subject and `requestApproval` returns the existing one; `Cart.approvalId` is authoritative | Low |
| R11 | No eligible decider | Medium | `customer_groups`, buyers | Policy `buyer`, and the requester is the company's only `portal_admin`: nobody can decide, since self-approval is refused. The request waits until it expires. | The request stays visible as pending in the portal list and the staff approval API. The company grants the portal decide feature to another user, or the operator moves the group to `merchant` or `both` and the buyer withdraws and re-requests (the policy is snapshotted per request) | Medium, documented in the user docs |
| R12 | Cross-company approval leak over portal SSE | High | `customer_groups`, `customer_accounts` | An `approval.*` event without an audience reaches every portal user of the organization: one company sees another's purchase requests and amounts. | Required `recipientUserIds` with a sentinel when empty (§10.1); a two-company SSE isolation test (§13) | Low |
| R13 | Plaintext notes on existing tenants | High | `customer_groups` | The encryption maps apply to new tenants only; hold reasons and decision notes of tenants created before the upgrade are stored unencrypted. | Three `buildEncryptionMapBackfillSql` migrations (§8.4) and an encryption-enabled test asserting ciphertext at rest (§13) | Low |
| R14 | Order lifecycle desync | Medium | `customer_groups`, `sales` | An undo of a cancel or a delete, or a revival through intermediate statuses, leaves a live order with no credit held (#8404, #8406, #9073); or a stale redelivery releases a reinstated hold. | Release on delete and state-based reinstatement under a per-order advisory lock with a status re-read (§6.5, D-R5-CG1, D-R5-CG7); a refused reinstatement reports and notifies with the order link; persistent sales emits from SA2a (D-R5-CG8) | Medium: a refused reinstatement leaves a live order without credit until an operator acts; before SA2a a failed handler is not redelivered |
| R15 | Approval e-mails never delivered | Medium | `customer_groups`, deployment | Without `PLATFORM_PORTAL_BASE_URL`, `urlForCustomerOrg` throws in production and buyer-side deciders never learn of a request (#8424). | Stated as a deployment requirement in `UPGRADE_NOTES.md` and `.env.example` (§8.4); the failure calls `reportError` | Low |
| R16 | Jobs missing on existing tenants | Medium | `customer_groups` | `seedDefaults` runs for new tenants only: approvals never expire and the exposure audit never runs on upgraded tenants (#8822). | the two module upgrade actions (§8.4, §11) and `onOrganizationCreated` | Low |
| R17 | Mistaken adjustment creates prepaid credit | Low | `customer_groups`, operators | An `adjust` or `settle` drives exposure below zero, so `available` exceeds the limit and the customer can buy above it. | Allowed by D-R5-CG3; the credit panel warns when `available > credit_limit`; the ledger shows the entry and its actor; the adjust is undoable | Low |
| R18 | Currency precision changes after accounts exist | Medium | `customer_groups`, `currencies` | A tenant moves a currency from 2 to 3 decimal places. Fresh `Money` from `resolveCurrency` carries dp 3 while the account and its ledger are stored at dp 2; mixing them would throw `CurrencyMismatchError` and fail every reservation. | The account precision is fixed at create (§5.4); every service input is rescaled half-up to it at the boundary (§5.5), so stored and new values never mix precisions. Staff route input with more decimals than the account precision answers `400 invalid_amount` (RL-13) | Low. Amounts below the account precision are rounded for in-process callers; an account in a currency that needs more places is a new account in a follow-up |

---

## 13) Integration Coverage

Per `.ai/qa/AGENTS.md`, shipping in the same change. Tests create their own fixtures and clean up; no reliance on seed data.

**API paths** — every route in §9, each asserting tenant isolation with a second-tenant fixture.

**Behavioural:**
- Group resolution with overlapping memberships returns priority-ordered ids
- Membership outside its validity window is excluded at the boundary instants
- Terms inheritance resolves per field across a 3-level hierarchy with `sourceGroupId` correct for each
- Price resolution picks the highest-priority group's row when two group rows match
- Tax resolution likewise
- Deprecated `customerGroupId` on `PricingContext` yields the same result as `customerGroupIds: [id]`
- Reconciliation lists orphans and `--adopt` creates inactive placeholders
- Anonymous (`customerId: null`) resolves to the default group without error

**Phase 3 — terms (CG1).**
- `terms_currency_code` `eur` (lowercase) or `EURO` answers `400`; `EUR` is stored
- `resolveTerms` with `organizationId` and no group setting `terms_currency_code` returns the organization's base currency with `sources.termsCurrencyCode = 'base_currency'`; without `organizationId`, or for an organization without a base currency, it returns `null` (D-R5-37); explain-terms renders the sentinel as the base currency, not as a group

**Phase 3 — credit.** Every test runs with a second-tenant fixture **and** a second company in the same organization, and asserts neither can read or move the other's account. API paths: `GET/POST/PUT …/credit-accounts` (detail by `?id=`), `GET …/credit-accounts/:id/ledger`, `POST …/credit-accounts/:id/adjust`, each with a caller lacking the feature (`403`). `GET …/credit-accounts/missing` is deferred with its banner (D-R5-CG4).
- `reserveCredit` under N=20 parallel calls against a limit admitting 3 reserves exactly 3
- The same N=20 test with each `reserveCredit` called inside an outer transaction through `customerCreditServiceFactory` (G1, kept as a guard)
- The N=20 test on real Postgres with the pool size equal to the concurrency completes without a pool timeout (#8414)
- An outer transaction that rolls back after a factory-path `reserveCredit` publishes no `credit.reserved` event (§6.3)
- `reserveCredit` and `settleCredit` with amount `0` or `-1` answer `400 invalid_amount`; an `adjust` of `0` likewise
- `settleCredit` with a `reserveIdempotencyKey` that names no reservation answers `404 reservation_not_found`; `linkCreditReservationToOrder` with an unknown key returns `{ linked: false, entryId: null }`
- A service error reaches the route as its §9.2 code and status (not `500`) in a production build (duck-typed guard, #8820)
- Repeated key with identical inputs returns the original entry; with a different amount answers `409 idempotency_key_mismatch` (G12)
- A released key is not reusable: `reserved: false, released: true`
- `releaseCredit` twice writes one entry; release after a partial settle releases only the open amount; release after a full settle writes nothing
- `settleCredit` above the open amount answers `400 settle_exceeds_reservation`
- `linkCreditReservationToOrder` then `sales.order.cancelled` releases the open amount; a replayed event is a no-op
- `sales.order.deleted` releases the open amount; a redelivery after the undo of the delete releases nothing (D-R5-CG1)
- Undo of a cancellation reserves again under `reinstate:{reserveKey}` and links it to the order; after reserve 100, settle 40, cancel, the reinstated amount is 60
- A revival Canceled → On hold → Confirmed, and a revival from cancelled to `draft` delivered only as `sales.order.revived`, both reinstate (D-R5-CG7, D-R5-CG9); an ordinary first confirmation writes nothing
- The undo of a delete restores the hold (D-R5-CG1)
- A stale `sales.order.confirmed` delivered after a second cancellation reinstates nothing; a stale `sales.order.cancelled` delivered after a revival releases nothing (advisory lock and status re-read)
- An order with status `cancelled` and one with `canceled` are both treated as cancelled (`isCancelledOrderStatus`)
- A refused reinstatement (account on hold; limit now exceeded) leaves the order live, calls `reportError` and creates one `customer_groups.credit.reinstatement_refused` notification linking to the order
- The credit-account list served from the CRUD cache (`ENABLE_CRUD_API_CACHE` on) shows the exposure after a lifecycle release or reinstatement (CG5b)
- The undo of an order create releases the order's linked credit, and the redo of that create reinstates it (SA4d)
- `on_hold` refuses regardless of exposure; `no_account` with no account in the currency; `not_permitted` when terms forbid purchase on account
- A person + company `customerIds` input resolves to the company's account (G11)
- A service input `Money` with 4 dp is rescaled half-up to the 2-dp account precision (`0.005 → 0.01`, `-0.005 → -0.01`) and stored as `MoneyColumns` at dp 2; the audit then reports zero drift; an amount with more significant digits than a float holds is stored exactly (RL-13, §5.5)
- A ledger entry and an account round-trip through `moneyToColumns` / `moneyFromColumns` with the code and precision they were written with; `SUM(amount_amount)` restores as a `Money` in the account's currency
- Route bodies: an amount sent as a JSON number, an amount in another currency than the account, or `10.005` on a 2-dp account answers `400 invalid_amount` on `/adjust` and on the credit-account PUT; list, detail and ledger responses carry `creditLimit`, `exposure`, `available`, `amount` and `balanceAfter` as `MoneyInput` `{ amount, currencyCode }`
- `credit.*` event payloads carry `amount`, `exposureAfter` (and for `credit.limit_exceeded` `requestedAmount`, `exposure`, `creditLimit`) as `MoneySnapshot` that `restoreMoney` accepts
- Exposure equals `COALESCE(SUM(amount_amount), 0)` in the account's stored currency and precision; the daily audit compares `balance_after_amount` and reports zero drift
- A refused reserve emits `customer_groups.credit.limit_exceeded` and creates the in-app notification for the account manager; a refused reinstatement creates only `credit.reinstatement_refused`
- A new reserve, release and settle each emit `credit.reserved`, `.released`, `.settled` once, with `tenantId` and `organizationId`; an idempotent replay emits nothing (D-R5-CG2)
- `adjust` appends an entry with a required note and emits `credit.adjusted`; its undo appends the inverse entry, emits `credit.adjusted` and deletes nothing; the entry and the audit log commit together
- An `adjust` driving exposure below zero is accepted and the account then reports `available > credit_limit` (D-R5-CG3)
- `POST …/credit-accounts` for an existing customer and currency answers `409 credit_account_exists`; for a currency with `decimal_places` 0 or 3, or one `resolveCurrency` cannot resolve (unknown or inactive code), answers `400 credit_currency_unsupported` (D-R5-CG5, RL-13); `is_on_hold: true` without `hold_reason` answers `400`
- `PUT …/credit-accounts` changing the limit runs `customer_groups.credit_account.update`: an audit entry with before and after values, and its undo restores them (D-R5-CG6); turning the hold off clears `hold_reason`
- `PUT …/credit-accounts` with a stale header answers the optimistic-lock `409`; a reservation in between does not cause one
- With encryption enabled, the backfill migrations leave `hold_reason`, ledger `note` and both decision notes as ciphertext at rest on a tenant created before the migration (C4)
- On an existing tenant, the approval-expiry action registers one tenant schedule and the credit-exposure-audit action one schedule per organization; a schedule that already exists is left as it is; an organization created later gets its audit schedule without the action

**Phase 4 — approvals.** Same isolation fixtures, plus a second company's `CustomerUser` holding the portal decide feature. API paths: `GET …/approvals`, `GET …/approvals/:id`, `POST …/approvals/:id/decide`, `GET /api/customer_groups/portal/approvals`, `GET …/portal/approvals/:id`, `POST …/portal/approvals/:id/decide`, `POST …/portal/approvals/:id/withdraw`, each without the feature (`403`) and, for portal routes, without a customer session (`401`). There is no create route: CG7's API tests insert approval rows as SQL fixtures, and the end-to-end path through the cart's `request-approval` route is covered when cart CA7 ships (§14). The service-level cases below are covered by CG6's unit and real-Postgres tests against `customerPurchaseApprovalService`.
- `requestApproval` twice for the same cart returns one request (`created: false`), also under concurrency (G8), and also when the losing call runs inside an outer transaction, which stays usable
- `requestApproval` for a buyer with no company entity answers `400 invalid_buyer`
- Policy `buyer`: a portal approver's approval approves; a merchant decide answers `409 approval_not_pending` (slot `not_required`)
- Policy `merchant`: the mirror case
- Policy `both`: buyer then merchant approve → `approved`; merchant first then buyer → `approved`; either rejects → `rejected`; simultaneous decisions from both sides end correctly
- Double decide on the same slot: one wins, the other gets `409 approval_not_pending` (G6) whose body names the winning decider
- Decide versus expiry at the boundary instant: exactly one transition lands
- A pending request past `expires_at` that the job has not processed reads as `status: 'expired'` and refuses decide and withdraw with `409 approval_not_pending`
- Self-approval refused with `403 approval_self_decision_forbidden` (G24)
- A portal approver of another company gets `404` on read, decide and withdraw (D-R5-1, G5)
- A `buyer` without the decide feature sees only own requests; withdraw of a request the caller cannot see answers `404`; withdraw by a decider who can see the request but is not its requester answers `403 approval_withdraw_forbidden`
- Locking a cart with `purpose: 'quote'` withdraws its pending request with `withdrawnReason: 'cart_converted_as_quote'`
- A policy change on the group after the request does not change the pending request's slots
- Default expiry is 14 days; the tenant setting overrides it (D-R5-27)
- `expire-approvals` emits `.expired` once per row and skips a row a decision won
- `approval.requested` creates the in-app notification for merchant deciders (policy `merchant`/`both`) and sends the e-mail to buyer deciders (policy `buyer`/`both`); with the tenant e-mail switch off, no e-mail is sent
- A redelivered `approval.requested` sends no second e-mail to a recipient already in the delivery ledger (§5.6a); a request withdrawn before the subscriber runs sends no `requested` e-mail
- Every `approval.*` payload carries `tenantId`, `organizationId` and a non-empty `recipientUserIds`
- `requestApproval` stores `amountGross` exactly as `amount_gross_*` `MoneyColumns` (no rounding), `getApproval` returns it as the same `Money`, staff and portal routes serialize it as `MoneyInput`, and `approval.*` payloads carry it as `MoneySnapshot` (RL-13)
- Portal SSE isolation: with two companies in one organization, a portal user of company B receives no `approval.*` event of company A; a buyer without the decide feature receives only events of their own requests (C3)

**UI paths (Release 5):** group list with drag-reorder, group edit with terms — the four new fields with Inherit, the default-group threshold warning and the missing-currency warning (#8663) — membership assignment from the customer detail page, credit panel with account edit (limit and hold through the command) and optimistic-lock conflict, the `available < 0` and `available > credit_limit` states, ledger view, adjust dialog, orphan banner.

**Deferred with their screens (D-R5-CG4):** the "no credit account" banner and the account-form pre-fill, and the staff approval list and decision dialog with conflict. Their UI tests ship with the follow-up.

---

## 14) Implementation Phases

### Phase 1 — Groups and membership
Entities `CustomerGroup`, `CustomerGroupMembership`; `resolveGroups`; admin CRUD; group picker replacing the UUID input in catalog prices and sales tax rates (§7.2–7.3); reconciliation CLI and banner.

**Gate:** a price row authored against a real group resolves for a member and not for a non-member; orphan report is accurate.

### Phase 2 — Commercial terms
`CustomerGroupTerms`; `resolveTerms` with per-field inheritance and `sourceGroupId`; explain-terms admin panel; `catalog` and `sales` consume group id **sets**.

**Gate:** terms resolve correctly across a 3-level hierarchy; the deprecated single-value path is behaviourally identical.

### Phase 3 — Credit
Re-land steps, in order (one PR each; the ids match the Release 5 re-landing plan). Every step that adds a contract also adds its `UPGRADE_NOTES.md` entry (§8.4).

| Step | Scope | Depends on | Gate |
|---|---|---|---|
| **CG1** — terms | The four new `CustomerGroupTerms` columns (§5.3, ISO currency validation), their `ResolvedTerms` fields and `sources` entries, `organizationId` on `resolveTerms` and the `'base_currency'` sentinel (§6, §6.0), explain-terms rows, and the terms-form fields with the default-group and missing-currency warnings (§7.3, D-R5-CG4) | — | The §13 CG1 tests pass; the UPGRADE override note exists; the terms-form UI path passes |
| **CG2a** — credit schema | `CustomerCreditAccount`, `CustomerCreditLedgerEntry` with `MoneyColumns` money (`credit_limit_`, `amount_`, `balance_after_`; §5.4, §5.5, RL-13), the account-to-currency check constraint, the migration with `down()`, `encryption.ts` for the two credit maps and their two backfill migrations (§8.4) | CG1, the RL-13 amendment (§18, 2026-12-11) | Migration up and down run; the generated columns match §5.4–§5.5 names; `yarn money:check-new-code` reports nothing and `.ai/money-allowlist.json` is unchanged; the encryption-enabled backfill test asserts ciphertext at rest |
| **CG2b** — credit service | `customerCreditService` and `customerCreditServiceFactory` (§6): the §6.3 row lock, SQL `SUM`, identity reads through `em.execute`, `Money` inputs and outputs (§6) with the §5.5 boundary rule (`rescaleMoney` half-up to the account precision) and Money arithmetic, the §6.5 idempotency rules, `credit.reserved` / `.released` / `.settled` events with after-commit emission (§6.3), the real-Postgres concurrency suite and its CI wiring | CG2a | N=20 passes standalone, inside an outer transaction and with pool size = concurrency; every §6.5 idempotency rule, the amount-sign rule and the boundary rescale are tested; event payloads carry `MoneySnapshot`; a rolled-back caller publishes no event |
| **CG3a** — admin API | Staff credit-account and ledger routes (§9) with the `customer_groups.credit_account.update` command (D-R5-CG6), the currency resolution and precision refusal (D-R5-CG5, RL-13), `MoneyInput` request and response amounts (§9), ACL features and grants (§9.1), the §9.2 error shape with duck-typed guards | CG2b | Every §13 credit API path passes with tenant and company isolation and `403` without the feature; the update command's audit and undo are tested |
| **CG3b** — adjust | The `customer_groups.credit.adjust` command and `/adjust` route with a `MoneyInput` amount (§9), `adjustCredit` on the command's transactional `em`, emitting `credit.adjusted` (declared by CG2b), the adjust key scheme (§5.5) | CG2b, CG3a | Adjust and its undo are atomic with the audit log; a client key replays; exposure below zero is accepted (D-R5-CG3) |
| **CG4** — credit panel | The injected credit panel: account, ledger, adjust dialog, company-first account creation, `available < 0` and prepaid warnings (§7.3). No banner, no pre-fill (D-R5-CG4) | CG3a, CG3b | The §13 Release 5 credit UI paths pass |
| **CG5a** — notifications and audit worker | the `credit.limit_exceeded` type (`credit.reinstatement_refused` landed with #13000), the limit-exceeded subscriber, the `credit-exposure-audit` worker per organization, its registration in the shared schedule helper, `seedDefaults` and `onOrganizationCreated`, and the `customer_groups.register-credit-exposure-audit-schedule` upgrade action (the approval-expiry action landed with #13242), `reportError` in every catch (§10.2, §11) | CG2b, CG4, CG6 | A refused reserve notifies the account manager; a refused reinstatement notifies once; the audit reports zero drift on a real ledger; the action registers one audit schedule per organization |
| **CG5b** — order-lifecycle subscribers | Release on `sales.order.cancelled` and `.deleted`, state-based reinstatement on `sales.order.revived` and `.confirmed`, the per-order advisory lock, the `isCancelledOrderStatus` status read (§6.5, §11; D-R5-CG1, D-R5-CG7) — on main from #13000 (four subscribers incl. `sales.order.confirmed`, one handler); CG5b (re-scoped) adds the remaining §13 proofs | CG2b, CG5a, **SA2a** (persistent sales emits, D-R5-CG8) | Every §13 order-lifecycle case passes, including the stale-redelivery and refused-reinstatement cases |

**Phase gate:** all step gates pass; a cancelled or deleted order releases its open reservation and a revived or restored one gets it back; tenant and company isolation hold on every route.

### Phase 4 — Approvals
`CustomerPurchaseApproval` with the two-slot model; `customerPurchaseApprovalService` with the §6.6 conditional transitions; staff and portal routes; portal features and grants; `approval.*` events with `portalBroadcast` and `recipientUserIds`; in-app notification for merchant deciders and e-mail for buyer deciders with the tenant switch; `expire-approvals` with the conditional update. The four terms columns ship earlier, in CG1. The staff approvals page is deferred (D-R5-CG4). Lands before the cart approval gate (cart Phase 4), which calls it.

| Step | Scope | Depends on | Gate |
|---|---|---|---|
| **CG6** — approvals core | `CustomerPurchaseApproval` (§5.6) with `amount_gross_` `MoneyColumns` (RL-13), its migration and the decision-notes encryption map plus its backfill migration; `customerPurchaseApprovalService` and `customerPurchaseApprovalServiceFactory` (§6) with `amountGross` as `Money`, the §6.6 conditional transitions with the database clock, derived expiry, `ON CONFLICT` request creation, the company-required identity rule; `approval.*` events with `recipientUserIds` and a `MoneySnapshot` amount (§10.1); `expire-approvals`, its worker, and its registration in the shared schedule helper and `seedDefaults` (new tenants; existing tenants get it from `customer_groups.register-approval-expiry-schedule` (#13242)) | CG1, CG2b | Service tests cover every §6.6 transition, the three policies, the double decision, the decide/expiry boundary, self-approval and derived expiry; every payload carries a non-empty `recipientUserIds` |
| **CG7** — routes | Staff list, detail and decide routes; portal list, detail, decide and withdraw routes with in-handler customer auth and `amountGross` serialized as `MoneyInput` (§9); portal features and grants (§9.1); the approval error codes (§9.2); uuid-validated `ids` | CG6 | Every §13 approval API path passes, including `401`/`403`, another company's `404`, and the withdraw `404`/`403` split; the two-company SSE isolation test passes |
| **CG8** — notifications | The in-app `approval.requested` notification; approval e-mails through `sendEmail` with the tenant switch, the pending re-check and the delivery ledger (§5.6a, §10.2); the `PLATFORM_PORTAL_BASE_URL` UPGRADE note and `.env.example` entry | CG6, CG7 | The §13 notification and e-mail cases pass, including the redelivery case |

**Phase gate:** all step gates pass; portal routes and the portal stream refuse another company. Once the cart approval gate lands, the §13 API tests pass end to end: an over-threshold cart cannot lock until its request is approved.

### Phase 5 — Per-customer assortment overrides
`CustomerAssortmentOverride` (§5.7) and its `data/extensions.ts` link; `resolveAssortmentScope` extended per §6.4 to union the grant and intersect the restriction, returning `sourceCustomerOverrideId`; the override's CRUD events and their invalidation duty (§10); the injected "Assortment" section on the customer detail page. Tracked as Phase 4 of the visibility spec, which owns the algebra, the cache rule and the tests.

**Gate:** a grant-only override widens without losing any group grant; a restriction cuts a product a group granted; an absent grant does not unrestrict the buyer; a buyer with no override row resolves byte-identically to the group-only result.

**Release status (2026-10-05).** Phases 1 and 2 shipped in #6709 (squashed into `2338e5ea96`), except Phase 2's `CustomerGroupTerms.assortment_scope` column (§5.3 status note), which ships with the storefront release along with the additive `customerIds` input (§6.0). Phases 3, 4 and 5 are not started.

**Release 5 (2026-10-26).** Phases 3 and 4 are in eComm Release 5 (fork PR #16, `feat/release-5-conversion`): Phase 3 in wave 1, Phase 4 in wave 2, ahead of the cart approval gate and checkout B.4/B.5 (`ANALYSIS-2026-10-26-ecommerce-release-5-cross-spec.md`, final implementation order). Phase 5 is not in Release 5. The first implementation (closed PR #8268) is re-landed as the steps CG1–CG8 above.

**Follow-up after Release 5 (D-R5-CG4):** the staff approvals page and decide dialog (US-F1), the "no credit account" banner with its `missing` route and the account-form pre-fill (US-E2), the audit's "run now" `ProgressJob`, a batched RBAC check for approval recipients (#8461), and per-approver limits (§15.4).

Phases 1 and 2 unblock the rest of the ecommerce suite. Phase 3 is required by checkout (spec 7); Phase 4 by the cart's approval gate and checkout B.5. Both may land in parallel with specs 3–5. Phase 5 depends only on Phase 2 and is deliberately sequenced after the visibility spec's own Phase 3 (the cart write-side enforcement), so a merchandising convenience does not ship ahead of that spec's Critical fix.

---

### Follow-up #6728 — customer-group write audit

The existing group, membership, terms, and reorder endpoints use the command bus
for writes. Each successful mutation records an undoable action. Preserve route
ACLs, tenant and customer-organization boundaries, optimistic locks, request and
response shapes, and lifecycle events. Undo restores the recorded changes in a
transaction and refreshes the affected caches and indexes. A conflicting later
write or an out-of-scope record prevents replay. The organization-restricted
membership list uses the existing bounded customer join.

#### Follow-up implementation progress

- [x] 1.1 Route group and membership CRUD writes through commands and cover execute and undo.
- [x] 1.2 Route terms saves through a command and make reorder undoable.
- [ ] 1.3 Verify the existing bounded membership list and cover API writes and undo from the action log.

## 15) Open Questions

1. **Rule-driven membership** — `source: 'rule'` is in the model but no rule engine is specified. Automatic assignment ("all customers with >100k lifetime revenue join Wholesale") is a natural fit for `business_rules`. *Deferred; the enum value reserves the space.*
2. **Per-organization vs. per-tenant groups** — groups are tenant-scoped here, consistent with `CatalogPriceKind`, which allows a null `organization_id`. Whether an organization can define private groups is unresolved. *Assumed no for v1.*
3. **Credit currency** — one account per currency. A customer trading in PLN and EUR has two independent limits with no aggregate cap. *Deferred: a cross-currency aggregate cap would need FX and stays out of Release 5.*
4. **Per-approver authority limits and approval chains** — "approves up to X", or a second approver above a higher amount (G24). Release 5 has one decision per side, with no amount limit per approver. *Deferred to a follow-up spec.*

**Closed on 2026-10-26** (`ANALYSIS-2026-10-26-ecommerce-release-5-decisions.md`): who approves (D-R5-1, per-group `approval_policy`); settlement trigger (D-R5-2, hybrid); line-level re-approval (D-R5-3, amount only, cart as subject); threshold currency (D-R5-4, `terms_currency_code`); account provisioning (D-R5-5, operator only); buyer-side notification channel (D-R5-6, e-mail with a tenant switch); `employee` grants (D-R5-7); guest carts over a threshold (D-R5-12); quote requests (D-R5-20, D-R5-23); credit and approval identity (D-R5-22); reserved amount (D-R5-24); approval expiry (D-R5-27); PO number (D-R5-28); channel exemption (D-R5-29, none).

---

## 16) Final Compliance Report

| Requirement | Status |
|---|---|
| No cross-module ORM relations | `customer_id` and `price_kind_id` are FK ids; no `@ManyToOne` crosses a module boundary |
| Tenant/organization scoping | Every entity scoped; credit accounts, ledger entries and approvals carry a NOT NULL `organization_id`; every credit and approval service input carries `scope: { tenantId, organizationId }`; every test asserts isolation against a second tenant, and Phases 3–4 tests also against a second company (§13) |
| Zod validation in `data/validators.ts` | All routes; types via `z.infer` |
| No `any` | Service contract fully typed |
| Optimistic locking | Platform-standard `updated_at` mechanism (§5.4, §5.6) — no `version` counter. `CustomerCreditAccount` uses `CrudForm`'s auto-derived header and returns `updatedAt`; reservations do not bump it. `CustomerCreditLedgerEntry` is append-only and exempt (it is not added to the editable-entities test list). `CustomerPurchaseApproval` decide routes use `enforceCommandOptimisticLock` as the UX layer, and the §6.6 conditional update as the guard |
| Concurrency strategy | §6.3 — `PESSIMISTIC_WRITE` row lock on the credit account inside `withAtomicFlush(…, { transaction: true })` on the service's own `em`; checkout reserves in its own step transaction (checkout §7.2), other callers join through `customerCreditServiceFactory(em)`; the Release 4 promotions mechanism (D-R4-12). No `SERIALIZABLE`, no retry helper. Events after the caller's commit. Order lifecycle: per-order advisory lock (§6.5). Approvals: compare-and-set on `status = 'pending'` with the database clock (§6.6) |
| Money | RL-13 (§5.5): `MoneyColumns` in entities (`credit_limit_`, `amount_`, `balance_after_`, `amount_gross_`), `Money` in the service contracts, `MoneyInput` on the wire (`moneyInputSchema` + `resolveMoney`, `serializeMoney`), `MoneySnapshot` in events; Money arithmetic only; service inputs rescaled half-up to the account precision, route inputs over-precise or in another currency refused; non-2-dp and unresolvable currencies refused at account create (D-R5-CG5). Shipped terms columns (`default_credit_limit`, `approval_required_above`, `min_order_value`, `ExactDecimalType`) are existing and exempt; no `.ai/money-allowlist.json` entry |
| Commands and undo | `adjust` and `credit_account.update` are undoable commands with audit entries; the adjust undo appends the inverse entry. Reserve, release, settle and the order link are non-undoable service operations whose audit trail is the ledger row (D-R5-CG2); decisions are not undoable (§6.5, §6.6) |
| Portal RBAC | Portal API routes authenticate the customer session and check portal features in the handler (`requireCustomerAuth` / `requireCustomerFeatures` are page metadata); portal features granted through `defaultCustomerRoleFeatures` (§9.1); portal broadcasts scoped by `recipientUserIds` (§10.1) |
| Error reporting | Every catch that logs an error in subscribers, workers and scheduling also calls `reportError` (§11) |
| Notifications | Types declared in `notifications.ts`, i18n under `customer_groups.notifications.*`; e-mail through `sendEmail` with a per-tenant switch (§10.2) |
| Cross-module coupling | §7.3 — admin group picker ships as a `crud-form:<entityId>:fields` widget injected by `customer_groups`; `catalog`/`sales` gain no new `requires` entry |
| Encryption | Free-text columns that can hold personal data are declared in `customer_groups/encryption.ts` and read through `findWithDecryption`: `CustomerCreditAccount.hold_reason`, `CustomerCreditLedgerEntry.note`, `CustomerPurchaseApproval.buyer_decision_note` and `merchant_decision_note` (G22). Each of the three maps ships with a `buildEncryptionMapBackfillSql` migration with an empty `down()` (§8.4), so tenants that existed before the upgrade are encrypted too. Monetary columns are commercially sensitive but not personal data and stay unencrypted, consistent with precedent (`sales`/`payment_gateways` encrypt blob/secret columns, not scalar monetary columns). Event payloads carry no notes or names (§10.1) |
| Backward compatibility | `PricingContext.customerGroupId` deprecated, not removed; no FK constraint added; documented in `UPGRADE_NOTES.md`. Phases 3–4: new DI keys instead of growing `CustomerGroupsService`, frozen event and notification ids, ACL sync steps (§8.4) |
| i18n | No hard-coded user-facing strings; `en.json` and `pl.json` |
| Migrations | `yarn db:generate` per entity batch, snapshot reviewed; every schema migration has a real `down()`; encryption backfills have an empty `down()`; schedules on existing tenants through the module upgrade actions (§8.4) |
| Integration coverage | §13, shipping in the same change |

---

## 17) User Story Map (Prototype Input)

Added 2026-08-31 to support the `om-mockup-prototype` backend click-through. Derived from §13's UI-path list and the data models/API contracts in §5–§9; no new scope. Roles are backoffice unless noted.

### Epic A — Group Management
Operator authors the commercial-group catalog and its precedence.

- **US-A1** — As a commerce operator, I want to create and edit customer groups with a priority and optional parent, so that I can express overlapping B2B tiers (e.g. "Wholesale", "Q3 Promo Tier") with unambiguous precedence.
  - AC: empty state (no groups yet) shows a "Create your first group" CTA, not a bare empty table.
  - AC: create/edit form validates unique `code` and unique `priority` within the tenant inline, before submit.
  - AC: the list supports drag-reorder; dropping a row rewrites affected `priority` values in one transaction (per R4) and the change is visible immediately, no page reload.
  - AC: `parent_id` picker excludes the group itself and any descendant (cycle prevention) and warns when depth would exceed 5.
  - AC: `is_default` is a toggle; enabling it on one group and attempting to enable it on a second shows an inline conflict ("X is currently default — enabling this will replace it") rather than a silent double-default.
  - AC: deleting a group with active memberships or terms shows a confirm dialog naming the dependent counts (per platform optimistic-lock delete pattern); Escape cancels, Cmd/Ctrl+Enter confirms.
  - AC: `is_active = false` groups remain visible in the list (filterable), never disappear, since history depends on them.

- **US-A2** — As an operator, I want an orphan-reference banner on the groups list and a reconciliation report, so that price rows or tax rates pointing at unmodeled UUIDs are visible instead of silently inert (§8.2, R3).
  - AC: banner shows only while `GET /api/customer_groups/customer-groups/reconcile` reports orphans > 0, with the count.
  - AC: report screen lists each orphan UUID, its affected-row count, and a sample of referencing rows (catalog price / tax rate) with a link to each.
  - AC: report empty state ("No orphaned references") replaces the banner-triggering table when the count is zero.
  - AC: "Adopt" action requires a confirm naming how many placeholder groups will be created, since it is a real write (`is_active: false`, `code: orphan-<short-uuid>`); result list is highlighted so the operator can rename/activate them next.

### Epic B — Group Membership
Operator manages which customers belong to which groups and for how long.

- **US-B1** — As an operator, I want to assign a customer to a group with an optional validity window from the customer detail page, so that time-bounded commercial relationships (a seasonal contract, a trial tier) are explicit and expire on their own.
  - AC: assignment form defaults `valid_from` to now and `valid_until` to empty (= indefinite); both are optional per §5.2.
  - AC: assigning the same customer to a group they already (currently or historically, non-deleted) belong to is blocked with an inline "already a member of this group" error — the unique constraint is surfaced before submit, not as a raw 500/409.
  - AC: assigning to a *different* group while already a member of another is allowed with no warning (overlapping membership is expected, §2.3).
  - AC: the membership list on the customer detail page shows current, upcoming (`valid_from` in the future), and expired memberships with distinct status pills; expired rows are read-only.
  - AC: removing a membership is a soft delete behind a confirm dialog (Escape cancel, Cmd/Ctrl+Enter confirm).

### Epic C — Commercial Terms
Operator sets, and support explains, the per-group buying terms.

- **US-C1** — As an operator, I want to edit a group's commercial terms (price kind, payment terms, credit default, approval threshold, min order, terms currency, approval policy, quote requests, PO number, assortment scope), so that a B2B buyer in that group automatically gets the right pricing, payment, and approval behavior at checkout.
  - AC: a group with no terms row yet shows an explicit "No terms set — inheriting from parent / tenant defaults" empty state, not a form pre-filled with blanks that look like explicit zeros.
  - AC: `price_kind_id` is a picker sourced from `catalog` price kinds, not a free-text id (contrast with the *rule*-side `customerGroupId` columns this spec explicitly leaves as free text — §7.3 note applies only there).
  - AC: numeric fields (`default_credit_limit`, `approval_required_above`, `min_order_value`) reject negative input inline.
  - AC: saving over a stale version shows the platform conflict bar (`surfaceRecordConflict`) with the concurrent editor's change summarized, per the optimistic-locking rule in root `AGENTS.md`.
  - AC: `approval_policy`, `allow_quote_requests`, `requires_po_number` and `terms_currency_code` offer Inherit / explicit value, like `allow_purchase_on_account`; Inherit shows the inherited value and its source.
  - AC: when `approval_required_above` is set on the tenant's default group, an inline warning states that guest carts above that amount, pay-link carts included, are refused at checkout (D-R5-12, D-R5-29).
  - AC: when a threshold or minimum order value resolves without a terms currency, an inline warning states that every cart will require approval and no minimum will be checked (D-R5-4).
  - Release 5 scope (D-R5-CG4): the four new term fields and both warnings above ship in Release 5 (#8663).
  - AC: `assortment_scope` uses the same category/tag/exclude picker pattern as the channel-binding scope elsewhere in the app — do not invent a new picker.

- **US-C2** — As a support agent, I want an "explain terms" panel on the customer detail page, so that when a buyer asks "why do I have net-30 instead of net-60" I can answer without guessing across four overlapping groups (R5).
  - AC: each resolved scalar field (`priceKindId`, `paymentTermsDays`, `allowPurchaseOnAccount`, `approvalRequiredAbove`, `minOrderValue`, `termsCurrencyCode`, `approvalPolicy`, `allowQuoteRequests`, `requiresPoNumber`) shows its value and the group it came from (`sourceGroupId`).
  - AC: assortment scope is shown in its own row, sourced from `resolveAssortmentScope()` rather than `resolveTerms()` (§6.4), and names **every** contributing group (`sourceGroupIds`, plural) — it is a union across groups, not a single highest-priority winner, so a single-source label would misrepresent it.
  - AC: when the customer carries an override (§5.7), that row also names it (`sourceCustomerOverrideId`) **alongside** the contributing groups, split into its widening and narrowing halves — naming only the group union would attribute a customer-specific rule to groups that did not make it, which is the wrong answer to the question this panel exists to answer.
  - AC: a field with `sourceGroupId: null` is labeled "tenant default", not left blank.
  - AC: the trace is a visible ancestor path (child → parent → tenant), not a tooltip that must be discovered.

- **US-C3** — As an operator, I want to widen *or* narrow one named customer's assortment independently of their groups, so that I can give a single account early access to a collection, or hold it to its contracted assortment, without creating a group of one (§5.7, added 2026-09-16).
  - AC: the customer detail page carries an "Assortment" section injected by this module (§5.7, §7.3), with two blocks labelled by **direction** — "Also allow" (`grant_scope`) and "Restrict to / exclude" (`restrict_scope`) — plus the validity window and `notes`.
  - AC: empty state — a customer with no override row shows both blocks empty and a line stating their assortment comes entirely from their groups; saving both blocks empty writes **no row**, rather than an empty one.
  - AC: "Also allow" can only add: everything the customer's groups grant survives, since the grant joins the union as one more branch (§6.4).
  - AC: "Restrict to / exclude" narrows across **every** group grant, not only the products this override itself added — the direction no group-level scope can express; the screen states the consequence before saving.
  - AC: setting both blocks to the same scope yields "this customer sees only this"; the resulting "replacement" label is **derived from the two values and read-only**, because §6.4 deliberately has no `mode` column for it to disagree with.
  - AC: the validity window uses the same semantics as a membership (§5.2) — `valid_from` null = always, `valid_until` null = indefinite.
  - AC: permission — gated behind the same feature that gates group-terms editing (US-C1); a viewer without it sees the section **read-only rather than hidden**, so a bespoke account stays recognisable as one.
  - AC: the pickers are the same category/tag/exclude widget US-C1 and the channel-binding scope already use — do not invent a third.

### Epic D — Group Picker in Catalog & Sales
Operator references a group from a price row or tax rate without inventing a UUID.

- **US-D1** — As an operator editing a catalog price row, I want to pick a customer group by name instead of pasting a UUID, so that I can't typo a group reference into permanent silence (§2.1); the sales tax-rate form uses the same picker (§7.2).
  - AC: the picker is searchable by code/name, shows `priority` inline so precedence is visible while authoring.
  - AC: a price row or tax rate whose stored `customer_group_id` matches no group renders an explicit `Unknown group (<uuid>)` error chip in place of the picker's normal selected-value display — never hidden (§7.3).
  - AC: one injected picker renders per form in `catalog.catalog_product_price` and `sales.sales_tax_rate` (§7.2). TC-CGRP-032 checks that the Sales picker replaces the UUID textbox and that selection and clearing persist after reopening the form.

### Epic E — Credit Accounts & Ledger
Finance operator manages purchase-on-account exposure.

- **US-E1** — As a finance operator, I want to view a customer's credit account and its ledger, so that I see current exposure as a computed fact rather than trusting a counter that could have drifted (§4.3, R1).
  - AC: exposure is displayed as `COALESCE(SUM(amount_amount), 0)` over ledger entries — the screen never shows `balance_after` as the primary number, only as a per-row audit annotation.
  - AC: editing `credit_limit` is optimistic-lock protected; a stale save shows the conflict bar rather than silently overwriting a concurrent change.
  - AC: toggling `is_on_hold` requires a `hold_reason` before it can be saved; once on hold, the account's status badge reflects it regardless of computed exposure.
  - AC: the ledger table is read-only and append-only — there is no row-level edit or delete action, matching §5.5's "no update or delete route."
  - AC: "Adjust" opens a dialog that appends a new `adjust` entry with a signed amount and a required note; it is visually distinct from `reserve`/`release`/`settle` entries (which the UI never creates directly — reservations and releases come from checkout and from order cancellation, settlements from an integration).
  - AC: the account sits on the company's detail page for a B2B buyer (credit belongs to the company, §6.5); a person page without its own account links to its company's.
  - AC: the panel states that payments are not settled automatically without an integration, and that an operator records a payment through "Adjust" (D-R5-2).
  - AC: `available < 0` (limit lowered below exposure) is shown explicitly, with the account refusing new on-account orders.
  - AC: `available > credit_limit` (exposure below zero after an adjust, a settle or an undo) shows a warning that the customer holds prepaid credit (D-R5-CG3).
  - AC: changing the limit or the hold is recorded in the audit log and can be undone (D-R5-CG6); turning the hold off clears the reason.
  - AC: a release entry shows the order it belongs to (`linked_order_id` of its reservation).

- **US-E2** — **Deferred to a follow-up (D-R5-CG4); not in Release 5.** As a finance operator, I want a banner listing customers allowed to buy on account who have no credit account, so that a B2B buyer is not refused at checkout only because nobody opened their account (D-R5-5).
  - AC: the banner shows only while `GET /api/customer_groups/customer-groups/credit-accounts/missing` reports a count > 0, with the count.
  - AC: each listed customer has a "Create account" action whose form is pre-filled from the group's `default_credit_limit` and `credit_currency_code`.
  - AC: an empty state ("Every customer allowed on account has an account") replaces the list when the count is zero.

### Epic F — Purchase Approvals
Approver/account manager reviews over-threshold purchase requests.

- **US-F1** — **Deferred to a follow-up (D-R5-CG4); not in Release 5.** In Release 5 merchant deciders use the staff approval API (§9). As a merchant-side approver (staff), I want to see purchase approval requests and decide the merchant side, so that an over-threshold B2B order doesn't proceed without the sign-off the group's `approval_required_above` and `approval_policy` terms require.
  - AC: the pending list shows customer, requester, subject type, snapshot amount and currency, the policy, both slots' state, and time remaining until `expires_at`.
  - AC: the decide action appears only when the merchant slot is `pending`; with policy `buyer` the row is read-only and says that the buyer's company decides.
  - AC: deciding opens a dialog with Approve/Reject and an optional note; Cmd/Ctrl+Enter submits, Escape cancels.
  - AC: deciding after someone else already decided surfaces the conflict bar naming who decided and when, rather than silently double-deciding (R8); the server refuses with `409 approval_not_pending` even when the client sent no header.
  - AC: with policy `both`, a row where the buyer side already approved says so, and the merchant approval completes the request.
  - AC: an approval past `expires_at` renders as a read-only "Expired" row with no decide action available.

- **US-F2** — As a buyer-side approver at a customer company, I want to list and decide my company's purchase requests through the portal API, so that my team's orders over the threshold wait for my sign-off even though the merchant has no storefront of its own (D-R5-1, G5). API-only in Release 5; a storefront renders it.
  - AC: `GET /api/customer_groups/portal/approvals` lists the company's requests, pending first; a buyer without the decide feature sees only their own.
  - AC: the decide route decides the buyer slot only; deciding one's own request answers `403 approval_self_decision_forbidden`.
  - AC: a request of another company answers `404`, never `403`.
  - AC: the requester can withdraw a pending request; nobody else can (`404` when the request is not visible to the caller, `403` when it is visible).
  - AC: a portal client following `approval.*` over SSE receives only its own company's requests (`recipientUserIds`, §10.1).
  - AC: buyer-side approvers receive an e-mail when a request needs them, and the requester when it is decided or expires, unless the tenant switched e-mail off (D-R5-6).

The buyer's own story for a refused on-account order is checkout's **US-B3**. Since D-R5-20 it reads: the buyer over the limit is offered prepayment or, where `allow_quote_requests` allows it, `request_quote`.

### Cross-cutting rules (apply to every screen above)

- Every dialog: Cmd/Ctrl+Enter submits, Escape cancels (root `AGENTS.md`).
- Every list: `pageSize` ≤ 100, an explicit empty state, and an explicit no-access state distinct from empty.
- The optimistic-lock conflict bar is the same visual pattern across Group Terms, Credit Account, and Approval Decide — one component, three call sites.
- No hardcoded status colors; group `kind` (`b2c | b2b | internal | partner`), membership status, approval status, and credit-hold status all use DS status tokens.
- The catalog price and sales tax-rate widgets share a group picker component. The Sales widget enables clearing (§7.2).

---

## 18) Changelog

### 2026-12-22 (Release 5 re-landing step CG5b implemented, #13854)

- CG5b (re-scoped, RL-33): the order-lifecycle credit code was already on main. Out-of-plan #13000 added the four persistent subscribers (`customer_groups:order-cancelled-credit`, `-deleted-credit`, `-confirmed-credit`, `-revived-credit`) and one handler, `lib/orderCreditLifecycle.ts`. The handler takes the per-order advisory lock, re-reads the status through `isCancelledOrderStatus` with `tx.execute`, reinstates `−release.amount` under `reinstate:{reserveKey}`, links on replay, and reports and notifies a refusal. #13000 also added TC-CGRP-8406 (#8406). CG5a (#13351) fixed the refusal's recipients (#8819). CG5b adds no runtime code and keeps the four ids.
- Differences from the plan card (R4): the card's three `…-credit-release` / `…-credit-reinstate` files, `handleOrderCreditRelease` and the telemetry code `customer_groups.order_confirmed_credit_reinstate_refused` do not apply. The revived subscriber is D-R5-CG9, which the card predates. The card's release reason `<eventId>:<orderNumber>` is dropped: the note stays `order_cancelled` / `order_deleted`, which CG4 translates. The real-Postgres cases run in the customer-groups `test:pg-integration` suite (RL-2), not in `*.pg.test.ts`.
- Credit-account list cache: the re-scope expected a stale exposure after a lifecycle pass while `ENABLE_CRUD_API_CACHE` is on, and planned a flush. The defect does not reproduce. TC-CGRP-041 still passed with the flush disabled, because `makeCrudRoute` runs the route's `afterList` on a cache hit too, and that hook computes `exposure` and `available` from the ledger. A lifecycle pass changes no account row. No flush ships, and §6.5 "Ledger note and list exposure" states why. TC-CGRP-041 asserts the primed read is a cache hit.
- Exposure floor (RL-10, owner decision RL-68, D-CG5b-1 = A): there is no floor on a lifecycle release (§6.5 "No floor"). No code.
- §6.5 now states how SA4d's create undo and redo, and SA4c's fenced cancel replay, reach the handlers. §13 gains the cached-list and create undo/redo lines.
- Tests:
  - Unit: every path, the four subscriber ids, and a rolled-back pass that emits nothing. The paths are both cancelled spellings, stale deliveries, delete on a live row, reinstatement, nesting, link-only replay, refusal, failures and invalid deliveries.
  - Real Postgres: the cancel path (reserve 100, settle 40, release 60, reinstate 60), the #9073 revivals, stale deliveries, a 10-round race with the balance check, two cycles and organization isolation.
  - Playwright TC-CGRP-041, through real sales commands: (a) cancel and its undo (#8404), (b) Canceled → On hold → Confirmed (#9073), (c) the create undo and redo (SA4d).
- Issues: #9073 is closed here (credit half; the promotion half is TC-PROM-092 from PR1c). #8404 is credit-verified; its owner keeps it open for the release lines (#13336). #9183 stays open for its other owners; this step covers its lifecycle part.
- Gap for CH6a: `linkCreditReservationToOrder` runs after the order exists. A staff cancel that lands before the link finds no linked reservation, and the credit stays held on a cancelled order. CH6a should link inside the create transaction, or take the `customer_groups_credit_lifecycle:{orderId}` lock and re-check the status when it links.

### 2026-12-22 (cart re-landing step CA7, RL-65)

- §6: optional read-only `checkRequestEligibility` on `CustomerPurchaseApprovalService`. It runs the buyer checks of `requestApproval` that end in `invalid_buyer` and answers `{ eligible: false, reason: 'company_required' }` instead of throwing; `requestApproval` uses it. The cart reads it to tell a storefront before the click that a person buyer cannot request approval (cart §10.1 `approvalRequest`). Additive on a STABLE service type.

### 2026-12-21 (Credit panel extensions, #8421)

- Added the credit section spot in §7. TC-CGRP-037 registers a browser-only test widget on an empty company account list. The component integration tests cover a populated list, switching to a person, loading and failed reads. No API changes.

### 2026-12-19 (Release 5 re-landing step CG5a implemented, #13351)

- CG5a implemented: the in-app type `customer_groups.credit.limit_exceeded` (warning, `in_app`, 168 h), the persistent subscriber `customer_groups:credit-limit-exceeded-notification`, the worker `customer_groups:credit-exposure-audit` on queue `customer_groups.credit_exposure_audit`, its daily per-organization schedule (cron `0 3 * * *`, UTC) in the shared helper `lib/scheduling.ts`, registered by `seedDefaults`, `onOrganizationCreated` (#8440, audit only) and the module upgrade action `customer_groups.register-credit-exposure-audit-schedule` (0.12.0, organization scope, owner decision RL-3).
- Upgrade action: a second, module-owned, organization-scoped action next to #13242's tenant-scoped `customer_groups.register-approval-expiry-schedule`, instead of one `configs` action `customer_groups.register-schedules` (§8.4, §11, §12 R16, §13, §14, §16 amended). It skips an existing schedule, so a schedule an operator disabled stays disabled.
- One notification per refused reinstatement (§10.2): a `credit.limit_exceeded` event with `sourceType: 'order'` is a reinstatement (§6.5) and sends nothing; #13000's `credit.reinstatement_refused` is that order's notification (#8819). The subscriber forwards `sourceType` and `sourceId`; the decision is taken on `sourceType`.
- Link (#9391 item 4): the Credit tab of the v2 company page, or of the v2 person page for a person-held account, when `customers` is enabled and the customer row is live; no link otherwise. No customer name in the body (owner decision RL-55, D-CG5a-1 = A): `customer_entities.display_name` is encrypted and notification variables are stored in plain text.
- Recipients: the company's `account_manager` read from `customer_entity_roles` by tenant and organization (one lookup `resolveAccountManagerUserId`, shared with #13000's notifier), else staff holding `customer_groups.credit.manage` restricted to the organization; the same fallback applies when the notification service refuses the manager as a recipient (deleted user, or a user of another organization), in both notifiers (`notifyAccountManagerOrCreditManagers`). One card per credit account (group key per account, refreshed in place). The audit registration leaves `isEnabled` to the scheduler. Invalid audit jobs and invalid `credit.limit_exceeded` payloads are skipped and reported (`customer_groups.credit_exposure_audit_invalid_payload`, `customer_groups.credit_limit_event_invalid`).
- Money (RL-13): the subscriber validates the payload with zod (`moneySnapshotSchema`, uuid ids, `sourceType` enum) and renders the snapshot amounts; two body keys, `creditLimitExceeded.body` (refusal) and `creditLimitExceeded.auditBody` (audit finding). The audit restores sum and balances with the credit service's `restoreExposure` and compares with `moneyEquals` / `compareMoney`.
- Audit (§11 amended): one statement per page of 200 accounts reads the sum and the balances at the latest `created_at`; drifting when none equals the sum (same-millisecond ties). Read-only; never emits `credit.limit_exceeded`. Error reporting: `customer_groups.credit_exposure_drift`, `.credit_exposure_audit_account_failed` (run continues), `.credit_exposure_audit_failed` (rethrown), `.credit_limit_notification_failed` (subscriber rethrows), `.credit_event_scope_mismatch`, `.schedules.register_failed`.
- Tests: unit suites for the lookups, the notification helper, the subscriber, the worker, the schedules and the upgrade action; a PostgreSQL audit suite (zero drift on a ledger written by reserve, release, settle and adjust; a tie at the latest `created_at`; an altered balance; organization isolation); Playwright TC-CGRP-040. A refused checkout reservation cannot be triggered over HTTP until CH6a.

### 2026-12-18 (Customer-group write audit, #6728)

- Group and membership mutations, terms saves, and group reordering record the operation in the action log. The response includes the standard operation header. Replaying a write requires the current manage feature and tenant and customer-organization scope.
- Undo restores the previous default, the group-delete cascade, and exact original priorities. Cache and query-index refreshes follow a successful commit.
- Integration coverage. `TC-CGRP-041` exercises the write endpoints, reads the corresponding entries through the action-log API, and uses the same undo endpoint as the admin action-log UI. `TC-CGRP-027` covers the organization-restricted list without a customer filter.

### 2026-12-18 (Release 5 re-landing step SA3 implemented, #13164)

- §5.6: the first `getApproval` consumer outside the cart. `sales` resolves `customerPurchaseApprovalServiceFactory` by name with `tryResolve` and a local structural type (no import edge from `@open-mercato/core` to this package), calls it with the public quote acceptance transaction's EntityManager, and compares `serializeMoney(amountGross)` as exact decimals. Absent service → the quote fails closed. `getApproval`, `ApprovalView.amountGross: Money`, `subjectType`, `subjectId`, `customerId` and `status` are now consumed by `sales` and must stay stable.

### 2026-12-18 (Release 5 re-landing step CG8 implemented, #13165)

- CG8 implemented: the in-app type `customer_groups.approval.requested` for staff holding `customer_groups.approvals.decide` (policy `merchant` or `both`, organization-restricted, one notification per approval through its group key); the buyer-decider e-mails on `approval.requested` (policy `buyer` or `both`, requester excluded, at most 100) and the requester e-mail on `approval.approved`, `.rejected` and `.expired` (customer-user requesters only, never on `.withdrawn`); four persistent subscribers; the delivery ledger `customer_purchase_approval_email_deliveries` (§5.6a) with a real `down()`. `customer_purchase_approvals` keeps its 28 columns (no e-mail timestamps, B7).
- Ledger kinds follow the status (`requested`, `approved`, `rejected`, `expired`); a row is written per recipient after `sendEmail` resolves, a racing second write is a no-op on the unique key, and the FK cascades with the approval. Sends run under `Promise.allSettled`; every failure is reported (`customer_groups.approval_email_failed`, `.approval_notification_failed`, `.approval_email_recipients_failed`, `.approval_email_recipient_unusable`, `.approval_event_scope_mismatch`) and the subscriber rethrows one `AggregateError`, so the bus redelivers.
- Payload `amountGross` is read as a `MoneySnapshot` and shown everywhere as `{amount} {currencyCode}`, the snapshot amount exactly. Recipient queries filter tenant and organization, active and non-deleted users, ordered by id; addresses are decrypted (`customer_accounts:customer_user`) and a value that is not an address is skipped and reported. A payload whose scope differs from the subscriber scope is skipped and reported.
- The staff notification links to `/backend/customers/companies-v2/{customerId}` when `customers` is enabled; the `customers` optional dependency is the one CG4 (#13134) declared.
- Owner answers (2026-12-18, RL-46/RL-47): D-CG8-1 = C, e-mails use the tenant key `customer_groups.approval_email_locale` when it names a served locale, otherwise the platform locale. D-CG8-2 = A, the ledger table is in the `customer_groups.purchase_approvals` privacy class and a portal user's rows are deleted on erasure; data exit exports the rows without `recipient_key`. D-CG8-3 = A, one pending re-read through `getApproval` gates both the e-mails and the staff notification.
- Docs: the notification-delivery registry row, the user guide page `user-guide/customers/purchase-approvals` (approver model, who is told how, `approval_expiry_days`, `approval_emails_enabled`, `approval_email_locale`, `PLATFORM_PORTAL_BASE_URL`), the `.env.example` comment and the upgrade-notes fragment.
- Tests: unit suites for the recipients (real encryption), e-mails, notification, subscribers and privacy; a PostgreSQL ledger suite; Playwright TC-CGRP-038 for the decided e-mails. The `requested` channels cannot be driven over HTTP until the cart requests approvals (CA7). Batched RBAC checks stay a follow-up (#8461).

### 2026-12-18 (Release 5 re-landing step CG4 implemented, #13134)

- CG4 implemented: the Credit tab (`customer_groups.injection.credit-panel`) on `detail:customers.person:tabs` and `detail:customers.company:tabs`, gated by `customer_groups.credit.view`; create and edit need `credit.manage`, adjust needs `credit.adjust` (D-R5-7). Limit and hold edits run `customer_groups.credit_account.update` with the CrudForm optimistic lock (D-R5-CG6). Amounts are typed as exact decimals (decimal comma accepted, never rounded; more than two fraction digits refused) and sent as `MoneyInput` (RL-13). The adjust dialog sends an `idempotencyKey`.
- §7.3 states: `available < 0` and prepaid (`available > credit_limit`, D-R5-CG3) warnings, the D-R5-2 statement that payments are not settled automatically (panel text and adjust help text; owner decision RL-44 — a user documentation page is follow-up #13144), company-first handling on person pages, and a no-access state.
- Optional dependency (owner decision RL-48, option b): `customer_groups` declares `customers` in `optionalRequires` with the capability label `customer_groups.optionalRequires.customers`; the person page's link to the company page renders only while the `customers` module is enabled, otherwise the notice text stays without the link. No module-coupling baseline entry.
- §9: the ledger rows carry the additive `orderId`; release entries written by the order lifecycle show their order and a translated reason.
- §13: the UI paths are covered by TC-CGRP-037. Not built (D-R5-CG4): the banner and the create-form pre-fill.

### 2026-12-17 (Release 5 re-landing step CG3b implemented, #12952)

- CG3b implemented: the command `customer_groups.credit.adjust` and `POST …/credit-accounts/:id/adjust` (§9). The body is `{ amount: MoneyInput, note, idempotencyKey? }`. The amount is signed, in the account's currency and at its precision; otherwise the route answers `400 invalid_amount`. The command writes through `customerCreditServiceFactory` on its transactional `em` (`atomicWrite`, `atomicReplay`). The entry, the audit log and the undo's inverse entry therefore commit together, and `credit.adjusted` is emitted after the commit.
- The answer is `200 { entry }`, with `amount` and `balanceAfter` as `MoneyInput`; a replay returns the original entry. Service errors map to the §9.2 statuses inside the command, so the audit-log undo and redo routes answer them too. Messages come from `customer_groups.errors.<code>`; the `invalid_amount` text now covers a negative limit and a zero adjustment.
- §6.5: a redo of an undone adjustment posts a new entry under a fresh `adjust:auto:{uuid}` key (line after rule 8).
- After a committed adjust, undo or redo, the credit-account CRUD cache entry of the account is invalidated.
- The integration spec is TC-CGRP-033.

### 2026-12-17 (Release 5 re-landing step CG7 implemented, #12974)

- CG7 implemented: the three staff and four portal purchase-approval routes (§9), the four approval features (§9.1) with `employee` → `approvals.view`, `portal_admin` → both portal features and `buyer` → `portal.approvals.view`, the decide and list schemas, the error map and the approval i18n. No upgrade action (RL-3 does not apply); the existing-tenant steps are in the CG7 upgrade-notes fragment.
- §5.5 money: every route answers `amountGross` as `MoneyInput`; the reference's `amountGross` string plus `currencyCode` is gone.
- §5.6 derived expiry in lists: each request reads the database clock once. `status=pending` matches live pending rows only, `status=expired` also matches pending rows past `expires_at`, and "pending first" ranks live pending rows only. Both lists rank in SQL (two counts and two ordered, limited id queries), not in memory.
- §5.6 optimistic lock: both decide routes call `enforceCommandOptimisticLockWithGuards`, so no `COMMAND_GUARD_ALLOWLIST` rows are added. Withdraw has no lock header; the compare-and-set on `status = 'pending'` guards it.
- §9 errors: `approval_not_found` (`404`, also for another tenant, organization or company and for a request a non-decider cannot see), `approval_not_pending` (`409`, naming both slots' deciders), `approval_self_decision_forbidden` and `approval_withdraw_forbidden` (`403`); messages are keyed by code. Malformed `ids` or `customerId` answer `400`. A staff decide needs a user identity: an API key without a bound user answers `403` (`approvalDeciderRequired`).
- §9 portal: identity, company and features come from the customer session only. Feature checks go through `customerRbacService.userHasAllFeatures` (wildcards, portal admin), so the `403` body is translated (`approvalAccessForbidden`). The portal mutation guards get `userFeatures: []`. The merchant's decision note is visible to portal users (owner answer RL-35, option a).
- Module dependencies: `customer_groups` lists `customer_accounts` in `optionalRequires`; without it the portal routes answer `401`.
- §13 tests: `route.pagination.integration.test.ts` (real Postgres, `test:pg-integration`) proves pending-first paging, derived-expired ranking and the non-decider filter. TC-CGRP-034 inserts approvals as SQL fixtures and covers `401`/`403`/`404`, the withdraw `404`/`403` split, the lock and compare-and-set `409`s, derived expiry and two-company portal SSE isolation.

### 2026-12-16 (Release 5 re-landing step CG6 implemented, #12745)

- CG6 implemented: `CustomerPurchaseApproval` with the two decision slots and an `amount_gross_` `MoneyColumns` embed (RL-13), no e-mail columns, the partial unique index on the pending subject, and the two slot-decider checks; schema migration with a real `down()` and a separate forward-only backfill of the decision-note encryption map (§8.4, C4). `customerPurchaseApprovalService` and `customerPurchaseApprovalServiceFactory` are registered `.scoped()` with the resolving scope's `customerGroupsService`, and `customer_accounts`' `customerRbacService` and `configs`' `moduleConfigService` are soft peers. Nothing calls the service in production until cart CA6/CA7 and SA3, and there are no routes until CG7.
- §6 factory type: the factory returns `TransactionalCustomerPurchaseApprovalService`, the service plus `drainPendingEvents()`, as for credit (CG2b). A queued event carries no `recipientUserIds`: `emitPendingApprovalEvents(events, { em, rbac })` resolves the portal audience at emit time, after the caller's commit, with the same helper the service uses.
- §6.6 transitions: decide, withdraw and the expiry sweep are each one `UPDATE … RETURNING` guarded on `status = 'pending'`, the slot still `pending` and `expires_at > now()` on the database clock. The decide statement computes the new status with a `CASE` over the other slot in the same statement, and only the call whose statement returned the row emits. This fixes the reference's two-step flip, which let a mid-way decider emit a second `approval.approved` under policy `both`; the real-Postgres suite repeats that race 20 times.
- §5.6 derived expiry: reads report a pending row past `expires_at` as `expired`, and `getActiveApprovalForSubject` returns `null` for it. `requestApproval` first expires a stale pending row of the same subject (emitting `approval.expired` once) so the partial unique index admits the new request; the insert is `ON CONFLICT … DO NOTHING`, so a lost race answers `created: false` and leaves an outer transaction usable.
- §6 `withdrawApproval`: a customer user of another company gets `approval_not_found` (as on decide), and a same-company user who is not the requester gets `approval_withdraw_forbidden`; the company is read from `customer_users`, never trusted from the caller.
- §6 `requestApproval`: a customer-user requester must belong to the buyer company (read from `customer_users`), else `invalid_buyer`; a caller-supplied `expiresAt` must lie after the database clock, else `invalid_expires_at`. When the insert conflicts but the conflicting pending row is decided before the re-read, the sequence (stale expiry, insert, re-read) is retried up to three times.
- §6 factory path: as for credit, the terms read goes through the DI `customerGroupsService` bound to the request `em`, so it takes a second pooled connection while the caller's transaction is open.
- `isCustomerPurchaseApprovalServiceError` is the duck-typed guard (`name` plus a known `code`, #8820).
- §8.4 privacy: the data class `customer_groups.purchase_approvals` (portal users and staff users) keeps the rows with their ids and amounts and clears the decision note of every slot the subject decided; a strict hard delete is blocked with an anonymize fallback (owner decision, option (a)).
- §11: CG6 adds the shared schedule helper `registerCustomerGroupsSchedules` and `seedDefaults` with the hourly tenant-scoped `expire-approvals` registration; the `customer_groups.register-schedules` upgrade action for existing tenants stays in CG5a (RL-18). The release containing cart CA7 must contain CG5a (owner decision, recorded for the release checklist).
- §5.6 `expires_at`: computed in SQL as `now() + (days::double precision * interval '1 day')`, so a fractional `approval_expiry_days` works; an invalid or non-positive setting falls back to 14 days.

### 2026-12-16 — CG6 sequencing (owner decision RL-18 of the eComm Release 5 re-landing)

- §14 Phase 4: CG6 depends on CG1 and CG2b only. CG6 uses nothing from CG3a, CG3b, CG4, CG5a or CG5b. The former CG5b dependency only kept the shared schedule helper in track order.
- §11, §14: CG6 creates the shared schedule helper and `seedDefaults` with the `expire-approvals` registration for new tenants. CG5a adds the `credit-exposure-audit` registration to that helper and ships the `customer_groups.register-schedules` upgrade action, which registers both schedules on existing tenants (§8.4, #8822). CG5a therefore depends on CG6.
- Until CG5a ships, a tenant created before the upgrade has no `expire-approvals` schedule. Reads stay correct through derived expiry (§5.6), and nothing requests an approval before the cart's `request-approval` step (cart CA7).

### 2026-12-16 (Release 5 re-landing step CG3a implemented, #12743)

- CG3a implemented: the staff credit-account routes (§9). List and detail return the module's snake_case columns plus `creditLimit`, `exposure` and `available` as `MoneyInput` (§9's `currencyCode` is the row's `currency_code`). Exposures come from one `getAccountExposures` call per organization on the page. `POST` provisions through `makeCrudRoute` with `resolveMoney`, `credit_currency_unsupported` and `credit_account_exists`. `PUT` runs the audited, undoable command `customer_groups.credit_account.update` with the optimistic lock. The ledger route is read-only. The three credit features are added, and `employee` gets `credit.view`.
- Account creation is a route write, not a command: only limit and hold changes are commands (D-R5-CG6).
- Malformed `ids` answer `400`.
- The integration specs are TC-CGRP-035 and TC-CGRP-036, because TC-CGRP-031 and TC-CGRP-032 were already taken.

### 2026-12-14 (Release 5 re-landing step CG2b implemented, #12565)

- CG2b implemented: `customerCreditService` and `customerCreditServiceFactory` (§6), both registered `.scoped()` and built with the resolving scope's `customerGroupsService`, so an `entry.overrides.di` override and the D-R5-37 fallback apply; every `resolveTerms` call passes `organizationId`. Amounts are `Money` with the §5.5 boundary rescale, exposure is the SQL `SUM`, the identity read goes through `em.execute` with the tenant, organization and `deleted_at` filters, and the §6.3 row lock and §6.5 rules 1–6 and 8 apply. `isCustomerCreditServiceError` is the duck-typed guard. Nothing calls the service in production until CG3a, CG3b, CG5b and CH6a.
- §6 factory type: the factory returns `TransactionalCustomerCreditService`, which is `CustomerCreditService` plus `drainPendingEvents(): PendingCreditEvent[]`. Each item is `{ eventId, payload, options }`, where `options` is `{ persistent: true, tenantId, organizationId }`, and `emitPendingCreditEvents(events)` emits the items exactly as the service does after its own commit.
- §10 / §14: `customer_groups.credit.adjusted` is declared in CG2b with the other four credit events, because `adjustCredit` emits it and the typed emitter accepts only declared ids. CG3b proves that the adjust command emits it after its commit.
- §6 `EntityManager` binding: on the factory path, the terms read goes through the DI `customerGroupsService`, which is bound to the request `em`. It runs before the lock, on a second pooled connection while the caller's transaction is open. This is accepted for Release 5, and the service does not construct its own `CustomerGroupsService` to avoid it. The real-Postgres factory test stubs the terms read for this reason.
- §6.3 unique race: each ledger entry is written in a savepoint (`em.transactional` inside the open transaction). The savepoint has its own identity map (`clear: true`), so it never carries the caller's unflushed entities with it. A lost `(tenant_id, idempotency_key)` race rolls back only the savepoint and resolves, in the still-live transaction, as a replay or `idempotency_key_mismatch`. On the factory path this answers #8820's "key reused on another account" case instead of aborting the caller's transaction.
- §6.3 step 1, settle: `settleCredit` already knows its account from the buyer and the currency. It therefore locks that account first and reads the reservation under the lock, scoped to that account. It does not read the reservation beforehand to learn the account; only `releaseCredit` and `linkCreditReservationToOrder` do.
- §6: `getAccountExposure` answers `no_account` for an account that the scope cannot see, because a `Money` exposure needs the account currency. `getAccountExposures` omits such ids. A reserve key that belongs to another credit account, even one of the same organization and currency, answers `idempotency_key_mismatch` (rule 2). A reserve replay's `check` describes the account at call time, so it can report `on_hold` or `limit_exceeded` beside `reserved: true`.
- §13 / RL-2: the real-Postgres suite is `services/__tests__/customerCreditService.concurrency.integration.test.ts`. It runs on testcontainers, is gated on `OM_PG_INTEGRATION`, and is selected by `yarn workspace @open-mercato/customer-groups test:pg-integration` (CI job `documents-multi-instance`), with no `ci.yml` change. It covers N=20 standalone with the pool size equal to the concurrency, N=20 inside outer transactions through the factory, an outer rollback that publishes nothing, the #8820 cases, organization isolation, and the `moneyToColumns` / `moneyFromColumns` round trip that CG2a handed over.

### 2026-12-14 (Sales tax-rate group picker, #6414)

- The sales tax-rate form exposes its field injection spot and displays the shared group picker in place of its UUID textbox when the widget is available. The Sales picker can clear the group. The tax-rate PUT accepts an explicit `customerGroupId: null` to clear the assignment and preserves the assignment when the field is omitted. TC-CGRP-032 covers create, edit, clear, and reload, verifying persistence and omission through separate GET requests.

### 2026-12-12 (Release 5 re-landing step CG2a implemented, #12388)

- CG2a implemented: `CustomerCreditAccount` and `CustomerCreditLedgerEntry` with `MoneyColumns` money (`credit_limit_`, `amount_`, `balance_after_`) per RL-13, not the reference's `numeric(16,2)`; check constraint `customer_credit_accounts_credit_limit_currency_check` (§5.4); schema migration with a real `down()` (drops the FK and both tables). `yarn money:check-new-code` is clean and `.ai/money-allowlist.json` is unchanged.
- §8.4 / C4: `encryption.ts` declares the two credit maps; the two backfill migrations (`hold_reason`, `note`) are separate, forward-only and run after the schema migration (RL-1). A real-Postgres test proves ciphertext at rest on a scope that existed before the migration.
- Entity-shape validators take `creditLimit` as the shared `MoneyInput` (decimal string, non-negative) and an ISO 4217 `currencyCode`; they also refuse a limit in another currency, mirroring the check constraint. The update schema omits `customerId` and `currencyCode` (fixed at create). Request schemas, the update command (limit currency against the stored account currency, hold-reason state against the stored row) and the precision refusal remain CG3a; the `moneyToColumns`/`moneyFromColumns` round-trip test (§13) lands with the CG2b service that converts.
- Both credit tables are declared privacy-exempt in `privacy.ts` (commercial credit records keyed by the company, or the person when there is no company (§6.5), kept with financial history; the free-text `hold_reason` and `note` are encrypted). The exemption lasts until `customer_groups` declares a privacy handler for credit data. `CustomerCreditAccount` joins the optimistic-lock editable-entity guard; its record_locks decision is OSS-floor-only until the CG3a command route. The append-only ledger is exempt.

### 2026-12-11 (Release 5 re-landing step SA2a implemented, #12307)

- §6.5 / §11 prerequisite met: `sales` emits `sales.order.cancelled`, `.confirmed`, `.deleted` and the new `.revived` as persistent events with trusted `tenantId`/`organizationId` emit options (D-R5-CG8, D-R5-CG9) on every status path, including the undo of a cancellation or a delete and the payment/shipment status writes. The undo of a delete emits the restored status with `previousStatus: null` and never `revived`.
- D-R5-CG10: `isCancelledOrderStatus` is exported from `@open-mercato/shared/lib/sales/orderStatus`; `sales/lib/orderCancellationGuard.ts` re-exports it.
- The order-lifecycle subscribers themselves remain step CG5b.

### 2026-12-11 — credit and approval amounts use Money/MoneyColumns (owner decision RL-13; supersedes C1 for new columns)

- Review follow-up: aligned the ledger transaction, audit-worker and exposure descriptions with `COALESCE(SUM(amount_amount), 0)` / `balance_after_amount`, and the approval authorisation text with `amountGross.currency.code`.

Owner decision RL-13 of the eComm Release 5 re-landing (2026-12-11): the new Release 5 money values follow root `AGENTS.md` since #9978 ("Use `Money`/`Currency` for every NEW monetary value; persist via `MoneyColumns`"; "Never add new `number`/bare decimal-string money fields"), not the 2026-11-19 `ExactDecimalType` model and not an allowlist exception. Spec only; no code. CG2a starts from this text.

- **§5.4–§5.6 columns.** `credit_limit` → `credit_limit_amount`, `credit_limit_currency_code`, `credit_limit_currency_decimal_places`; ledger `amount` → `amount_amount`, `amount_currency_code`, `amount_currency_decimal_places`; `balance_after` → `balance_after_amount`, `balance_after_currency_code`, `balance_after_currency_decimal_places`; approval `amount_gross` → `amount_gross_amount`, `amount_gross_currency_code`, `amount_gross_currency_decimal_places`, replacing the approval's `currency_code`. The account keeps `currency_code` as its identity key, equal to `credit_limit_currency_code`. "Stored at 2 dp" is replaced by the account precision fixed at create.
- **§5.5 Money rule** replaces the C1 paragraph: one shape per layer (`MoneyColumns`, `Money`, `MoneyInput`, `MoneySnapshot`), the service boundary rescales inputs half-up to the account precision (the 2-dp rounding rule kept, because `Money` never rounds implicitly), staff route inputs are refused rather than rounded, Money arithmetic only, the shipped terms columns listed as existing and exempt.
- **§5.4 D-R5-CG5.** Currency read with `resolveCurrency`; an unresolvable currency is refused with `400 credit_currency_unsupported`; the "2 dp assumed without `currencies`" fallback is withdrawn (`Money` has no ISO fallback). The 2-dp-only rule itself is unchanged.
- **§6 contract.** `DecimalString` removed. Credit and approval inputs take one `Money` instead of `amount` + `currencyCode`; `CreditCheck`, `CreditEntryView`, `AccountExposureView` and `ApprovalView` return `Money` (`ApprovalView.currencyCode` removed; `CreditCheck.currencyCode` kept for `no_account`). §6.3 limit check and §6.5 idempotency comparison in Money terms.
- **§7.4, §7.5.** Cart passes the goods gross and checkout the payable total as `Money`; the cart's approval qualification compares the decimal amounts after checking the currency code. Matching dated lines in the cart spec (§18) and the checkout spec (§21).
- **§9, §9.2 wire format.** Amounts in requests and responses are `MoneyInput`; `POST …/credit-accounts` takes `creditLimit: MoneyInput`; `/adjust` takes `amount: MoneyInput`; `invalid_amount` and `credit_currency_unsupported` widened accordingly.
- **§10.1 payloads.** Amounts are `MoneySnapshot`; `ApprovalEventPayload.currencyCode` removed (the snapshot carries it).
- **§8.4, §12, §13, §14, §16.** DB row lists the embeds; new module-dependency row; new R18 (precision change after accounts exist); §13 tests for the rescale, the column round-trip, the route `MoneyInput` refusals and the event snapshots; CG2a–CG7 rows and the CG2a gate (`yarn money:check-new-code`, no allowlist entry); §16 Money row.

### 2026-12-07 (CG1 re-review follow-up, #10005)

- §8.4 types: `LegacyResolvedTerms` is replaced by keeping the existing `ResolvedTerms` / `ResolvedTermsSources` names backward compatible (the four Release 5 fields optional) and adding `NormalizedResolvedTerms` / `NormalizedResolvedTermsSources` for the complete shape; `CustomerGroupsService.resolveTerms` returns `ResolvedTerms` again. Guarded by `services/customerGroupsService.typecheck.ts`.
- D-R5-37: `di.ts` resolves the optional `baseCurrencyService` with the shared `tryResolve` in the resolving scope, so an unregistered `currencies` module still degrades to no base-currency fallback while a registered provider that fails to construct surfaces its error.
- Updated module paths after the eCommerce modules moved out of @open-mercato/core into their own packages.

### 2026-11-24 (CG1 review follow-up, #10005)

- §8.4: a pre-Release 5 `customerGroupsService` override stays valid — `resolveTerms` accepts the `LegacyResolvedTerms` shape and explain-terms normalizes it to the documented defaults.
- US-C1: `GET /api/customer_groups/customer-groups/{id}/terms` gains an additive `inherited` object (per field: value, `source` = `group` \| `tenant_default` \| `base_currency`, `sourceGroup`), resolved from the group's parent chain. The terms form shows it beside each control, and the missing-currency warning judges the effective values, so it stays silent when a parent supplies the currency and fires when an inherited threshold has no currency anywhere.

### 2026-11-19 (Re-landing audit — remediation of `.ai/analysis/pre-implement-2026-08-14-customer-groups-and-b2b-terms-release-5.md`)
Phases 3–4 revised against `main` after #7324 and the closed reference PR #8268 (`bdb747c36a`). Finding ids are the audit's.
- **C1** — §5.3–§5.6: money columns are `numeric` with `ExactDecimalType`; arithmetic through `@open-mercato/shared/lib/decimal`; 2 dp half-up at the service boundary; validators take decimal strings. §6.0: shipped `number` terms compared with `compareDecimals`.
- **C2** — §6, §6.3: `reserveCredit` runs as its own transaction (checkout §7.2 step 4); services bind to the `em` they are built with; new `customerCreditServiceFactory`; identity reads through `em.execute`; the "joins checkout's transaction" rationale and the "stock, then credit" rule removed; nested-transaction test kept as a guard; pool-size test added. Events after the caller's commit (`drainPendingEvents`).
- **C3** — §10.1: required `recipientUserIds` on every `approval.*` payload, cap 100, sentinel when empty; §13 two-company SSE test; R12.
- **C4** — §8.4, §16: three `buildEncryptionMapBackfillSql` migrations with an empty `down()`; §13 ciphertext test; R13.
- **C5** — §6.5, §11: release on `sales.order.deleted`; reinstatement on a transition out of a cancelled status; refusal handling; advisory lock; `isCancelledOrderStatus` (§4.2 exception); §13 cases; R14.
- **C6** — §10, §10.1: `credit.reserved`, `.released`, `.settled` declared and emitted, tested in §13; `credit_account.*` moved to "Later"; the §6.5 audit-log sentence replaced by the ledger-as-audit-trail rule.
- **R4 / §9.2** — error shape `{ error: <translated message>, code }`; codes `invalid_amount`, `invalid_buyer`, `no_account` (422), `reservation_not_found`, `credit_currency_unsupported`, `approval_not_found`; deciders in the `approval_not_pending` body; duck-typed error guards (#8820).
- **R6** — §9 portal routes authenticate in the handler; §4.2, §6.5 identity read wording.
- **B3, B4** — §6, §6.0, §8.4: `organizationId` on `resolveTerms`, the `'base_currency'` sentinel, the UPGRADE entries listed.
- **B5** — §6, §8.4: `customerCreditServiceFactory` and `customerPurchaseApprovalServiceFactory` declared.
- **B7** — new §5.6a delivery ledger; no e-mail timestamp columns; real `down()` on schema migrations.
- **B9** — §9: `GET …/approvals/:id` declared.
- **§8.4 schedules** — `customer_groups.register-schedules` upgrade action and `seedDefaults`; R16. Second ACL sync noted as redundant since #5900.
- **§6 service contract** — `getAccountExposure`, `getAccountExposures`, `adjustCredit`, `ApprovalWithdrawActor`; unknown-key results for link and settle; `sourceType` of `reserveCredit` limited to `checkout | order`; services resolve `customerGroupsService` from DI.
- **§10.2** — `PLATFORM_PORTAL_BASE_URL` requirement (R15), pending re-check, delivery ledger, recipient cap; limit-exceeded notification links and audit-worker notifications documented; new `customer_groups.credit.reinstatement_refused` notification.
- **Config keys** — `customer_groups.approval_expiry_days`, `customer_groups.approval_emails_enabled` documented in the user docs (§8.4).
- **Repo rules** — commands for limit and hold changes (§5.4, §9); `reportError` in every catch (§11, §16); uuid-validated `ids` and `pageSize ≤ 100` (§9).
- **Gaps** — cross-spec call shapes (§6, §7.4, §7.5); approvals require a company (`invalid_buyer`, §6.5); derived `expired` status with the database clock (§5.6, §6.6); withdraw `404`/`403` split (§9, §13); `ON CONFLICT` request creation (§6.6); positive-amount rule (§5.5); ISO uppercase `terms_currency_code` (§5.3).
- **Spec vs. reference** — "spec should change" rows applied in §5.5 (adjust keys, `linked_order_id` write, index), §6 (`ApprovalActor` company re-read, no `expectedUpdatedAt`), §9 (no `[id]` segment on credit accounts, `updated_at` in list rows, `{ ok: true }`), §11 (audit per organization, cron, latest entry order); "reference must change" rows stated as rules where the spec defines them (SQL `SUM`, DI-resolved terms service, adjust atomicity, cap and clock, withdraw expiry guard, `cart_converted_as_quote`).
- **§14** — Phase 3 split into CG1, CG2a, CG2b, CG3a, CG3b, CG4, CG5a, CG5b and Phase 4 into CG6, CG7, CG8, each with its gate; follow-up list.
- **§7.3, §13, §17** — Release 5 UI scope per D-R5-CG4; US-E2 and US-F1 deferred.
- **Nice-to-haves** — §9.1 notes `module` and `dependsOn`; `hold_reason` cleared when the hold is turned off; the audit's "run now" trigger moved to the follow-up.

#### Owner decisions (2026-11-19)
- **D-R5-CG1** — Release unsettled credit on `sales.order.deleted` and reinstate it under `reinstate:<reserveKey>` for the released amount; a refusal leaves the order live, calls `reportError` and notifies with the order link; status read by FK id through `isCancelledOrderStatus`; per-order advisory lock. C5 / O1. Owner, 2026-11-19.
- **D-R5-CG2** — Declare and emit `customer_groups.credit.reserved`, `.released`, `.settled` with tenant/organization scope; defer `credit_account.put_on_hold` / `.released_from_hold`; the ledger, not the action log, is the audit trail of reserve/release/settle/link. C6 / O2. Owner, 2026-11-19.
- **D-R5-CG3** — Exposure may go below zero after `adjust`, `settle` or undo; `available > credit_limit` means prepaid credit, and the admin UI warns. O3. Owner, 2026-11-19.
- **D-R5-CG4** — Release 5 ships the terms-form fields and both warnings (#8663); the staff approvals page, the "no credit account" banner and the account-form pre-fill are deferred to a follow-up. O4. Owner, 2026-11-19.
- **D-R5-CG5** — Credit amounts are always 2 dp in Release 5; an account in a currency whose `decimalPlaces` is not 2 is refused at create with `400 credit_currency_unsupported`. O5. Owner, 2026-11-19.
- **D-R5-CG6** — Credit limit and hold changes are the audited, undoable command `customer_groups.credit_account.update`. O6. Owner, 2026-11-19.
- **D-R5-CG7** — Credit reinstatement fires on any transition of an order out of a cancelled status (to `draft`, `sent`, `confirmed`, `in_fulfillment`, `fulfilled` or `on_hold`), with one state-based, idempotent handler on `sales.order.revived` and `sales.order.confirmed` (event per D-R5-CG9). C5 (promotions audit D4). Owner, 2026-11-19.
- **D-R5-CG8** — `sales.order.cancelled`, `.confirmed` and `.deleted` become persistent emits in step SA2a, the prerequisite of CG5b; before SA2a, delivery to the order-lifecycle subscribers is best-effort and not redelivered. C5 (promotions audit D3). Owner, 2026-11-19.
- **D-R5-CG9** — `sales.order.updated` is emitted nowhere, on `main` or in the reference. Step SA2a adds the persistent event `sales.order.revived`, emitted whenever an order leaves a cancelled status (undo of a cancellation, or a status change to any live status), payload `{ id, orderId, tenantId, organizationId, previousStatus, status }`. Credit reinstatement subscribes to it and to `sales.order.confirmed` with one state-based handler; no subscriber uses `sales.order.updated`. Owner, 2026-11-19.
- **D-R5-CG10** — Names approved: the notification `customer_groups.credit.reinstatement_refused`, and moving `isCancelledOrderStatus` to `@open-mercato/shared` (re-exported from `sales/lib/orderCancellationGuard.ts`, a small `sales` change) so `customer_groups` and `promotions` never import `sales`. Owner, 2026-11-19.

### 2026-10-26 (Release 5 spec revision)
Phases 3 (Credit) and 4 (Approvals) rewritten for eComm Release 5 from `ANALYSIS-2026-10-26-customer-groups-release-5.md`, the owner decisions in `ANALYSIS-2026-10-26-ecommerce-release-5-decisions.md` and the cross-spec review `ANALYSIS-2026-10-26-ecommerce-release-5-cross-spec.md`.
- **§5.3** — four new nullable, inherited terms: `terms_currency_code` (D-R5-4), `approval_policy` (D-R5-1), `allow_quote_requests` (D-R5-20), `requires_po_number` (D-R5-28). `default_credit_limit` only pre-fills (D-R5-5); thresholds use the cart's goods-gross basis.
- **D-R5-37 (owner, after the revision review).** `terms_currency_code` resolved through the chain falls back to the organization's base currency (`sources.termsCurrencyCode = 'base_currency'`); `null` remains only for an organization without a base currency.
- **§5.4** — `organization_id` NOT NULL, account belongs to the company (G11, D-R5-22), operator-only provisioning and banner (D-R5-5), `hold_reason` required and encrypted.
- **§5.5** — `related_entry_id`, write-once `linked_order_id` (C6), `created_by_actor_type`, key unique per `(tenant_id, idempotency_key)` (G2), open amount, 2-dp decimal money (G14).
- **§5.6** — two decision slots with actor-typed columns, policy snapshot, `subject_type: cart | quote` with `checkout_session` removed and `quote` reserved (D-R5-1, D-R5-3, D-R5-23), 14-day default expiry (D-R5-27), one pending request per subject (G8), compare-and-set as the guard (G6). `CustomerEntityRole` / `purchase_approver` is no longer the approver model (G4).
- **§6** — `customerCreditService` and `customerPurchaseApprovalService` as separate DI keys with their own interfaces; `CustomerGroupsService` unchanged (G26). Scoped inputs (G2), decimal strings (G14), `reserveCredit` amount is the caller's full payable total (D-R5-24), `linkCreditReservationToOrder` (C6), approval contract (G3). `ResolvedTerms` gains the four new fields.
- **§6.3** — the `SERIALIZABLE` + retry-helper strategy is replaced by a `PESSIMISTIC_WRITE` row lock joining the caller's transaction (G1, G25).
- **§6.5 (new)** — identity rule (G11, D-R5-22), hybrid settlement (D-R5-2), idempotency rules (G12), commands and undo (G20).
- **§6.6 (new)** — approval lifecycle table with actor, guard and event per transition (G6, G24, D-R5-1, D-R5-3).
- **§7.3–§7.5** — terms-form warnings (D-R5-12, D-R5-29, D-R5-4), credit panel and banner; what cart and checkout rely on (D-R5-18, D-R5-20, D-R5-23, D-R5-32). §7.3's picker source path corrected (G17).
- **§8.4 (new)** — Phases 3–4 backward compatibility: DI keys, frozen events and notification ids, ACL sync commands (D-R5-7), behaviour change of stored thresholds.
- **§9** — real route prefix `/api/customer_groups/customer-groups/` on every row (G17), credit-account detail and `missing` routes, portal approval routes (G5), feature `dependsOn`, portal features and the grant plan (G16, D-R5-7). **§9.2 (new)** error-code catalogue.
- **§10** — `credit.adjusted` and `approval.withdrawn` added; payload types with `tenantId`/`organizationId` (G18, D-R5-32); `portalBroadcast` on approval events; notification type ids and e-mail with a per-tenant switch (G15, D-R5-6).
- **§11** — `expire-approvals` uses compare-and-set; `credit-exposure-audit` defined as a queue worker (G21); `sales.order.cancelled` subscriber (D-R5-2).
- **§12** — R1 and R8 rewritten for the row lock and compare-and-set; new R9 (settlement), R10 (duplicate approvals), R11 (no eligible decider).
- **§13** — coverage for every new staff and portal route and the G23 cases, with tenant and company isolation fixtures.
- **§14** — Phase 3 starts with the lock path and its N=20 and nested-transaction tests; Phase 4 gate; Release 5 status.
- **§15** — decisions recorded as closed; per-approver limits and the cross-currency cap stay deferred.
- **§16** — concurrency, encryption (G22), optimistic locking (G19), commands/undo, portal RBAC and notification rows revised.
- **§17** — US-C1 and US-C2 cover the new terms and the default-group warning; US-E1 revised; new US-E2 (banner) and US-F2 (portal approver); US-F1 covers the two slots; US-B3 (checkout) wording per D-R5-20.
- **TLDR, §3, §4.3** — aligned with the above.

### 2026-10-12 (sales tax resolution pointer)
- **§7.2 names where the rest of tax-rate matching is specified.** Which `SalesTaxRate` row applies by address, date and the row's other columns (channel, priority, compound, validity) is specified by the `sales-tax-rates` provider of the tax-providers roadmap (`2026-10-03-tax-providers-roadmap.md`, in review as #6918; its Spec 2, still to be written) and applies once the organization selects that provider; this spec's set-membership substitution and group precedence (§3.2) stay its rules; `resolveGroups` is that provider's input; the group picker of §7.3 is not shipped for the tax-rate form (its injection spot cannot resolve while `TaxRatesSettings` renders its `CrudForm` without an `entityId`); wiring it is tracked as issue #6414 and coordinated with that provider's admin UI. The TLDR, §7.3, §14 Phase 1 and §17 say the same.

### 2026-10-08 (terms price kind picker, #7077)
- §10: new read-only `GET /api/customer_groups/customer-groups/price-kinds` (`customer_groups.terms.view`) lists the tenant's catalog price kinds as `{ id, code, title }` (`search`, `ids`, `pageSize` ≤ 100; empty when `catalog` is absent). The terms price kind picker and the explain-terms panel read it instead of `/api/catalog/price-kinds`, which requires `catalog.settings.manage` — without that feature the picker was empty and its 403 flash replaced the "terms saved" message.

### 2026-10-05 (storefront release decisions)
- §6 / new §6.0: service inputs show the shipped `tenantId`, and gain an additive `customerIds: string[]` (person first, then company) for `resolveGroups`, `resolveTerms` and `resolveAssortmentScope`. Groups are the union of every id's memberships, ordered by priority, then person before company, then newest. This applies owner decision D3/D3a; the suite-wide shape is in roadmap ADR-7 and SPEC-029 v4.6. Recorded that shipped `ResolvedTerms` uses a per-field `sources` map instead of a single `sourceGroupId`.
- §5.3: recorded that #6709 did not ship `assortment_scope`, that `resolveAssortmentScope()` is a stub returning `null` (its "Phase 5 scope" comment is wrong), and that the column ships with the storefront release (D13).
- §10: listed the event IDs actually shipped. `membership.expired` is declared but never emitted, and `terms.updated`/`group.*` carry no `customerId`, which per-buyer caches must handle with a per-group tag plus a TTL.
- §14: release status.

### 2026-09-30 (review fixes on PR #6709)
- §9: group create returns `{ id, isDefault }` and never fails after commit when the default promotion loses a race.
- §10: new `customer_groups.terms.updated` event, emitted on terms writes together with the group's cache-tag invalidation. Full command/undo support for terms remains tracked in #6728.

### 2026-09-29 (nullable `allow_purchase_on_account`)
- §5.3: `allow_purchase_on_account` is now nullable. `null` means "not set on this group": the value is inherited from the parent chain, falling back to the tenant default `false`. Before, a terms row always carried an explicit `true`/`false`, so saving a child group's terms to change any other field silently switched off purchase-on-account inherited from its parent. The admin form offers Inherit / Allow / Do not allow. Migration `Migration20260929083000_customer_groups` drops the column's `NOT NULL` and default, keeping stored values.

### 2026-09-16 (per-customer assortment overrides)

- **§17** — added **US-C3** for the new entity, and extended US-C2's assortment-scope acceptance criterion so the explain-terms panel names the customer's own override beside the contributing groups. Without it the story map described a panel that would attribute a customer-specific rule to the groups, which is the one answer that panel must not give.

Applied from [Buyer-Scoped Catalog Visibility](./2026-08-21-buyer-scoped-catalog-visibility.md) §3.6, where the user raised per-customer visibility as a requirement in both directions and the algebra, cache rule and storage decisions were taken.

- **New entity §5.7 `CustomerAssortmentOverride`** — one optional, sparse row per customer with `grant_scope` (widens) and `restrict_scope` (narrows), a validity window and a notes field. Declared as an **entity extension** of `customers:customer_entity` in `customer_groups/data/extensions.ts` per root `AGENTS.md`, not as columns on the customer entity.
- **§6 / §6.4** — `resolveAssortmentScope()` resolves the override in the same call and returns `sourceCustomerOverrideId`; the grant joins the union as one more branch, the restriction is intersected over every branch. No new operator, and no change to any consumer: the method already returned a finished `EffectiveAssortmentScope`.
- **§10** — new `customer_groups.assortment_override.*` events with an explicit invalidation duty (buyer context, the override-existence probe, `assortmentScopeHash`-keyed entries) and a stated obligation on `cart`'s trigger-2 re-visibility pass, so an override lapsing cannot reach checkout unchecked.
- **§14** — new Phase 5, sequenced after the visibility spec's cart-enforcement phase.

### 2026-09-06 (sibling amendments applied)

Applied the amendments [Buyer-Scoped Catalog Visibility](./2026-08-21-buyer-scoped-catalog-visibility.md) §0 records against this document, rather than leaving them pending in a sibling file — both documents ship together, so a deferred amendment would have left an implementer building from §6 alone shipping a field a neighbouring spec calls withdrawn.

- **`ResolvedTerms.assortmentScope` withdrawn** (§6), replaced by `resolveAssortmentScope()` returning an `EffectiveAssortmentScope` plus `sourceGroupIds`. Added §6.4 stating why a visibility grant cannot follow §6.1's highest-priority-wins rule. Every other `ResolvedTerms` field is unchanged.
- **`CustomerGroupTerms.assortment_scope`** (§5.3) retyped to the shared `AssortmentScope` from `packages/shared/src/lib/catalog-visibility/`, gaining `excludeCategoryIds` / `excludeTagIds`. Additive jsonb keys inside an already-planned column — no migration change.
- §17 US-C2 updated: the explain-terms panel shows assortment scope in its own row naming every contributing group, not as a `sourceGroupId` scalar.

Also recorded the `PricingContext` ownership split with [Pricing Engine](./2026-08-21-pricing-engine.md) — see §7.1.

### 2026-08-31 (story map)
- Added §17 User Story Map to support the `om-mockup-prototype` backend click-through: 6 epics, 8 stories, UX acceptance criteria (empty/permission/error/optimistic-lock/keyboard/default-value states) derived from §13's UI-path list and §5–§9's data/API contracts. No scope change.

### 2026-08-17 (rev 2)
- Removed `CustomerGroupTerms.tax_display_mode`: found by the `/om-pre-implement-spec` audit on the sibling `SPEC-029-2026-02-17-ecommerce-storefront-module.md` (v4) to be an unreconciled second source of truth alongside `price_kind_id` — the only real gross/net computation path in this codebase (`catalog`'s `LineItemDialog.tsx`) always derives display mode from the price kind's own `displayMode`, never from an independent buyer-level field. Added §6.1a documenting the fix: gross/net is derived downstream by `ecommerce` from the resolved `priceKindId`, not carried in `ResolvedTerms`.

### 2026-08-17 (rev 1)
- Fixed three Critical gaps found by a `/om-pre-implement-spec` audit (see `ANALYSIS-2026-08-14-customer-groups-and-b2b-terms.md` in the upstream repo): removed the functionally-inert `version` optimistic-locking column from `CustomerCreditAccount` (§5.4) and `CustomerPurchaseApproval` (§5.6) in favor of this platform's actual `updated_at` + header-protocol mechanism; added §6.3 Concurrency Strategy specifying that the `SERIALIZABLE`-retry helper for `reserveCredit` has no reference implementation and must be built independently; resolved §7.3's admin-picker coupling direction as `crud-form:<entityId>:fields` widget injection, confirming `catalog`/`sales` gain no new `requires` entry.
- Updated R8 and §16 accordingly.

### 2026-08-14
- Initial specification.
- Grounded in a survey of `customer_group_id` consumers: `catalog/lib/pricing.ts` (lines 65–66 matching, 83–84 scoring), `catalog/api/prices/route.ts`, `catalog/commands/prices.ts`, `catalog/commands/variants.ts`, `catalog/ai-tools/prices-offers-pack.ts`, `catalog/data/entities.ts`, `sales/data/entities.ts` (`SalesTaxRate`) — none of which is backed by an owning table.
- Existing B2B surface reused rather than replaced: `CustomerCompanyProfile`, `CustomerCompanyBilling.payment_terms`, `CustomerEntityRole`, `CustomerPersonCompanyRole`.

- 2026-12-17: Independent review requires current `customer_groups.credit.adjust` authority for adjustment undo/redo as well as POST; replay authorization uses the stored account tenant/organization. TC-CGRP-033 now denies audit-privileged actors lacking the financial feature without changing balances.
