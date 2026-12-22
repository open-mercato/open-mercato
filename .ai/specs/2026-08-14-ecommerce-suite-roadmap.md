# Ecommerce Suite — Module Roadmap & Boundaries

| Field | Value |
|-------|-------|
| **Status** | Specification (umbrella) |
| **Created** | 2026-08-14 |
| **Type** | Roadmap / architecture decision record |
| **Supersedes scope of** | [SPEC-029](./SPEC-029-2026-02-17-ecommerce-storefront-module.md) §14–19 |
| **Related** | [SPEC-055 Promotions](./SPEC-055-2026-02-23-promotions-module.md), [Simple Checkout](./2026-03-19-checkout-simple-checkout.md), [Pay Links](./implemented/2026-03-19-checkout-pay-links.md), [SPEC-026 Catalog Localization](./implemented/SPEC-026-2026-02-11-catalog-localization.md), [WMS Roadmap](./2026-04-15-wms-roadmap.md), [SPEC-071 SEO Helper](./SPEC-071-2026-04-06-seo-helper-validation-visibility.md) |

---

## TLDR

**Key Points:**
- Open Mercato has the back-office half of commerce (`catalog`, `sales`, `wms`, `payment_gateways`, `shipping_carriers`, `customers`, `customer_accounts`) but no selling channel. SPEC-029 tried to close the gap with one 1892-line spec covering a backend module, a public API, a checkout state machine and a complete Next.js application at once.
- This roadmap replaces that monolith with **fourteen scoped specs across eight new modules**, fixes the ownership boundaries between them, and records the architecture decisions that the individual specs must not re-litigate.
- The load-bearing correction: **the cart is a first-class, channel-agnostic module** (`cart`), not a status on a checkout session. Storefront, POS, pay links and AI agents all mutate the same cart contract; checkout consumes a cart and turns it into a `SalesOrder`.
- **B2B is in scope from v1.** Catalog pricing already resolves `customer_id` / `customer_group_id` / quantity tiers / validity windows — the missing pieces are the `CustomerGroup` entity itself (today a dangling UUID column), credit limits, and buyer approval flow.

**Scope:**
- Module inventory, ownership boundaries and dependency direction for the ecommerce suite
- Fourteen specs: what each owns, what it must not own, and in which order they land
- Eleven architecture decisions (ADR-1 … ADR-11) binding on every downstream spec
- Phasing with explicit gating criteria

**Concerns:**
- `customer_group_id` is referenced by `catalog` pricing and `sales` tax rates with no owning table — every B2B feature is blocked on closing that first
- Two competing checkout models exist (SPEC-029 §19 vs. the `@open-mercato/checkout` package); one must be retired explicitly, not left to drift
- Cart totals must flow through `salesCalculationService` or storefront and back-office will disagree on tax, which is a correctness bug, not a cosmetic one

---

## 1) Overview

This is an umbrella specification. It contains no implementable work of its own. It defines the module set that constitutes Open Mercato's ecommerce capability, assigns ownership of every domain concept to exactly one module, fixes the dependency direction between them, and sequences the child specs.

Every child spec in the suite MUST conform to the decisions recorded in §5. A child spec that needs to deviate MUST amend this document first.

---

## 2) Problem Statement

### 2.1 The capability gap

The platform sells nothing. There is no public channel through which a customer can browse an assortment, assemble an order and pay for it. Each of the pieces required to build such a channel exists, but nothing composes them:

| Capability | Owner today | Usable by a storefront? |
|---|---|---|
| Products, variants, categories, option schemas | `catalog` | Yes, via internal APIs only |
| Price resolution incl. customer/group/quantity scoping | `catalog/lib/pricing.ts` | Yes, but no public contract |
| Orders, quotes, tax rates, shipping & payment methods, totals | `sales` | Yes, via commands |
| Stock balances and reservations | `wms` | No availability contract exposed |
| Customer identity for a public visitor | `customer_accounts` | Yes (`CustomerUser`, portal sessions) |
| Domain → tenant routing | `customer_accounts.DomainMapping` | Yes |
| Payment execution | `payment_gateways`, `gateway-stripe` | Yes |
| Assembling a basket | — | **Nothing owns this** |
| Discount evaluation | — | **Spec only** (SPEC-055) |
| Store configuration & branding | — | **Spec only** (SPEC-029) |

### 2.2 Why SPEC-029 cannot be implemented as written

SPEC-029 is a good design document and a bad unit of work.

1. **It spans four deliverables in one document** — a backend module (§6–7, §13), a public API surface (§9, §12), a checkout state machine (§19), and a complete Next.js application including its design system, WCAG compliance and responsive strategy (§14–18). These have different reviewers, different risk profiles and different release cadences.
2. **It models the cart as a checkout session status** (§7.4: *"The checkout session is also the cart. There is no separate cart entity."*). This makes the basket a property of one channel's funnel. POS (SPEC-022), pay links (`@open-mercato/checkout`) and AI purchasing agents each need a basket, and under this model each must either invent its own or borrow the storefront's checkout entity.
3. **It collides with a shipped package.** `@open-mercato/checkout` Phase A is implemented (`CheckoutLinkTemplate`, `CheckoutLink`, `CheckoutTransaction`); Phase B specifies `CheckoutCartItem` plus quote→order conversion. SPEC-029 §19 specifies a parallel session→order path via `workflows`. Two checkout models, both unimplemented past Phase A, both claiming order creation.
4. **It duplicates domain lifecycle management.** `EcommerceStoreDomain` (§7.2) proposes `tls_mode` and `verification_status` alongside the existing `customer_accounts.DomainMapping`, which already carries provider, DNS verification state, TLS failure reasons, retry counters and supersession chains.
5. **It invents availability from nothing.** `availability: 'in_stock' | 'out_of_stock' | 'backorder'` appears in three payload types (§8.4, §8.5, §9.1) with no stated source. `wms` owns `InventoryBalance` and `InventoryReservation`; no contract connects them.
6. **It has no promotions integration**, while SPEC-055 is written against a `cart` module that does not exist and that SPEC-029 does not create.
7. **It is B2C-shaped.** No customer-contract pricing, no quantity break UI, no purchase-on-account, no buyer approval — despite `catalog` already resolving customer-scoped prices.

---

## 3) Module Inventory

### 3.1 New modules

All new modules live in `packages/core/src/modules/<module>/` and follow the standard module layout.

| Module | Owns | Must not own |
|---|---|---|
| `ecommerce` | Store definition, hostname→store binding, sales-channel binding, buyer-context resolution, branding, public read API surface | Cart state, checkout funnel, order creation, product domain model |
| `cart` | `Cart`, `CartLine`, line pricing snapshots, totals, promotion effect application, TTL and abandonment, guest→customer merge | Addresses, shipping selection, payment, order creation, product domain model |
| `promotions` | Promotion rule tree, benefits, codes, usage ledger, evaluation engine | Cart mutation, totals arithmetic, order creation |
| `customer_groups` | `CustomerGroup`, group membership, group-scoped commercial terms, credit limit and exposure, buyer approval policy | Price rows (owned by `catalog`), tax rates (owned by `sales`) |
| `merchandising` | Storefront navigation menus, homepage/landing blocks, banners, category enrichment, curated product sets, cross/upsell rules | Product domain model, CMS pages (owned by `content`) |
| `availability` | The `AvailabilityPolicy` sell-policy layer, its resolution chain, and the reservation/checkout-hold lifecycle (`availability.reserve`/`.release`/`.commit`) | Stock movements, lots, the `InventoryReservation` ledger (owned by `wms`); the base `resolveAvailability()` contract and its catalog-only fallback (owned by `packages/shared`) |
| `assisted_selling` | The buyer↔seller thread and its participants, proposal metadata and lifecycle, the AI proposing agent and its budget, per-store mode configuration, presence disclosure, commission attribution after conversion | `Cart`/`CartLine` and anything priced (owned by `cart`), order creation, the identity of either party, the buyer-facing transport itself (owned by `ecommerce`) |
| `pricing` (optional) | A resolver registered into `catalog`'s existing resolver chain, taking over price resolution when installed | Price rows and the base resolver (both owned by `catalog`); discount effects (`promotions`); totals (`sales`) |

### 3.2 Extended existing modules

| Module | Extension |
|---|---|
| `@open-mercato/checkout` | Becomes the single checkout funnel for every channel, consuming a `cart` rather than owning line items |
| `customer_accounts` | Storefront-facing account area: order history, address book, saved carts, shopping lists, B2B buyer roster |
| `wms` | Registers the authoritative availability provider (id `wms`) into `availabilityProviderRegistry`, backed by `InventoryBalance` / `InventoryReservation` |
| `catalog` | Admin UI for customer/group/quantity-scoped price rows (the data model already supports them) |
| `sales` | Order creation entrypoint used by checkout; purchase-on-account payment method |
| `packages/shared` | Two dependency-free contracts consumed across the suite: `lib/availability/` (base availability query/result types, provider registry, catalog-only fallback) and `lib/catalog-visibility/` (`AssortmentScope`, `EffectiveAssortmentScope`, and the pure `matchesOne`/`matchesScope`/`unionScopes`/`intersectScopes` combinators) |

### 3.3 New application

| App | Purpose |
|---|---|
| `apps/storefront` | Reference Next.js storefront consuming only the public `ecommerce` API surface |

---

## 4) Dependency Direction

```
                          apps/storefront
                                 │  (HTTP only, public API)
                                 ▼
                          ┌─────────────┐
                          │  ecommerce  │  store context, public read API
                          └──┬───┬───┬──┘
             ┌───────────────┘   │   └──────────────┐
             ▼                   ▼                  ▼
      ┌────────────┐      ┌──────────────┐   ┌──────────────┐
      │ catalog    │      │ merchandising│   │ availability │
      │ (products, │      │ (nav, blocks)│   │  (contract)  │
      │  pricing)  │      └──────────────┘   └──────┬───────┘
      └────────────┘                                │ implemented by
                                                    ▼
                                                 ┌─────┐
                                                 │ wms │
                                                 └─────┘

                          ┌──────┐
                          │ cart │◄──── storefront, POS, pay links, AI agents
                          └──┬───┘
             ┌───────────────┼────────────────┬─────────────────┐
             ▼               ▼                ▼                 ▼
      ┌────────────┐  ┌────────────┐  ┌──────────────┐  ┌──────────────┐
      │ catalog    │  │ promotions │  │ availability │  │    sales     │
      │ (pricing)  │  │ (effects)  │  │  (ATP check) │  │ (calculation)│
      └────────────┘  └────────────┘  └──────────────┘  └──────────────┘

                        ┌──────────┐
                        │ checkout │  addresses, delivery, payment, submit
                        └────┬─────┘
                             ├──► cart      (reads and locks a cart)
                             ├──► sales     (creates SalesOrder / SalesQuote)
                             ├──► shipping_carriers  (rate quoting)
                             └──► payment_gateways   (payment intent)

                     ┌──────────────────┐
                     │ customer_groups  │◄── catalog pricing, sales tax rates,
                     └──────────────────┘    cart, checkout, customer_accounts
```

**Rules:**
- Arrows are one-directional. `catalog` MUST NOT know about `cart`; `cart` MUST NOT know about `checkout`.
- Every cross-module edge is an FK id plus a DI-resolved service call. No cross-module ORM relations (root `AGENTS.md`).
- `ecommerce` never mutates. Every write path in the suite goes through `cart` or `checkout`.

---

## 5) Architecture Decisions

### ADR-1 — The cart is a module, not a checkout status

**Decision.** `cart` owns `Cart` and `CartLine` as first-class entities. A cart is identified by an opaque token, is channel-tagged, and outlives any single funnel.

**Rationale.** Four channels need a basket: storefront, POS (SPEC-022), pay links, and AI purchasing agents (`catalog` already ships mutation-approval tooling). A basket bound to a checkout entity forces three of them to duplicate line management, price snapshotting and promotion evaluation.

**Consequence.** SPEC-029 §7.4 `EcommerceCheckoutSession.line_snapshot` is withdrawn. Checkout holds `cart_id`, not lines.

**Rejected alternative.** Cart-as-session (SPEC-029 as written) — simpler by one entity, but pushes basket logic into every channel. Also rejected: extending `CheckoutCartItem` from the pay-links package, because that model was shaped by merchant-defined static link contents, not shopper-mutable baskets.

---

### ADR-2 — `cart` never computes tax or totals itself

**Decision.** `cart` resolves unit prices via `catalogBuyerPricingService.resolveLinePrice(...)` (rev — eComm Release 4, D-R4-3; additive `catalog` service replacing the originally-sketched `catalogPricingService`, which never existed on `develop`), resolves discounts via `promotionsService`, and then delegates all totalling — tax, rounding, adjustments, currency — to `salesCalculationService`.

**Rationale.** A storefront total that disagrees with the order it produces is a correctness defect with financial and legal consequences (invoice mismatch, Omnibus disclosure, VAT). `sales` already owns `SalesTaxRate` and the calculation service used by every back-office document.

**Consequence.** `cart` depends on `sales` for calculation. This is the one place where a read-side module depends on the transactional core; it is deliberate and must not be worked around by reimplementing arithmetic. A pluggable tax provider changes nothing here: the tax-providers roadmap (`2026-10-03-tax-providers-roadmap.md`) applies the provider's result as a phase of the same totalling inside `salesCalculationService`, and gives callers outside `sales` a `sales`-owned resolution service that runs the provider call before `calculateDocumentTotals` (its Spec 1b), so `cart` and `checkout` keep one arithmetic path.

---

### ADR-3 — Checkout is one funnel, owned by `@open-mercato/checkout`

**Decision.** The `@open-mercato/checkout` package is the sole owner of the checkout funnel for all channels. SPEC-029 §19 (workflow-driven `EcommerceCheckoutSession`) is withdrawn. The Simple Checkout spec is rewritten to consume a `cart` instead of defining `CheckoutCartItem`.

**Rationale.** Two unimplemented checkout models both claiming order creation is a guaranteed divergence. Pay links Phase A already ships in this package with a working transaction and payment-callback path; that is the code with production evidence.

**Consequence.** A checkout session references `cart_id`. Locking a cart for checkout is a `cart` state transition requested by `checkout`, not a status owned by `checkout`.

**Consequence: soft dependencies and session transport (added 2026-10-26, Release 5).** `checkout` declares no new `requires` (D-R5-18). Session features resolve `cartService`, `customerCreditService`, `customerPurchaseApprovalService`, `availability`, `promotionsService` and `shippingCarrierService` through `tryResolve`:
- without `cart`, `/api/checkout/sessions/*` answers `503 checkout_sessions_unavailable`;
- without `customer_groups`, purchase on account and approvals are unavailable;
- without `availability`, lines are `not_tracked` (D-R5-9).

Pay links keep their Phase A path end to end. A session is addressed by an opaque token returned once by `POST /api/checkout/sessions` and sent as `X-Checkout-Session-Token`; only its `token_hash` is stored. A session on an identified cart also requires the matching customer session on every route that returns or mutates session data, else `404` (D-R5-33). That includes the create/resume call `POST /api/checkout/sessions` as well as `/api/checkout/sessions/current/*`. A cart-backed pay link seeds its cart through a trusted in-process context built from the link's own tenant and organization, never from request input, with lines only from the merchant's template (D-R5-19).

**Consequence: order creation (D-R5-RM5).** Checkout creates the order directly with `sales.orders.create`. Only the `request_quote` outcome creates a quote (`sales.quotes.create`). Checkout does not create a quote first and convert it.

**Step machine (decided).** The funnel core is a fixed state machine, not a workflow, and no workflow runs in Release 5. B2B approval resumes are event-driven from `customer_groups`. Checkout §5 states the decision and its reasons; §5.1 lists where `workflows` is used later (B.6).

---

### ADR-4 — Availability is a contract, `wms` is one implementation

**Decision.** The suite depends on the shared `resolveAvailability()` contract, not on `wms`:

```typescript
type AvailabilityQuery = {
  tenantId: string
  organizationId: string
  items: Array<{ catalogProductId: string; catalogVariantId?: string | null; quantity: number }>
  channelId?: string | null
  locationIds?: string[] | null
}

type AvailabilityResult = {
  byItem: Record<string, {
    state: 'in_stock' | 'low_stock' | 'out_of_stock' | 'backorder' | 'preorder' | 'not_tracked'
    availableQuantity: number | null   // null = not tracked
    leadTimeDays: number | null
    canFulfil: boolean
    isAuthoritative: boolean           // false for a cached browse-time read
  }>
}
```

*(Abridged; spec 2 §4.1a is canonical.)*

Field names are `catalogProductId` / `catalogVariantId`, matching the `catalog_product_id` / `catalog_variant_id` convention `wms`'s own entities already use. `isAuthoritative` is required because a browse-time read may be up to 60s stale and no caller may treat it as a stock guarantee — only the reservation call is authoritative.

`wms` registers the authoritative implementation (`InventoryBalance` minus open `InventoryReservation`) into an explicit provider registry, by id, rather than relying on module load order. A built-in catalog-only fallback reports `not_tracked` so a storefront works without `wms` installed, and the `availability` module owns the sell-policy layer (`AvailabilityPolicy`) and the reservation lifecycle on top. **Spec 2 owns the canonical shape and location of these types**; this ADR fixes the decision, not the definition.

**Rationale.** Storefront and cart must not query WMS entities directly — that would be a hard dependency on a module many tenants do not run, and a cross-module ORM coupling.

**Consequence.** SPEC-029's three inline `availability` unions are replaced by this contract's `state`. `low_stock` and `preorder` are added; the storefront needs them and they cost nothing now.

**Consequence: the reservation lifecycle (added 2026-10-26, Release 5).**
- **Hold at submit, commit at document creation.** `availability.reserve` takes the authoritative hold at checkout submit, before the sales document exists. Checkout runs `availability.commit` right after it creates the order with `sales.orders.create`, before payment (D-R5-8, D-R5-RM5). The checkout hold becomes an `order` reservation, which nothing expires. A failed or abandoned payment is compensated by cancelling the order, which releases the `order` holds. A quote outcome releases the hold (D-R5-20). `commit` and the expiry sweep transition a hold by CAS on `status = 'active'`.
- **Through `wms`'s transactional service.** `availability` writes through the additive `wmsReservationService` (`reserveInTransaction`, `releaseInTransaction`, `convertInTransaction`, `reserveLinesForCheckout`), never through `wms` entities.
- **Per-line outcomes.** `reserve` returns an `outcome` per line: `held | not_tracked | preorder | backorder | shortfall`. A backorder-enabled line holds `min(requested, sellable)` and admits the rest as backorder with nothing held; only `shortfall` lines fail the reserve (D-R5-9).
- **Not undoable.** `availability.reserve`, `.release` and `.commit` are registered with `isUndoable: false`, like `wms.inventory.reserve/release`; reversal is an explicit counter-action (D-R5-10).
- **`locationIds` keeps its meaning** (locations); the reservation gate gets an additive `warehouseIds` filter (D-R5-31).
- **Order lifecycle inverses (D-R5-RM3).** An order's `order` holds follow its current status, like its credit and promotion usage (ADR-6). Cancelling or deleting the order releases them. Any transition out of a cancelled status, and the undo of a delete, holds them again. The availability spec states what a re-hold does when stock is short. The handlers are persistent, state-based and idempotent, and serialize per order (ADR-6).

---

### ADR-5 — `ecommerce` binds hostnames, `customer_accounts` owns them

**Decision.** SPEC-029's `EcommerceStoreDomain` is reduced to a binding row (`store_id`, `domain_mapping_id`, `is_primary`, `path_prefix`). DNS verification, TLS provisioning, provider selection and supersession stay in `customer_accounts.DomainMapping`.

**Rationale.** `DomainMapping` already implements the hard part — provider abstraction (`traefik`), `verified_at`, `last_dns_check_at`, `dns_failure_reason`, `tls_failure_reason`, `tls_retry_count`, `replaces_domain_id`. Reimplementing a subset in `ecommerce` guarantees two divergent verification state machines.

**Consequence.** Store resolution is a two-hop lookup: hostname → `DomainMapping` (tenant/org) → store binding → `EcommerceStore`. The child spec must specify the cache and invalidation for this hop.

---

### ADR-6 — `CustomerGroup` is a real entity, and it is a prerequisite

**Decision.** A `customer_groups` module introduces `CustomerGroup` and `CustomerGroupMembership`, and becomes the owner of the `customer_group_id` UUID that `catalog` and `sales` already reference.

**Rationale.** `customer_group_id` is consumed today by `catalog/lib/pricing.ts` (specificity score +3), `catalog/api/prices`, `catalog/commands/prices.ts`, `catalog` AI price tooling and `SalesTaxRate` — with no table behind it. Every B2B feature in this suite (contract pricing, group tax treatment, credit terms, assortment scoping) resolves through this id. It is the first thing that must land.

**Consequence.** This module ships before `cart`. Backward compatibility: the column stays a plain UUID with no FK constraint added in the first release, so existing rows carrying arbitrary ids keep working; a reconciliation report lists orphans. Adding the constraint is a later, separately-specified migration. Group tax treatment resolves through the same id in `sales` once the organization selects the `sales-tax-rates` provider named next (the default state of that roadmap, `product-rate`, consults no group). Which `SalesTaxRate` row applies by address, date and the row's other columns (channel, priority, compound, validity) is matched by the `sales-tax-rates` provider of the tax-providers roadmap (`2026-10-03-tax-providers-roadmap.md`, its Spec 2, still to be written), which reads `sales_tax_rates.customer_group_id` as the plain UUID this decision keeps and takes the group set from `customerGroupsService.resolveGroups`. This suite's set-membership substitution (customer groups §7.2) and group precedence (customer groups §3.2) stay its rules; how they combine with the row's `priority` is that provider's specification to state.

**Scope note.** Credit limit, credit exposure, payment terms and approval policy attach to the group and to `CustomerEntity`. `CustomerCompanyBilling` already carries `payment_terms` and is extended rather than replaced.

**Consequence: credit and approval (added 2026-10-26, Release 5).**
- **Services.** Credit is `customerCreditService` and approvals are `customerPurchaseApprovalService`, both in `customer_groups`; `customerGroupsService` gains no credit or approval methods. Credit accounts are created by an operator only (D-R5-5).
- **Credit.** A reservation is serialized by a `PESSIMISTIC_WRITE` row lock on `CustomerCreditAccount` inside one transaction (customer groups G1). It reserves the full payable total, before the order exists (D-R5-24). Payments are settled manually through `/adjust` or by an integration calling `settleCredit` (D-R5-2).
- **Payable amount (D-R5-RM1).** `sales` computes the payable amount, not checkout. Checkout calls `salesCalculationService.calculateDocumentTotals` with the cart's lines, the selected shipping line and the delivery-discount adjustment, and reserves the resulting grand total gross. This is ADR-2's one arithmetic path. After it creates the order, checkout compares the persisted order's grand total gross with the reserved amount; a difference compensates the submit (D-R5-24). The invariant: the credit reserved equals the order's grand total gross.
- **Order lifecycle (D-R5-RM2, D-R5-RM3, D-R5-RM4).** An order's credit hold, stock hold and promotion usage follow its current status. Cancelling or deleting the order releases all three. Undoing the `sales.orders.create` or `sales.quotes.convert_to_order` that made the order removes it like a delete, and `sales` emits `sales.order.deleted` after the undo commits. Redoing an undone create restores the order with its id and emits `sales.order.revived` (and `sales.order.confirmed` when it is confirmed), as the undo of a delete does. A quote conversion emits the event of the order's initial status, as a create does (`sales.order.confirmed` for a confirmed order, #13306). Any transition out of a cancelled status (the undo of a cancellation, or a revival to any live status, not only `confirmed`) and the undo of a delete hold them again. The handlers are state-based and idempotent. They run per order under an advisory transaction lock and re-read the order status before writing, so a late or redelivered event cannot undo a newer transition (customer groups §6.5). A refused credit reinstatement (the account is full, on hold or gone) leaves the order live: the subscriber calls `reportError` and notifies staff with a link to the order (customer groups §6.5). A promotion reinstatement that cannot be backed follows SPEC-055. `sales` emits `sales.order.cancelled`, `.confirmed`, `.revived` and `.deleted` as persistent events (re-land steps SA2a and SA4d, #12644), so a failed lifecycle subscriber is redelivered.
- **Approval policy.** A per-group, inherited term `approval_policy: buyer | merchant | both` (tenant default `buyer`), snapshotted on the request at creation; with `both` the two sides sign in any order, and one rejection ends the request (D-R5-1). The cart is the one approval subject; checkout reuses `Cart.approvalId` and creates no approval of its own. Only a total above the approved amount re-requests approval (D-R5-3). A request expires after 14 days by default (D-R5-27). Only `customer_groups` sends approval notifications (D-R5-6, D-R5-32).
- **Gate.** The threshold and `min_order_value` are compared only in the resolved `terms_currency_code`, which falls back to the organization's base currency when no group in the chain sets one (D-R5-37); a cart in another currency always requires approval (D-R5-4). No channel is exempt (D-R5-29). A guest cart over the threshold is refused (D-R5-12). A quote request (`cart.lock` with `purpose: 'quote'`) skips the gate and `min_order_value` (D-R5-23).
- **New terms**, nullable and inherited: `allow_quote_requests` (D-R5-20) and `requires_po_number` (D-R5-28).

---

### ADR-7 — Buyer context is resolved once, at the edge

**Decision.** `storeContextService.resolve(request)` (DI key registered by `ecommerce/di.ts`) returns a `BuyerContext` alongside the store, and every downstream price, tax, assortment and availability call takes it as input. The shape below is the one SPEC-029 §6 owns (amended 2026-10-05 to match it — SPEC-029 v4.6); channel, currency and locale are **not** buyer fields — they live on `StoreContext` (`channel`, `currencyCode`, `effectiveLocale`):

```typescript
type BuyerContext = {
  customerUserId: string | null      // customer_accounts.CustomerUser
  customerId: string | null          // customers.CustomerEntity — personEntityId ?? customerEntityId ("person wins")
  companyId: string | null           // CustomerUser.customer_entity_id (the company CustomerEntity)
  customerIds: string[]              // every customer entity the buyer acts as, person first, then company
  customerGroupIds: string[]         // customer_groups — union of memberships of all customerIds, priority-ordered
  isAuthenticated: boolean
  taxMode: 'gross' | 'net'           // DERIVED from the resolved price kind's CatalogPriceKind.displayMode
                                     // ('excluding-tax' → 'net', 'including-tax' → 'gross'), SPEC-029 §6.1a — never set independently
  priceKindId: string | null         // catalog.CatalogPriceKind — group terms override the channel default
  allowPurchaseOnAccount: boolean
  approvalRequiredAbove: number | null
  assortmentScope: EffectiveAssortmentScope   // spec 12 §3.3: null = unrestricted, [] = deny-all

  // Amended 2026-09-16 — see "Consequence: the digest is decomposable" below.
  // These carry no information the fields above do not already carry. They are the
  // named, independently-hashable projections of it that every cache key, price
  // projection and price-sort path is built from, so that none of them has to key
  // on the whole context as one opaque value.
  assortmentScopeHash: string        // digest of the canonicalized resolved EffectiveAssortmentScope (spec 12 §3.3/§3.7)
  priceScopeKey: string              // digest of (channelId, currencyCode, priceKindId, sorted customerGroupIds)
  customerOverlayId: string | null   // null when none of customerIds has price rows of its own; otherwise a stable key
                                     // of exactly those ids, person first, ',' joined
}
```

**Rationale.** B2C and B2B differ in *context*, not in code path. Resolving once at the edge means one place to test tenant isolation, and no module re-deriving "is this a B2B buyer" from partial signals.

**Consequence.** Public read endpoints are no longer purely anonymous — an authenticated B2B session changes prices and assortment. Caching keys MUST include the buyer-context digest, and responses for authenticated contexts MUST be marked private. This is a security-relevant requirement, called out in every child spec's risk section.

**Consequence: the buyer is bound to the store's tenant (added 2026-10-05).** `customer_accounts`' request helper (`getCustomerAuthFromRequest`) takes the tenant from the token's own claims and never compares it with the host. `storeContextService.resolve()` therefore MUST compare the portal token's `tenantId` **and** `orgId` with the resolved store's; on a mismatch it rejects the request with `401` rather than resolving a buyer under a foreign identity. This covers path-prefix stores of two organizations on one host, the shared platform/development host, and a bearer token pointed at the wrong store.

**Consequence: the digest is decomposable, not opaque (amended 2026-09-16).** "Caching keys MUST include the buyer-context digest" is necessary but not sufficient, and the suite already discovered why in miniature: `storefront-public-api.md` §9.1 had to split `priceRange` out of the facet block because the block was cached at the wrong granularity, and the fix worked only because `assortmentScopeHash` existed as a *named sub-component* of the digest rather than as an opaque whole. That was a reactive, one-off fix. This amendment generalizes it into a rule:

> Every cache key, projection key and index key in this suite MUST be built from one or more of `BuyerContext`'s **named scope components**. No surface may key on a digest of the whole context where a named component would do.

The three components and why the split is exactly there:

| Component | Varies with | Shared between buyers? |
|---|---|---|
| `assortmentScopeHash` | canonicalized **resolved** `EffectiveAssortmentScope` — never its inputs | Yes — every buyer resolving to the same scope, which after spec 12 §3.6 means every buyer without an assortment override of their own |
| `priceScopeKey` | channel, currency, price kind, group set | Yes — this is the bucket ADR-9 materializes |
| `customerOverlayId` | one customer's own contract rows | No — by construction |

The first component carries the same load-bearing property as the third, for the same reason, once spec 12 §3.6 lets a single customer hold an assortment rule of their own: hashing the *resolved* scope keeps every buyer without an override byte-identical to their group and sharing its entries, while hashing any input — `customerId`, the contributing group ids, or a has-override flag — gives every authenticated buyer a private entry and throws the sharing away. Canonicalization (sorted ids, sorted keys, sorted branches) is part of that requirement, since otherwise two identical scopes hash differently whenever their branches arrive in a different group-priority order.

The load-bearing member is the third one's `null`. In B2B the large majority of authenticated buyers have **no** price rows of their own — for pricing purposes they *are* their group, and may share a bucket, a cache entry and a sort order with every other buyer in it. Only buyers with authored contracts need an individual path. A context that cannot express "this buyer has no overlay" forces every authenticated buyer onto the individual path and throws that away.

**How `customerOverlayId` is computed.** `storeContextService.resolve()` runs one `EXISTS`-per-id query over `catalog_product_variant_prices` filtered by `customer_id IN customerIds`, served by the customer partial index in `pricing-engine.md` Phase 2b, and caches the result per customer id with invalidation on `catalog.price.created|updated|deleted` (amended 2026-10-05: the event IDs are singular, as declared in `catalog/events.ts`), bounded additionally by a TTL so a missed event cannot hold a stale value indefinitely. The overlay key is the subset of `customerIds` that has rows of its own, person first, `,`-joined; it is `null` when that subset is empty. It is a query, not a denormalized column: a stale `has_contract_prices` flag reading `false` would silently serve a contracted buyer their group's prices, which is the same class of disclosure R1 rates Critical, and a flag reading `true` where it should be `false` would quietly cost the sharing win this component exists to buy. One cached `EXISTS` on an index built for it is cheap enough not to trade correctness for.

**Rejected alternative.** Separate `/api/ecommerce/b2b/*` endpoints. Doubles the API surface and the test matrix for what is one resolver difference.

**Consequence: one trusted in-process exception (added 2026-10-26, Release 5, D-R5-22).** "Resolved once, at the edge" assumes a request from the buyer. Some callers act for a buyer without one, or for a buyer who is not the requester:
- assisted-selling proposal authoring, and its re-authoring on merge;
- pay-link cart seeding;
- trusted `api`/`agent` carts with a customer;
- refreshes of a stored cart's identity: the admin re-price, the whole-cart re-price at lock, and a proposal against an existing cart.

They resolve the buyer through `storeContextService.resolveForBuyer({ tenantId, organizationId, storeId?, customerUserId?, customerId? })` (SPEC-029 §6.3). It is the same composition, with the identity taken from stored records. It is in-process only, never cached under the buyer's 60 s key, refuses a store outside the tenant and organization, and returns `assortmentScope` only when a store is given. It is an optional member of `StoreContextService`, so each caller checks that the method exists and states what it does when the method is absent or refuses (SPEC-029 §6.3). No caller builds a buyer identity any other way. Checkout recovery is not a caller, because no recovery path takes a fresh cart lock (SPEC-029 D-R5-SF4).

**Consequence: one trusted command-context helper (X10, D-R5-RM6).** Every command context that is not the acting principal's own request context is built by `buildTrustedCommandContext`. Its import path is `@open-mercato/shared/lib/commands/trusted-context`; the barrel `@open-mercato/shared/lib/commands` re-exports it as a second entry point. In Release 5 it builds the context for pay-link cart seeding, re-authoring a proposal on merge, checkout submit's `sales` and `availability` writes and their compensation, the `availability` service context, and lifecycle subscribers that write as the system. Assisted-selling authoring does not use it, because it runs under the rep's own request. Trusted `api`/`agent` carts do not use it either, because they run under their own principal holding `cart.channel.*`.
- **Input.** `{ tenantId, organizationId, actorType: 'system' | 'user', actorId?, reason }`. `actorId` is required when `actorType` is `'user'`; `reason` is a short machine-readable string.
- **Output.** `{ ctx, auditMetadata }`. `ctx` carries `auth`, the organization scope (`selectedOrganizationId`, `organizationIds`) and, for `'system'`, `systemActor: true`; the caller adds its own `container`. A `'system'` context has `auth: null`. A `'user'` context has `auth: { sub: actorId, tenantId, orgId }` only.
- **Permissions.** The helper loads no ACL and grants no features. A caller acting as a `'user'` checks that user's features itself before it executes a command (re-authoring checks `assisted_selling.proposals.author` and `cart.proposals.author` through `rbacService`, wildcard-aware).
- **Audit.** `auditMetadata.context` is `{ systemActor: 'system:trusted-context', reason }`, under the same `systemActor` key the command bus writes for its own system fallback, so every entry is marked system-initiated.

**Consequence: identity is bound on buyer routes (added 2026-10-26, Release 5).** A token alone no longer re-identifies an identified basket. When a basket or checkout session has `customer_user_id`, every buyer route (`/api/cart/current/*`, `/api/cart/proposals/*`, the assisted-selling buyer thread routes, `/api/checkout/sessions/current/*`) requires, besides its token, the customer session whose `customerUserId` matches; otherwise `404` with the unknown-resource body (D-R5-13, D-R5-21, D-R5-33). For checkout this covers every route that returns or mutates session data, including `POST /api/checkout/sessions` when it resumes a session (ADR-3). Guest baskets stay token-only. This is a behaviour change against Release 4, recorded in `UPGRADE_NOTES.md`.

**Consequence: `cart` applies the same rule to its own write path, not only to reads (added 2026-10-14, eComm Release 4, D-R4-1).** The pre-implementation analysis for Release 4 found `cart-module.md`'s first draft had the storefront route resolve `assortmentScope` for pricing and then pass it to `cart`'s commands as an ordinary, nullable request field — which a direct caller could simply supply as `null` to bypass the entire check, since `undefined` and `null` are different values of the same type. "Resolved once, at the edge" closes that by construction rather than by validation: `cart`'s own public routes resolve `storeContextService` themselves (soft DI, so no registration means no storefront carts rather than an unchecked write) and pass the result to the command as an internal, branded input that no request body can construct — every public request schema is `.strict()` and declares no `assortmentScope`/`channel`/`storeId` field at all. The edge that resolves `BuyerContext` is not only the storefront's read-side route; it is every route, in every module, that accepts a write gated by it. `cart-module.md` rev 9 §6a.1a is the write-side instance of this ADR.

---

### ADR-8 — The storefront shares tokens, not components

**Decision.** `apps/storefront` MUST NOT depend on `@open-mercato/core`. It MAY depend on a new, deliberately small `@open-mercato/storefront-ui` package holding the design tokens and the primitives the storefront actually needs.

**Rationale.** SPEC-029 §14.2 forbids all shared UI, which means reimplementing Button, Badge, Sheet, Dialog, Spinner and their accessibility behaviour a second time. Two independently-maintained accessible dialog implementations is how WCAG regressions ship. The genuine requirement is that the storefront must not pull the back-office bundle — not that it must share no code.

**Consequence.** `@open-mercato/storefront-ui` has a hard size and dependency budget enforced in CI, and MUST NOT import from `@open-mercato/ui`.

---

### ADR-9 — Buyer-scoped prices bucket by group; per-customer contracts are an overlay

*Added 2026-09-16, after an analysis of how this suite's read side behaves once per-customer pricing is actually used.*

**Decision.** When this suite eventually materializes resolved prices — which `storefront-public-api.md` §6.3 already names as the real fix for price sorting and defers to a separate spec — it does so in two pieces with two different cardinalities, and never in one:

1. **Bucket projection.** Key: `(productId, priceScopeKey)`. Cardinality: products × *distinct* `priceScopeKey`s actually in use — channel × currency × price kind × group set. This is the shared, group-level price every buyer without a contract resolves to.
2. **Customer overlay.** Key: `(customerId, productId)`, one entry per id in the buyer's overlay (`BuyerContext.customerOverlayId` names them — person, then company; amended 2026-10-05). Materialized **only for the products that customer has an authored price row for**. Cardinality: the number of contract rows a merchant actually wrote — not products × customers. When a buyer's person and company both carry a row for the same product, the merge applies the person's row over the company's, matching `pricing-engine.md`'s `customerIds` tie-break.

Per-customer prices MUST NOT enter the bucket key space. A sort or price-range facet over a catalogue too large to resolve in memory is a **merge** of a page from the bucket projection with that customer's overlay, not a scan of a per-customer index.

The projection itself is **not specified or built here**. This ADR fixes only its *shape*, because the bucket key is the single decision in it that cannot be retrofitted: every cache key, every context digest and every narrowing predicate written before it either admits this shape or forecloses it.

**Rationale.** This is the problem every platform in this space has already had, and the split above is where the ones that survived it landed. Sylius models the shared half as `ChannelPricing` and, when a search engine is added, normalizes it into the product document; the per-customer half it deliberately does *not* index, applying individual discounts in PHP after retrieval — which is why precise sorting by final price is not available there. Magento took the other road, `catalog_product_index_price` as a full `customer_group × website × product` cartesian, and its reindexing cost is the well-known consequence. The overlay is what lets this suite have Sylius's bounded index *and* correct sorting for contracted buyers: it is sparse by construction, because it materializes authored rows rather than a product space.

**Consequence.**
- `BuyerContext` carries `priceScopeKey` and `customerOverlayId` as separate named components (ADR-7, amended) — the projection is unbuildable without them.
- Price resolution exposes a SQL-shaped narrowing predicate alongside its in-memory matcher, under a soundness invariant (`pricing-engine.md` Phase 2). Without it the pre-projection read path loads every customer's contract rows to serve one buyer.
- The projection, when built, uses the existing `entity_indexes` / `query_index` machinery (generic JSONB projection rows, reindexer, jobs, coverage, queue) rather than a bespoke table — the suite does not own a second projection substrate.
- Until it exists, price sorting stays bounded and **visibly** degraded per `storefront-public-api.md` §6.3, never silently approximate for a buyer whose whole catalogue is negotiated.

**Rejected alternative.** One projection keyed on the full buyer-context digest. It is the simplest thing to write and it is the Magento outcome: every distinct buyer becomes a distinct key, the projection's size tracks customers rather than catalogue, and invalidating one price row touches an unbounded number of rows.

---

### ADR-10 — A proposal is a cart, and acceptance is a merge

*Added 2026-09-22, when spec 13 (assisted selling) needed a way for somebody other than the buyer to put a priced basket in front of the buyer.*

**Decision.** When any party other than the buyer — a sales rep, an AI agent — wants lines in a buyer's basket, it authors a **separate `Cart` carrying the role `kind: 'proposal'`** with `proposed_to_cart_id` pointing at that basket. The buyer accepts or rejects it. **Acceptance is a `cart.merge` with `strategy: 'manual'`; nobody ever writes into a cart they do not own.** The proposal is priced under the *target's* buyer context, never the author's.

Three corollaries bind every spec in the suite:

1. **The unit of acceptance is a cart, not a message.** A conversation — AI or human — is transport. The commitment is the proposal cart. A spec that makes a chat message the thing a buyer accepts is re-litigating this ADR.
2. **AI and human are two actor types on one artifact, not two features.** `assistedSelling.mode: 'ai' | 'rep' | 'both' | 'off'` selects which actor types may author; the artifact, the commands, the acceptance path and the disclosure are identical for both. One code path.
3. **Live is transport over this model, never a second model.** A real-time channel says only *that* something changed; the client re-reads state through the API. This is the same rule R4 in `storefront-app.md` already states from the client side — "the server is authoritative — the client renders session state and never derives it" — and the platform's own event bridges already enforce it by capping SSE payloads at 4 KB and replacing anything larger with a bare `{ truncated, id, entityId }`.

**Rationale.** Everything the acceptance of a suggestion needs already exists in `cart`, built for guest→customer merge: `mergeSummary` for disclosure, `CartMergeLog.source_snapshot` for an append-only pre-merge record, `cart.mergeUndo` for a 15-minute reversal, and a mandatory whole-cart re-price afterwards. `CartMergeLog.strategy` even admitted `'manual'` already, with no policy able to produce it. A proposal-as-merge reuses all of it; a proposal-as-entity-family duplicates a line model, a pricing path and a totals path — and the totals path is the one ADR-2 exists to keep singular.

It also settles `cart-module.md`'s Open Question 4 ("does an AI-proposed line count toward totals before confirmation") by dissolving it: an unaccepted line is not in the buyer's cart at all. The alternative — a per-line `pending` flag — would push a conditional into every totals, promotion and threshold path in the one module whose discipline is that it computes nothing itself.

**Consequence.**
- `cart` gains a **role** (`kind`), not a status: `Cart.status` is unchanged and orthogonal (`cart-module.md` §7a, rev 7).
- `CartLine` attribution becomes `added_by_actor_type` + `added_by_actor_id`, and `CartMergeLog`'s actor becomes polymorphic — a rep is an `auth.User`, a buyer a `customer_accounts.CustomerUser`, and the two tables have no foreign key between them.
- Acceptance is two-step — a pre-flight preview returning a short-lived token, then a confirm that re-resolves — because the price shown in a proposal and the price charged after the merge are resolved at different moments. This is the shape `storefront-customer-account.md` §7.3 already fixed for shopping-list conversion.
- **A merge into a scope-resolving cart must run an assortment re-visibility pass.** Without it, `cart-module.md` §6a.4's channel exemption composes with merge into a bypass of that spec's R11. This is a Critical defect in merge itself, independent of assisted selling, and it ships with `cart` Phase 3 rather than with this feature.
- Two approval planes exist and MUST NOT be conflated. AI→employee is already implemented (`prepareMutation` + `AiPendingAction` + its confirm route) and is not re-specified; proposal→buyer is new. They are not merely conventionally separate: `getAuthFromRequest` (`packages/shared/src/lib/auth/server.ts:479`) rejects any request-path session whose `payload.type === 'customer'` (`:421`), so a buyer is structurally incapable of authenticating against the employee plane.

**Consequence: Release 5 decisions (added 2026-10-26).**
- **Binding.** The proposal routes and the assisted-selling buyer thread routes follow ADR-7's identity binding: an identified target basket needs the matching customer session as well as the cart token (D-R5-13, D-R5-21).
- **Pricing identity.** Authoring resolves the target buyer through `resolveForBuyer` with the thread's store (D-R5-22).
- **Re-author on merge.** When the target basket is merged at login, a live proposal is re-authored as its original author through `buildTrustedCommandContext`, re-running the authoring checks against the merged-into cart. If the author can no longer author, the proposal is superseded and the thread offers one-click re-propose (D-R5-14).
- **No undo-merge.** `/current/undo-merge` refuses a merge whose source is a proposal with `409 merge_undo_not_supported_for_proposal` (D-R5-25). The 15-minute reversal named in the rationale above applies to buyer-to-buyer merges only.
- **Attribution by line.** Checkout passes `lineMap` to `cart.markConverted` (`{ cartLineId, salesOrderLineId }` for an order, `{ cartLineId, salesQuoteLineId }` for a quote) and `cart.cart.converted` carries it (D-R5-16, D-R5-26). The order-level path stays as a degraded safety net.
- **Mode.** In Release 5 `assistedSelling.mode` is limited to `rep | off`; the AI actor of corollary 2 ships later (D-R5-15).

**Rejected alternative.** Letting staff edit the buyer's cart directly, with an audit log. It is what `cart-module.md` §10.2 already forbids, and the forbidding is right: the buyer did not agree to the change, and no amount of logging turns an unagreed mutation into a proposal. Also rejected: making the chat message the unit of acceptance, which forces the buyer to re-enter what was suggested and makes transcription error a pricing error.

---

### ADR-11 — Field mode assembles offline, commits online

*Added 2026-09-22.*

**Decision.** Offline "field mode" — a buyer composing an order while disconnected, then syncing on reconnect — splits into two independently-risked halves that MUST be specified separately: a server-built, buyer-priced **offline pack** for reading, and a client-side **intent outbox** for writing. Neither half is a new module. The pack and outbox contract — manifest shape, outbox intent shape, and the reconciliation function that diffs one against the other — is written channel-agnostic from day one, but starts where its only consumer lives: the pack types in `ecommerce`, the outbox and reconciliation in `apps/storefront`. It moves to `packages/shared` when a second consumer is actually specified, not before. No offline checkout exists anywhere in the suite: every commit — price, tax, credit, stock — happens online, and the outbox replays through `cart.lines.bulkAdd`, a command that already exists.

**Rationale.** Treating "offline" as one PWA feature is the standard way these projects fail, because its two halves have unrelated failure modes. The read half is ADR-7's cross-buyer price-disclosure risk (R1, storefront-public-api §11 / storefront-app §11) at its most literal: a naive service-worker cache of `/products` has no notion of buyer identity, and the device itself becomes the leak — worse than a CDN misconfiguration, because it can be picked up by anyone. The write half is ADR-2's no-client-arithmetic rule under a much longer staleness window (hours to days offline, versus the 30-minute budget cart spec §5.2 trigger 4 assumes) — the outbox has to hold *intent*, never a price or a total, or a stale offline session becomes a promise the server cannot keep. A single spec covering both would under-review one of them.

Channel-agnostic because POS has the identical problem, today parked as an explicit non-goal (`SPEC-022-2026-02-07-pos-module.md:36`, *"Offline mode and sync (Phase 3)"*): a contract shaped around the storefront would guarantee POS's eventual Phase 3 invents an incompatible second sync engine for the same problem. Not yet in `packages/shared`, because a `packages/shared` import path is a frozen contract surface the moment it ships (`BACKWARD_COMPATIBILITY.md`), and freezing it now would fix a storefront- and cart-shaped contract before its second consumer — POS, a Phase 3 non-goal that may not even replay into a cart — has said what it needs. The POS offline spec promotes the contract to `packages/shared/src/lib/offline/` as its first step, against the conformance fixture spec 14 ships.

**Consequence.**
- The pack is keyed on `storeId`, the effective locale and `BuyerContext`'s named scope components (`assortmentScopeHash`, `priceScopeKey`, `customerOverlayId`, ADR-7 amended) — never a whole-context digest — exactly like every other cached surface in the suite, plus a pack-specific `contentOwnerId` whenever the pack's content (order history, buyer pins) depends on the individual customer, because `customerOverlayId` is `null` for customers without contract prices and cannot tell them apart.
- Because replay always re-resolves `BuyerContext` online before mutating the cart, a stale or wrong-identity pack can produce a bad offline *preview* but never an unauthorized *purchase* — the write path's existing checks (cart spec §6a.1) run against the fresh scope regardless of what the offline pack believed.
- Reconciliation on reconnect reuses the cart's existing `priceChanges` / `warnings` response envelope (cart spec §10.1) and the merge-summary visual pattern (cart spec §7.2) rather than a second reconciliation screen. A replay is a plain `bulkAdd`, not a login merge: identical lines sum by quantity (cart spec §4.2) and cart produces no `mergeSummary` for it, so the per-intent outcome is computed client-side by the shared `reconcileOfflineReplay` from the pre- and post-replay cart lines.
- Replay goes through the storefront app's server route handlers, which hold the httpOnly cart-token cookie and resolve `assortmentScope` server-side (cart spec §6a.1); the client never supplies either.
- This spec (14) is additive — two new `ecommerce` read endpoints and one new settings key — plus one clarifying sentence in cart spec §8.2: the idempotency lookup precedes the optimistic-lock check, which replay's lost-response retry depends on and which also makes the storefront's own double-tap retry safe.

**Rejected alternative.** A generic service-worker cache-first strategy across the whole storefront — the common PWA pattern — rejected for the same reason SPEC-029's zero-shared-UI stance and a naive ISR cache were both rejected elsewhere in this roadmap: it solves a problem this suite does not have (a static site) while reintroducing one it already closed (buyer-aware pricing leaking through a cache keyed on the wrong thing).

**Child spec.** [`2026-09-22-offline-field-mode.md`](./2026-09-22-offline-field-mode.md), spec 14 in §6.

---

## 6) Spec Breakdown

| # | Spec | Status | Module(s) | Depends on |
|---|---|---|---|---|
| 1 | `2026-08-14-customer-groups-and-b2b-terms.md` | to write | `customer_groups`, `customers`, `catalog` (admin UI) | — |
| 2 | `2026-08-14-availability-contract.md` | to write | `availability`, `wms` | — |
| 3 | SPEC-029 (rewritten, slimmed) | to rewrite | `ecommerce` | 1 |
| 4 | `2026-08-14-storefront-public-api.md` | to write | `ecommerce` | 1, 2, 3 |
| 5 | `2026-08-14-cart-module.md` | to write | `cart` | 1, 2 |
| 6 | SPEC-055 Promotions (amended) | to amend | `promotions` | 5 |
| 7 | `2026-03-19-checkout-simple-checkout.md` (rewritten) | to rewrite | `@open-mercato/checkout` | 5; in Release 5 also 1, 2, 3 (`resolveForBuyer`) and 6 |
| 8 | `2026-08-14-storefront-merchandising.md` | to write | `merchandising` | 3, 4 |
| 9 | `2026-08-14-storefront-customer-account.md` | to write | `customer_accounts` | 1, 5, 7 |
| 10 | `2026-08-14-storefront-app.md` | to write | `apps/storefront`, `@open-mercato/storefront-ui` | 4, 5, 7, 8 |
| 11 | `2026-08-21-pricing-engine.md` | written | `catalog` (admin UI + resolver hardening), `pricing` (new, optional) | — (Phase 2 is a prerequisite for its own Phase 3 only) |
| 12 | `2026-08-21-buyer-scoped-catalog-visibility.md` | written | `packages/shared`, `customer_groups`, `ecommerce`, `cart` | 1, 3, 5 (amends all three) |
| 13 | `2026-09-22-assisted-selling.md` | written | `assisted_selling` (new), `cart` (seam), `ecommerce` (`resolveForBuyer`, transport), `apps/storefront` (UI) | 5 (rev 8), 3 (`resolveForBuyer`, D-R5-22), 4, 9, 10 |
| 14 | `2026-09-22-offline-field-mode.md` | written | `ecommerce` (two read endpoints, pack types), `apps/storefront` (client route subtree, outbox, reconciliation) | 1, 2, 4, 5, 10, 12 — amends 5 (§8.2 ordering, one sentence); POS (SPEC-022 §3) named as a second, non-suite consumer |

POS's own offline/sync spec (`SPEC-022-2026-02-07-pos-module.md` §3, today a Phase 3 non-goal) is not part of this suite's numbered breakdown; it will consume spec 14's contract.

### 6.1 What each spec must contain beyond the standard checklist

| Spec | Non-obvious required content |
|---|---|
| 11 — Pricing engine | Owns the `PricingContext` **type shape** (`customerGroupIds`, `currencyCode`, the `globalThis` registry fix); spec 1 §3.2 owns the group **tie-break semantics** those ids resolve under. The split is stated in both documents |
| 12 — Buyer-scoped visibility | Amends specs 1, 3 and 5 rather than defining a module of its own; its amendments are **applied in those documents**, not left pending. Owns the multi-group union algebra (a disjunction of conjunctions, not a merged scope object) and the write-side enforcement `cart` otherwise lacked |
| 1 — Customer groups | Migration strategy for orphaned `customer_group_id` values; credit exposure calculation and its concurrency guarantee; approval policy model |
| 2 — Availability | Fallback semantics when `wms` is absent; caching and staleness budget; the oversell window and who owns it |
| 3 — `ecommerce` | Two-hop hostname resolution (`customer_accounts.domainMappingService`, then one `ecommerce` query) and its cache invalidation; `BuyerContext` resolver incl. the portal-token tenant/org binding (`401` on mismatch) and the person + company `customerIds` union; the trusted in-process `resolveForBuyer` (ADR-7, D-R5-22); branding SSR without FOUC |
| 4 — Public API | Buyer-context cache-key digest and private-response rules; facet cross-exclusion cost; rate limiting for unauthenticated traffic |
| 5 — Cart | Price snapshot staleness policy and re-pricing triggers; guest→customer merge conflict rules; optimistic locking; TTL and abandonment events; B2B quantity-break re-evaluation |
| 6 — Promotions | Realignment of the cart interaction API to the actual `cart` contract; code reservation under the cart's locking model |
| 7 — Checkout | Retirement path for `CheckoutCartItem`; cart lock/unlock protocol; quote-vs-order branch for B2B; purchase-on-account against credit limit; idempotency of submit |
| 8 — Merchandising | Boundary against `content` module pages; per-store vs. per-channel scoping; publishing and scheduling |
| 9 — Customer account | B2B buyer roster and approvals in the portal; order history sourced from `sales` without cross-module ORM relations |
| 10 — Storefront app | `@open-mercato/storefront-ui` budget and CI enforcement; WCAG 2.2 AA evidence; RWD; performance targets |
| 13 — Assisted selling | Why the proposal is a **role on `Cart`** and not an entity family, stated against ADR-10; the two approval planes and why they cannot be one; the buyer-scoped transport — which namespace owns it, why the Portal Event Bridge is not it, and the **runtime** polling fallback the CDN makes mandatory rather than optional; the guest buyer, who has no `CustomerUser` and must still be addressable; presence as a non-removable GDPR disclosure rather than a store setting; the AI actor's principal, budget and rate limit; and where commission attribution lands without `sales` gaining a column |
| 14 — Offline field mode | Reading (server-built offline pack) and writing (client-side intent outbox) specified as two independently-risked halves, never as one PWA feature (ADR-11); pack keyed on `storeId`, locale and named `BuyerContext` components, never a whole-context digest; write replay reuses `cart.lines.bulkAdd`'s existing partial-success and `Idempotency-Key` contract (cart spec §6a.1, §8.2) and reconciliation reuses `priceChanges`/`warnings` (cart spec §10.1) and the merge-summary visual pattern (cart spec §7.2) rather than a second screen — replay itself produces no `mergeSummary`; POS (SPEC-022 §3, Phase 3 non-goal) named as the contract's second consumer with cash, register session and hardware explicitly excluded |

Specs 3, 6 and 7 are rewrites/amendments of existing documents. Per `.ai/specs/AGENTS.md`, their filenames are left unchanged — renaming legacy `SPEC-*` files is a separate, explicitly-requested normalization.

---

## 7) Phasing

Each phase is gated: the next does not start until the gate passes.

### Phase 0 — Foundations
Specs 1 and 2. Delivers `CustomerGroup` with membership and commercial terms, and the shared `resolveAvailability()` contract with the `wms` implementation.

**Gate:** `catalog` price rows can be authored against a real group in admin UI and resolve correctly; `resolveAvailability()` returns authoritative state with `wms` installed and a clean `not tracked` fallback without it.

### Phase 1 — Read side
Specs 3 and 4. Store, hostname binding, buyer-context resolver, branding, and the public catalog read API with facets and localization.

**Gate:** an anonymous request and an authenticated B2B request to the same product URL return correctly different prices, with no cross-tenant leakage and no cache bleed between buyer contexts.

### Phase 2 — Write side
Specs 5 and 6. Cart with line management, price snapshots, promotion effects and `salesCalculationService` totals.

**Gate:** cart totals are byte-identical to the totals of the `SalesOrder` the same cart produces; promotions apply identically on the product page and in the cart; a product outside the buyer's assortment is rejected by `cart.lines.add` as well as by the read API (spec 12 §6a) **and cannot enter an enforced cart through a merge from an exempt channel** (`cart-module.md` §6a.5, R13 — added 2026-09-22; the original clause named only the add path, which a merge walks around).

### Phase 3 — Conversion
Spec 7. Checkout funnel: addresses, delivery selection with live rates, payment, order or quote creation, purchase-on-account.

**Gate:** end-to-end B2C purchase and B2B purchase-on-account both produce correct `SalesOrder` documents; submit is idempotent under retry and concurrent double-submit.

**Release 5.** eComm Release 5 lands spec 1 Phases 3–4 (credit, approvals) and spec 2 Phase 3 (reservations) with this phase. The binding sequence is the "Final implementation order" of `analysis/ANALYSIS-2026-10-26-ecommerce-release-5-cross-spec.md`, not this section's phase order. The Release 5 gate adds four criteria to the gate above:
- stock is committed to an `order` reservation before payment (D-R5-8);
- the approval gate holds on every channel (D-R5-29);
- the `request_quote` outcome creates a quote, skips the approval gate, releases the stock hold and reserves no credit (D-R5-20, D-R5-23);
- `cart.markConverted` receives a `lineMap` for both outcomes (D-R5-16, D-R5-26).

### Phase 4 — Experience
Specs 8, 9, 10 and 13. Merchandising, customer account area, the storefront application, and assisted selling.

Spec 13 sits here because it consumes the storefront app (spec 10) it renders in, the public API (spec 4) it reads through, and the account surfaces (spec 9) an identified buyer reaches it from. Its own phasing is async-first: the proposal, the thread and polling ship before any real-time transport, so that "live" is provably a transport change and not a second model.

**Release 5 exception (2026-10-26).** eComm Release 5 ships part of spec 13 with Phase 3, ahead of spec 10: its Phase 1 (with `mode` limited to `rep | off`), Phase 2 items 1, 2 (server side), 3 and 5, and Phase 4 attribution (D-R5-11, D-R5-15, D-R5-16). Its prerequisites are cart §7a and SPEC-029's `resolveForBuyer` (D-R5-22). The storefront tray (Phase 2 item 4), the AI actor (Phase 3) and live transport (Phase 5) stay here, behind spec 10.

**Gate:** WCAG 2.2 AA audit passes; performance targets met; integration tests cover every API path and key UI path per `.ai/qa/AGENTS.md`; a proposal authored by a rep on a different price kind prices identically to the buyer's own resolution.

### Cross-cutting — specs 11 and 12

Neither fits a single phase, because each amends work in several.

- **Spec 11 (pricing engine)** — Phase 1 (the `catalog` price-rule admin UI) is independently shippable at any time and has no suite dependency. Phase 2 (resolver-contract hardening: `customerGroupIds`, `currencyCode`, the `globalThis` registry fix) MUST land **before or with Phase 0's spec 1**, since spec 1 §7.1's consumer change depends on the widened `PricingContext`. Phase 3 (the optional `pricing` module) may land any time after Phase 2.
- **Spec 12 (buyer-scoped catalog visibility)** — its Phase 1 (the `packages/shared` visibility algebra and `customerGroupsService.resolveAssortmentScope()`) belongs with **Phase 0**, since spec 1 ships the group-terms column it operates on. Its Phase 2 belongs with **Phase 1** (`ecommerce` buyer-context composition), and its Phase 3 — the `cart` write-side enforcement — belongs with **Phase 2** and is the highest-priority of the three: without it, a product hidden from browsing is still purchasable through the cart API, so Phase 2's gate below does not pass without it.

---

## 8) Data Models

This umbrella defines no entities. It fixes ownership only:

| Concept | Owning module | Table prefix |
|---|---|---|
| Store, hostname binding, channel binding | `ecommerce` | `ecommerce_` |
| Cart, cart line | `cart` | `cart_` |
| Promotion, rule, benefit, code, usage | `promotions` | `promotion_` |
| Customer group, membership, commercial terms | `customer_groups` | `customer_group_` |
| Navigation, blocks, banners, curated sets | `merchandising` | `merchandising_` |
| Checkout session | `@open-mercato/checkout` | `checkout_` |
| Assisted-selling thread, participants, proposal metadata, attribution | `assisted_selling` | `assisted_selling_` |

No entity may be introduced in a child spec under a prefix owned by another module.

---

## 9) API Contracts

This umbrella defines no endpoints. It fixes the namespaces:

| Namespace | Auth | Owner |
|---|---|---|
| `/api/ecommerce/storefront/*` | Public + optional buyer session | `ecommerce` |
| `/api/ecommerce/*` | `requireAuth`, `ecommerce.*` features | `ecommerce` |
| `/api/cart/*` | Public + optional buyer session, cart-token bound; an identified basket also needs the matching customer session (D-R5-21) | `cart` |
| `/api/checkout/*` | Public + optional buyer session, session bound (`X-Checkout-Session-Token`); a session on an identified cart also needs the matching customer session (D-R5-33) | `@open-mercato/checkout` |
| `/api/customer_groups/*` | `requireAuth`; portal approval routes under `/api/customer_groups/portal/*` use the customer session | `customer_groups` |
| `/api/merchandising/*` | Admin `requireAuth`; read mirror under storefront namespace | `merchandising` |
| `/api/assisted_selling/*` | `requireAuth`, `assisted_selling.*` features — staff and agent principals only | `assisted_selling` |
| `/api/assisted_selling/storefront/*` | Public, **cart-token bound**, rate limited; an identified basket also needs the matching customer session (D-R5-21) | `assisted_selling` |

The buyer's half is split across three namespaces, and the split is on purpose rather than accidental:

- **Proposal read, preview, accept and reject stay under `/api/cart/*`.** They are cart operations on the buyer's own basket, defined by spec 5 §7a, and moving them would give `assisted_selling` a second way to mutate a cart.
- **The thread itself is `/api/assisted_selling/storefront/*`** — public and cart-token bound, following the same `<module>/storefront/*` convention spec 4 uses for `ecommerce`. A guest buyer has no session, so the cart token is the only credential either half can present; the token is therefore the audience key for both. An identified buyer presents the matching customer session as well (D-R5-21).
- **The real-time transport, when it lands, is `/api/ecommerce/storefront/*`.** It is a generic buyer-scoped signal channel, not an assisted-selling feature, and it belongs to the one namespace that already resolves `StoreContext` at the edge and is already rate-limited for unauthenticated traffic.

Every public namespace MUST be rate limited and MUST include the buyer-context digest in its cache key.

---

## 10) Risks & Impact Review

| # | Risk | Severity | Area | Failure scenario | Mitigation | Residual |
|---|---|---|---|---|---|---|
| R1 | Buyer-context cache bleed | **Critical** | `ecommerce`, `cart` | A B2B contract price or restricted assortment is cached under a key omitting the buyer digest and served to an anonymous visitor or a different customer. Confidential pricing disclosed cross-tenant. | Cache key MUST include a digest of `BuyerContext`; authenticated responses marked `Cache-Control: private`; dedicated cross-context isolation tests are a Phase 1 gate criterion | Low — enforced by test, but a new cached endpoint could forget the digest; mitigated by a shared cache-key helper that takes the `StoreContext` (and so `BuyerContext`) as a required argument, plus a structural test that bans resolving the `cache` DI token anywhere in `ecommerce` outside that helper (SPEC-029 §6.1, amended 2026-10-05) |
| R2 | Cart/order total divergence | **High** | `cart`, `sales` | Cart computes tax independently and shows 123,00 zł; the resulting invoice says 123,45 zł. Legal exposure under consumer pricing rules and Omnibus. | ADR-2 mandates `salesCalculationService`; Phase 2 gate requires byte-identical totals; property-based test over the tax matrix | Low |
| R3 | Orphaned `customer_group_id` values | Medium | `catalog`, `sales` | Existing price rows and tax rates reference group ids with no group. After `CustomerGroup` lands, those rows silently never match, changing effective prices. | No FK constraint in the first release; reconciliation report enumerating orphans; admin surfaces unknown-group rows as invalid rather than hiding them | Medium — depends on tenants acting on the report |
| R4 | Two checkout models diverge | **High** | `checkout`, `ecommerce` | SPEC-029 §19 is implemented by one team while Simple Checkout is implemented by another; two order-creation paths with different idempotency guarantees produce duplicate orders. | ADR-3 withdraws §19 explicitly; the SPEC-029 rewrite must state the withdrawal in its changelog | Low |
| R5 | Oversell between browse and submit | Medium | `availability`, `cart`, `wms` | Availability is read without reservation; two buyers check out the last unit concurrently. | Availability at browse time is advisory. The authoritative check is the `availability.reserve` hold at checkout submit, taken before the sales document is created. Checkout's steps commit their own transactions, so atomicity comes from compensation: a failure before the document releases the hold, a failure after it cancels the order, which releases the `order` hold. `commit` runs right after the order is created (D-R5-8), so within the hold TTL there is no unheld window from the hold until `commit` (availability A10). The child specs define the reservation window | Medium — inherent to non-reserving carts; accepted, and the oversell window must be documented, not hidden |
| R6 | Credit limit overshoot, or credit out of step with the order | **High** | `customer_groups`, `checkout`, `sales` | Concurrent purchase-on-account orders each pass an optimistic credit check and jointly exceed the limit. Or an order is deleted, or revived out of a cancelled status, and its credit hold does not follow. | `reserveCredit` takes a `PESSIMISTIC_WRITE` row lock on `CustomerCreditAccount` inside one transaction at submit (customer groups G1), for the full payable amount that `sales` computes, before the order exists (D-R5-24, D-R5-RM1). Delete releases the hold; any transition out of a cancelled status reinstates it; the handlers serialize per order and are redelivered on failure, because the lifecycle events are persistent (ADR-6, D-R5-RM2…RM4) | Medium — undoing a cancellation, or reviving an order, while the credit account is full leaves a live order with no credit hold. The reinstatement is refused, the order stays live, the subscriber calls `reportError`, and staff get a notification with the order link and must lower exposure or settle by hand. Until SA2a ships, lifecycle delivery is best-effort |
| R7 | Suite scope exceeds delivery capacity | Medium | all | Fourteen specs, eight new modules. Partial delivery leaves a storefront that browses but cannot sell. | Phase gating; Phases 0–3 are the minimum shippable set; Phase 4 spec 10 can slip without invalidating the API contract | Medium |
| R8 | `packages/core` bundle growth | Low | `core` | Eight new modules in core means every tenant, including non-commerce ones, carries them. | Modules are opt-in via `modules.ts`; measure and report bundle delta at each phase gate | Low — revisit as a package split if the delta is material |

---

## 11) Open Questions

1. ~~**Checkout step machine**~~ — decided in spec 7: a fixed state machine, not a workflow; no workflow runs in Release 5 (checkout §5, ADR-3).
2. ~~**Guest B2B**~~ — decided: a guest cannot buy on account. Purchase on account needs an identified buyer with a company credit account, and a guest cart over the approval threshold is refused (D-R5-12).
3. **Multi-store carts** — is a cart scoped to one store, or shared across stores in an organization? *Assumed scoped to one store; cross-store baskets have no stated requirement.*
4. **Assortment scoping source** — SPEC-029's `catalog_scope` JSONB on the channel binding, or group-based assortment rules in `customer_groups`? Both have B2B use. Decided in spec 3.
5. **`merchandising` vs `content`** — where does a category landing page with editorial copy live? Decided in spec 8.

---

## 12) Final Compliance Report

| Requirement | Status |
|---|---|
| No cross-module ORM relations | Enforced by §4; every edge is FK id + DI service |
| Tenant/organization scoping | Every new entity carries `tenant_id` + `organization_id`; R1 covers the cache dimension |
| No new `SPEC-*` filename prefixes | New specs use `{YYYY-MM-DD}-{kebab-case}`; legacy names left unchanged per `.ai/specs/AGENTS.md` |
| Backward compatibility | ADR-6 adds no FK constraint in the first release; ADR-3 and ADR-5 withdraw unimplemented spec scope, not shipped contracts. Release 5 changes behaviour on routes shipped in Release 4: D-R5-21 refuses token-only access to an identified basket on `/api/cart/current/*` and the proposal routes, recorded in `UPGRADE_NOTES.md`. Approval thresholds and `min_order_value` start to apply (D-R5-4, D-R5-37), also recorded there. `storeContextService.resolveForBuyer?` is an additive optional method (SPEC-029 §18) |
| Encryption maps | Every new or extended `encryption.ts` map in a suite module ships a `buildEncryptionMapBackfillSql` migration with an empty `down()` (`packages/core/AGENTS.md` → Encryption), because tenant maps are seeded only when a tenant is created |
| Optimistic locking | Required on `Cart` (spec 5) and every user-editable new entity, per root `AGENTS.md` |
| Integration coverage | Each child spec must list coverage for all affected API paths and key UI paths, shipping in the same change |
| Instruction budget | This document lives in `.ai/specs/`, not `AGENTS.md`; no budget impact |

---

## 13) Changelog

### 2026-12-19 (SA4d)
- ADR-6: the undo of an order's create or conversion counts as a delete; the redo of a create counts as the undo of a delete (RL-40). A quote conversion emits the lifecycle event of its initial status (#13306).

### 2026-11-19 (Re-landing audit — remediation of `.ai/analysis/pre-implement-2026-08-14-ecommerce-suite-roadmap-release-5.md`)
- Resolves the nine Important gaps of the pre-implementation audit of the Release 5 revisions.
- **ADR-3**: the session binding covers every route that returns or mutates session data, including the create/resume call (gap 5). The step-machine open point is replaced by checkout's decision (gap 4). Checkout creates the order directly; only `request_quote` creates a quote.
- **ADR-4**: commit follows `sales.orders.create`. New bullet on order-lifecycle inverses for stock (gap 2).
- **ADR-6**: `sales` computes the payable amount for the credit reservation (gap 3). New order-lifecycle bullet for credit, stock and promotion usage, with the refused-reinstatement rule and persistent lifecycle events (gap 2). The threshold currency falls back to the base currency (D-R5-37, gap 6).
- **ADR-7**: the `resolveForBuyer` callers match SPEC-029 §6.3, the method is optional, and checkout recovery is not a caller. The trusted-context helper is described once: the rule for when to use it, its import path, input, output, permissions and audit marker (gap 1).
- **R5**: the no-unheld-window claim holds within the hold TTL. **R6**: covers credit out of step with the order; residual raised to Medium (gap 2).
- **§6**: spec 7's Release 5 dependencies. **§7**: a Release 5 note that points at the cross-spec implementation order and extends the Phase 3 gate (gap 9). **§11**: Q1 and Q2 decided (gap 4).
- **§12**: the BC row names the Release 4 behaviour change of D-R5-21 and its `UPGRADE_NOTES.md` entry (gap 7). New encryption-backfill row (gap 8).

#### Owner decisions
- The D-R5-24 payable amount is computed by `sales` (`salesCalculationService.calculateDocumentTotals` with the selected shipping line and the delivery-discount adjustment), not by checkout arithmetic — D-R5-RM1 (decision 1, gap 3), owner, 2026-11-19.
- A cancellation undone, or any revival out of a cancelled status, with a full credit account leaves the order live; the refused reinstatement calls `reportError` and notifies staff with the order link. Credit and promotion usage are reinstated on any transition out of a cancelled status. R6's residual is Medium — D-R5-RM2 (decision 2, gap 2), owner, 2026-11-19.
- Order-lifecycle inverses for stock, credit and promotion usage: release on order delete, re-hold on revival — D-R5-RM3 (gap 2), owner, 2026-11-19.
- `sales.order.cancelled`, `.confirmed` and `.deleted` become persistent emits, delivered by re-land step SA2a — D-R5-RM4 (gap 2), owner, 2026-11-19.
- Checkout creates the order directly with `sales.orders.create`; only `request_quote` creates a quote — D-R5-RM5 (spec vs. reference row 7), owner, 2026-11-19.
- The trusted-context helper's import path is `@open-mercato/shared/lib/commands/trusted-context`, with the barrel as a second entry point; ADR-7 describes the helper once — D-R5-RM6 (decision 3, gap 1, B2), owner, 2026-11-19.

### 2026-10-26 (Release 5 spec revision)
- Applies the eComm Release 5 owner decisions (`analysis/ANALYSIS-2026-10-26-ecommerce-release-5-decisions.md`) and the cross-spec review (`analysis/ANALYSIS-2026-10-26-ecommerce-release-5-cross-spec.md`). ADR-1, ADR-2, ADR-5, ADR-8, ADR-9 and ADR-11 are unchanged.
- **ADR-3**: soft dependencies (D-R5-18), the `X-Checkout-Session-Token` transport with a stored hash only, session identity binding (D-R5-33), and the trusted pay-link cart seeding (D-R5-19).
- **ADR-4**: the reservation lifecycle. Hold at submit, commit at document creation (D-R5-8), per-line outcomes (D-R5-9), `isUndoable: false` (D-R5-10), the `wmsReservationService` write path, and `warehouseIds` beside `locationIds` (D-R5-31).
- **ADR-6**: credit and approval services, row-lock credit reservation for the full payable amount (D-R5-24), hybrid settlement (D-R5-2), operator-created accounts (D-R5-5), and the `approval_policy`, `terms_currency_code`, `allow_quote_requests` and `requires_po_number` terms (D-R5-1, D-R5-3, D-R5-4, D-R5-12, D-R5-20, D-R5-23, D-R5-27, D-R5-28, D-R5-29, D-R5-32).
- **ADR-7**: the trusted in-process exception `storeContextService.resolveForBuyer` with an optional store (D-R5-22, SPEC-029 §6.3), the shared `buildTrustedCommandContext` helper (X10), and identity binding on every buyer route (D-R5-13, D-R5-21, D-R5-33).
- **ADR-10**: identified-buyer binding (D-R5-13, D-R5-21), pricing through `resolveForBuyer` (D-R5-22), re-authoring as the original author (D-R5-14), no undo-merge of a proposal (D-R5-25), mandatory `lineMap` attribution for orders and quotes (D-R5-16, D-R5-26), and `mode` limited to `rep | off` (D-R5-15).
- **R5** no longer says "inside the order transaction": the hold is taken at submit before the document, compensated on failure, with no unheld window until `commit` (availability A10, D-R5-8). **R6** uses the row lock instead of a serializable transaction (customer groups G1, D-R5-24).
- **§6**: spec 13 depends on spec 3 (`resolveForBuyer`); §6.1's spec 3 row names it. **§7 Phase 4**: the Release 5 exception for spec 13 (D-R5-11, D-R5-15, D-R5-16).
- **§9**: namespaces use the module router's real prefixes, `/api/customer_groups/*` and `/api/assisted_selling/*` (customer groups G17, assisted selling S4), and the buyer namespaces state the identity binding (D-R5-21, D-R5-33).

### 2026-10-12 (tax-providers pointers)
- **ADR-2 and ADR-6 point at the tax-providers roadmap** (`2026-10-03-tax-providers-roadmap.md`, in review as #6918). ADR-2: a pluggable tax provider's result is a phase of the same totalling inside `salesCalculationService`, with a `sales`-owned resolution service for callers outside `sales`. ADR-6: which tax rate applies by address, date and the row's other columns is matched in `sales` by the `sales-tax-rates` provider of that roadmap (its Spec 2, still to be written) once the organization selects it; this suite's set-membership substitution (customer groups §7.2) and group precedence (customer groups §3.2) stay its rules.

### 2026-10-11
- **§3.1, §3.2, ADR-4 and Phase 0 name the shared availability entry point.** `availabilityService` does not exist: the read contract is `resolveAvailability()` in `packages/shared` (§4.1a of [Availability Contract](./2026-08-14-availability-contract.md)) and the writes are the `availability.reserve`/`.release`/`.commit` commands, owned by the `availability` module. The `availability` ownership row and the `wms` registration row now say so, and ADR-4 and the Phase 0 gate use the read call's real name. Recorded from the post-merge review of #5384.

### 2026-10-05
- **ADR-7 amended to SPEC-029 v4.6's `BuyerContext` shape**, closing the divergence the 2026-08-17 `/om-pre-implement-spec` audit of SPEC-029 found and the 2026-10-05 audit found still open. `channelId`, `currencyCode` and `locale` leave `BuyerContext` (they already live on `StoreContext`); `purchaseOnAccount` becomes `allowPurchaseOnAccount`; `isAuthenticated`, `approvalRequiredAbove` and `assortmentScope` are added. The resolver is named by its DI key, `storeContextService`, instead of `ecommerce.storeContext`.
- **Buyer identity is the union of person and company** (owner decision D3/D3a, `ANALYSIS-2026-10-05-storefront-release-decisions.md`): `customerId` is the person when there is one, `companyId` is `CustomerUser.customer_entity_id`, and the new `customerIds` lists both, person first. Groups resolve over both; on equal specificity the person wins. `customerOverlayId` becomes the stable key of whichever of those ids carry their own price rows (or `null`); ADR-9's overlay is materialized per id, person over company.
- `taxMode`'s comment now states the derivation (SPEC-029 §6.1a) instead of "B2C shows gross, B2B typically net".
- `customerOverlayId` invalidation corrected to the real event IDs `catalog.price.created|updated|deleted` (was `catalog.prices.create/update/delete`, which do not exist), bounded by a TTL as well.
- New ADR-7 consequence: the portal token's tenant and organization must match the resolved store's, else `401` (owner decision D4).
- §6.1 row 3 and R1 aligned with the above.

### 2026-10-02
- **Merged with spec 14 (offline field mode) from develop.** Both specs landed against the same base, so their numbering is reconciled here: assisted selling keeps row 13 and ADR-10, offline field mode keeps row 14 and ADR-11, and the TLDR, Scope and R7 counts read fourteen specs, eight new modules (spec 14 adds none) and eleven ADRs. The interim note under §6 saying row 13 "is added by its own PR" is dropped now that it is.

### 2026-09-30
- **Spec 13's cart dependency corrected to rev 8** (§6), matching the spec's own header — rev 8 carries the proposal-seam review fixes spec 13 rev 2 relies on. ADR-10's approval-plane claim now cites the request-path rejection in `getAuthFromRequest` precisely.
- **ADR-10 renumbered to ADR-11** after specification review: the assisted-selling spec (row 13) also adds an ADR-10 and lands first, so this ADR takes the next number. Row 13 is no longer claimed for POS; the TLDR counts now read fourteen specs and eleven ADRs, which assumes the assisted-selling PR is already in.
- ADR-11's contract no longer lands in `packages/shared` up front: it starts channel-agnostic in `ecommerce` and `apps/storefront`, and the POS offline spec promotes it once a second consumer exists. §3.2's `packages/shared` row is back to two contracts.
- ADR-11's key consequence adds `storeId` and the effective locale; its "amends no other child spec" consequence now names the one-sentence cart §8.2 ordering clarification. Row 14's dependencies add specs 1, 2 and 12.

### 2026-09-27
- ADR-10's reconciliation consequence corrected (and a replay-path consequence added) after review of spec 14: a replay is a plain `bulkAdd`, so cart emits no `mergeSummary` for it — only a guest→customer login merge does (cart spec §7.1–§7.2); and replay goes through the app's route handlers with a server-resolved `assortmentScope`, never a client-supplied one. The key consequence now also names `contentOwnerId`, the per-customer content component spec 14 adds. §6.1's spec 14 row amended to match.

### 2026-09-22 (assisted selling)
- **Added ADR-10 — a proposal is a cart, and acceptance is a merge.** Recorded here, before spec 13 was written, because §1 requires it: a child spec that needs to deviate from the decisions in §5 must amend this document first, and spec 13 deviates in a way none of ADR-1…ADR-9 anticipated. ADR-1 fixed that a cart is a module rather than a checkout status and named "AI purchasing agents" among its four consumers, but it addressed only who may *hold* a basket. Nothing in this document said what happens when a party who is not the buyer wants lines in the buyer's basket — and that is the question three separate surfaces were about to answer independently: `cart` (where the lines go), `storefront-app` (how they are shown) and a not-yet-existing module (who proposed them). Three answers to one question is how the suite got ADR-1 in the first place.
- **Added spec 13 to §6, §6.1, §3.1, §7, §8 and §9.** A new module (`assisted_selling`), a new table prefix and a new API namespace, all of which the umbrella must own or it is not the suite's index. This is the failing the 2026-09-06 entry below recorded against specs 11 and 12 — "an implementer using this roadmap as the suite's index would not have found the write-side visibility control spec 12 rates Critical" — and repeating it would have been worse the second time. Corrected the counts with it: twelve specs → thirteen, seven new modules → eight, nine ADRs → ten, in the TLDR, the Scope block and R7.
- **Amended the Phase 2 gate.** It required that "a product outside the buyer's assortment is rejected by `cart.lines.add` as well as by the read API", which names the add path only. `cart-module.md` §6a.4 exempts channels resolving no `StoreContext`, and a merge moves lines from such a cart into an enforced one without re-checking them — so the gate as written passed while the control it exists to prove was walkable around. The gate now names the merge path too (`cart-module.md` §6a.5, R13). That fix belongs to `cart` **Phase 3**, not to spec 13: the defect exists as soon as merge exists.
- **Stated how the buyer's half of assisted selling splits across three namespaces** (§9). A buyer acting on their own basket stays under `/api/cart/*` because a guest buyer has no session to present elsewhere; the thread itself is `/api/assisted-selling/storefront/*`, public and cart-token bound; and the real-time transport belongs to `/api/ecommerce/storefront/*` because that is the namespace that already resolves `StoreContext` and is already rate-limited for anonymous traffic. Without this, the obvious reading — a new module's surfaces all live under its own namespace — would have given `assisted_selling` a second way to mutate a cart.

### 2026-09-22 (offline field mode)
- **Added ADR-10** — offline "field mode" splits into a server-built, buyer-priced offline pack (read) and a client-side intent outbox (write), specified separately because the two have unrelated failure modes; no offline checkout anywhere in the suite. Recorded now, alongside its child spec, so the contract lands in `packages/shared` (per ADR-10's own rationale) rather than inside `apps/storefront`, where POS's eventual Phase 3 offline spec (`SPEC-022-2026-02-07-pos-module.md` §3) would have had to either depend on the storefront app or reinvent the contract.
- Added spec 14 (`2026-09-22-offline-field-mode.md`) to §6 and §6.1. Row 13 is deliberately left open, reserved for POS's own offline/sync spec, which is not part of this suite's numbered breakdown but consumes spec 14's contract.
- §3.2's `packages/shared` row updated from "two dependency-free contracts" to "three" — `lib/offline/` joins `lib/availability/` and `lib/catalog-visibility/`. Left uncorrected, the row would have understated the package the moment spec 14 landed, the same class of staleness §6.1's own history in this changelog already fixes twice over.
- TLDR's ADR count corrected (nine → ten).

### 2026-09-16
- **Added ADR-9** — buyer-scoped prices bucket by `priceScopeKey`, per-customer contracts are a sparse overlay, and the two never share a key space. Recorded now, ahead of the projection spec itself, because the bucket key is the one decision in that future work that cannot be retrofitted: `storefront-public-api.md` §6.3 already defers the projection to a separate spec, but nothing in the suite constrained its shape, so any cache key or digest written in the meantime could have foreclosed it.
- **Amended ADR-7** — `BuyerContext` now carries `assortmentScopeHash`, `priceScopeKey` and `customerOverlayId` as named, independently-hashable scope components, and the suite may no longer key a cache, projection or index on an opaque whole-context digest where a named component would do. `storefront-public-api.md` §9.1 had already been forced into this pattern once, reactively, to stop one buyer's price range leaking to another sharing an assortment scope; generalizing it is what makes ADR-9 expressible at all. Also fixed the ADR count in the TLDR (eight → nine).

### 2026-09-06
- Added specs 11 (`2026-08-21-pricing-engine.md`) and 12 (`2026-08-21-buyer-scoped-catalog-visibility.md`) to §3.1, §3.2, §6 and §7. Both were written after this document and both deviate from it materially — spec 11 introduces a new optional `pricing` module and changes a `catalog` contract; spec 12 introduces a new `packages/shared` contract and amends specs 1, 3 and 5 — so §1's rule that a deviating child spec "MUST amend this document first" applies to both, and neither had. An implementer using this roadmap as the suite's index would not have found the write-side visibility control spec 12 rates Critical.
- Added `packages/shared` to §3.2's extended-modules table: the suite now places two dependency-free contracts there (`lib/availability/`, `lib/catalog-visibility/`), which the ownership tables never acknowledged.
- Corrected the spec count: TLDR and Scope said "nine", §6's table listed ten and R7 said "Ten". Now twelve throughout, matching §6.
- ADR-4's contract shape updated to match the availability spec it governs (field rename, `isAuthoritative`) — see below.
- Phase 2's gate now includes the cart-side assortment check, which is what makes spec 12 Phase 3 a gating deliverable rather than a follow-up.

### 2026-08-14
- Initial umbrella specification.
- Recorded ADR-1 … ADR-8 following an architecture review of SPEC-029 against the implemented codebase.
- Findings driving the decisions: `CatalogProductPrice` already carries `customer_id`, `customer_group_id`, `user_id`, `user_group_id`, `channel_id`, quantity bounds and validity windows, and `catalog/lib/pricing.ts` already scores them by specificity — B2B pricing needs no new price model; `customer_group_id` has no owning table anywhere in the repo despite being consumed by `catalog` pricing/API/commands/AI tooling and `sales.SalesTaxRate`; `customer_accounts.DomainMapping` already implements domain verification and TLS lifecycle that SPEC-029 proposed to duplicate; `wms` already owns `InventoryBalance` and `InventoryReservation` with no availability contract exposed.
