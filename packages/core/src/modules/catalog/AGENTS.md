# Catalog Module — Agent Guidelines

Use the catalog module for products, categories, pricing, variants, and offers.

## Always

1. **MUST use `selectBestPrice` and the resolver pipeline from `lib/pricing.ts`** for pricing logic.
2. **MUST use the DI token `catalogPricingService`** when resolving prices — ensures overrides take effect
3. **MUST register custom pricing resolvers** with explicit priority (`registerCatalogPricingResolver(resolver, { priority })`)
4. **MUST declare widget injections** in `widgets/injection/` and map via `injection-table.ts`
5. **MUST follow the standard event pattern** in `events.ts` for all CRUD and lifecycle events

## Ask First

- Ask before changing price-layer precedence, resolver priority semantics, event IDs, or released widget spot IDs.
- Ask before deleting or changing option schemas that existing variants may reference.

## Never

- Never reimplement catalog pricing inline.
- Never delete option schemas while variants reference them.
- Never bypass `prepareMutation` for catalog AI tools that mutate products, prices, or media.

## Validation Commands

```bash
yarn db:generate
yarn generate
yarn workspace @open-mercato/core build
```

## When You Need Pricing Logic

1. Resolve `catalogPricingService` from DI
2. Use `selectBestPrice` to find the best price for a context
3. Use `resolvePriceVariantId` to find variant-level prices
4. Register custom resolvers with priority (higher = checked first)

Price layers compose in order: base price → channel override → customer-specific → promotional.

```typescript
import { registerCatalogPricingResolver } from '@open-mercato/core/modules/catalog/lib/pricing'
registerCatalogPricingResolver(myResolver, { priority: 10, id: 'my-module.my-resolver' })
```

The default pipeline emits `catalog.pricing.resolve.before|after` events. `pricingResolvers` lives on `globalThis` (survives duplicated module instances, e.g. a standalone app built from this monorepo); pass a stable `id` so re-registering the same resolver on a dev-mode reload is a no-op instead of appending a duplicate.

### Price selection order

Candidate rows are those `matchesContext` admits. When `ctx.priceKindId` is set, that means rows of that kind **plus** rows of any promotional kind (`priceKind.isPromotion === true`, populated relation required), and `buildPriceRowFilter` mirrors this with a `priceKind.isPromotion` relation clause. Keep the two in sync: the filter MUST admit every row the matcher admits.

When multiple price rows match the same context, `selectBestPrice` resolves ties in this order:

1. **Score** (descending) — `custom` > `promotion` > `tier` > `regular`, plus additional points for variant, offer, channel, user, group, and customer scoping. See `scorePrice` for the full rubric.
2. **Buyer order** — when scores tie and both rows are customer-scoped, the row whose `customerId` comes earlier in `ctx.customerIds` (person before company) wins.
3. **`startsAt`** (descending) — when scores tie, the row with the more recent `startsAt` wins.
4. **`minQuantity`** — direction depends on whether the tied rows share the same resolved kind:
    - **Same kind** (e.g. tier vs tier): **descending** — the row with the larger `minQuantity` wins. This implements the standard volume-discount semantic: for `qty=50` with tiers `minQty=10` ($9) and `minQty=50` ($8), the `minQty=50` row applies (issue #1706).
    - **Different kinds** (e.g. promotion vs tier): **ascending** — the row with the smaller `minQuantity` wins. The `+1 for minQuantity > 1` bonus in `scorePrice` can pull a lower-base kind up to the same total as a higher-base kind (e.g. tier `minQty=3` = 3+1 vs promotion `minQty=1` = 4). Ascending across kinds preserves the kind precedence in those collisions.

### Buyer-facing line pricing (`services/catalogBuyerPricingService.ts`)

Per-line resolver (`resolveLinePrice`) for `cart`/`sales` call sites — winning row, derived net/gross, quantity tiers, `priceIsPromotional`. **`ecommerce/lib/storefrontPricing.ts` deliberately does NOT call this**: it has no shared cache across a page's targets, and calling it once per product/variant regressed the Storefront Public API's O(1)-queries-per-page invariant (3.4 Part A, owner decision 2026-10-16, permanent exemption — see that file's header comment).

Both paths MUST derive a missing net/gross side (`deriveBuyerPriceSide`) and select a fallback tax rate (`selectBuyerTaxRate`) through `lib/buyerPriceDerivation.ts`. The storefront gates on `hasPositiveBuyerTaxFactor` and returns `null` for an unusable derivation. `resolveLinePrice` returns an unpriced line for negative applicable rates or out-of-range derivation on the winning row, and suppresses tier advertising if a tier cannot be priced. Both paths pass precision explicitly. Never reimplement this math in a caller.

### Catalog reads for other modules (`services/catalogPriceRowService.ts`)

DI key `catalogPriceRowService`, used by `product_configurator` instead of reading catalog tables. Every method takes the caller's `EntityManager` first and filters by tenant and organization: `resolveProducts`, `resolveSkus` (at most 500 SKUs; a SKU on both a product and a variant is `ambiguous`; `unit` is the base unit tiers use), `resolvePriceKinds` and `findPriceRows` (product items get product-level rows only, variant items add their own rows via `filterRowsForVariant`). Changes must stay additive.

### Resolver-chain tie-break

`registerCatalogPricingResolver`'s chain is sorted by `priority` (descending) using a stable sort, so two resolvers registered at the **same priority** run in **registration order** — the first-registered resolver is asked first. This is deterministic and tested (`lib/__tests__/pricing.test.ts`), not an accident of array order; a resolver depending on running before/after a same-priority peer should still set an explicit, distinct `priority` rather than relying on load order.

## Data Model Constraints

- **Products** — core entities with media and descriptions. MUST have at least a name
- **Categories** — hierarchical. MUST maintain parent-child integrity (no circular references)
- **Variants** — linked to products via `product_id`. MUST reference valid option schemas
- **Prices** — multi-tier with channel scoping. MUST use `selectBestPrice` for resolution
- **Offers** — time-limited promotional pricing. MUST have valid date ranges
- **Option Schemas** — define variant option types. MUST NOT be deleted while variants reference them

## Adding a New Catalog Entity

1. Define the ORM entity in `data/entities.ts`
2. Create validators in `data/validators.ts`
3. Add CRUD routes in `api/` with `openApi` export
4. Add events to `events.ts`
5. Create backend admin pages in `backend/`
6. Run `yarn db:generate` for migrations, then `yarn generate`

## Key Directories

| Directory | When to modify |
|-----------|---------------|
| `api/` | When adding/modifying CRUD routes (products, categories, variants, prices, offers) |
| `backend/` | When changing admin pages (product management, config) |
| `commands/` | When adding undoable product/price operations |
| `components/` | When modifying product forms, category tree, price editors |
| `data/` | When changing ORM entities or validators |
| `lib/` | When modifying the pricing engine or business logic |
| `seed/` | When updating example products for `seedExamples` |
| `services/` | When adding/modifying domain services |
| `subscribers/` | When adding event subscribers (indexing, cache invalidation) |
| `widgets/injection/` | When injecting widgets into other modules (e.g., product selectors in sales) |

## Events

Key events follow the standard pattern in `events.ts`:
- `catalog.product.created/updated/deleted` — CRUD events
- `catalog.pricing.resolve.before/after` — pricing lifecycle (excluded from workflow triggers)

## CLI Commands

- `mercato catalog seed-perf` — deterministic performance-test dataset seeder (`lib/perfSeed/`), built on `@open-mercato/shared/lib/perfSeed` with profile `perf-v2` and checkpoint format `version: 2` (`sha256` + `mulberry32` PRNG/UUIDv5, PostgreSQL session advisory locks via `withPerfSeedLock`, active tenant/org scope validation, `inspectTableSchemas`-aware Kysely chunked inserts, and `inputsChecksum` + saved-anchor resume). Legacy `perf-v1` profiles and v1 checkpoints are retired and rejected with re-seed guidance. Intended for dedicated test tenants (refuses non-empty tenants unless `--allow-non-empty` or `--resume`, and blocks fresh `id`/`SKU-000001` collisions including soft-deleted rows and across seeds). Bulk-inserts rows honoring fail-closed `TenantDataEncryptionService` (including `jsonb` ciphertext encoding via schema inspection + `CATALOG_FALLBACK_JSONB_COLUMNS`), writes `manifest.json` + `catalog.json`, and verifies counts + decrypted reads + ciphertext at rest; run `mercato search reindex --tenant <id> --org <id> --force` and `mercato query_index reindex --tenant <id> --force` afterwards.

## AI Agents in This Module

Two typed AI agents ship from `ai-agents.ts`. See `/framework/ai-assistant/agents` for the full guide. Copy `packages/core/src/modules/customers/ai-agents.ts` + `ai-tools.ts` first; use this module's agents as the catalog-specific reference.

| Agent ID | Mode | Policy | Purpose |
|----------|------|--------|---------|
| `catalog.catalog_assistant` | chat | `read-only` | General operator explorer for products, categories, variants, prices, offers, product media, tags, option schemas, and unit conversions via the base catalog tool pack + general-purpose packs. |
| `catalog.merchandising_assistant` | chat | `confirm-required`; tenant overrides may restrict to `read-only`, never escalate | D18 agent: proposes descriptions, attribute extractions, title variants, and price adjustments; whitelisted product, batch, attribute, and media writes require approval. See `ai-agents.ts`. |

The merchandising assistant is the D18 demo. `<AiChat agent="catalog.merchandising_assistant" />` is injected via `MerchandisingAssistantSheet.tsx` on `/backend/catalog/products` (see `packages/core/src/modules/catalog/backend/catalog/products/page.tsx`). Mutation tools route through `prepareMutation` + the approval-card contract; confirmed batches refresh the DataTable via `catalog.product.updated` events on the DOM event bridge.
