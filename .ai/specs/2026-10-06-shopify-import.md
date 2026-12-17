# Shopify import

| Field | Value |
| --- | --- |
| Date | 2026-10-06 |
| Status | Partial — import slice |
| Issue | [#607](https://github.com/open-mercato/open-mercato/issues/607) |
| Related | [ANALYSIS-005](analysis/ANALYSIS-005-2026-02-24-shopify-integration.md), [SPEC-045b](implemented/SPEC-045b-data-sync-hub.md) |

## TLDR

`@open-mercato/sync-shopify` imports products, customers, orders, and collections from the Shopify Admin GraphQL API into catalog, CRM, and sales. Inventory, metafields, webhooks, and export stay out of this slice.

## Overview

Issue #607 asks for catalog, price, inventory, customer, and order sync. The February 2026 analysis said products, customers, and orders already map onto Open Mercato, and that the missing piece was a connector package. This spec covers that connector's first import path.

## Problem Statement

Operators running a Shopify storefront have no way to pull products, customers, or orders into Open Mercato. The example module only registers a fake `sync_shopify` id so the external-id widget has something to render.

## Proposed Solution

One data-sync integration, `sync_shopify`, with a Dev Dashboard Client ID and client secret. The client exchanges those for a short-lived Admin API token and refreshes it before expiry. A run walks one entity type (`products`, `customers`, `orders`, or `collections`) with Shopify cursor pagination. Each record is upserted by Shopify GID:

- products, variants, and prices go through `catalog.products.*`, `catalog.variants.*`, and `catalog.prices.*` (mutation guards, CRUD events, and indexing stay on the command path)
- customers go through `customers.people.create` / `customers.people.update`
- orders go through `sales.orders.create` once; a second run skips an order that already has an external-id mapping
- collections go through `catalog.categories.create` / `catalog.categories.update`. A custom collection and a smart collection both become a flat catalog category. Smart-collection rules are not stored. Each collection's product connection is drained before the category is saved. A product that already has a `catalog_product` mapping is assigned to that category through `catalog.products.update` `categoryIds`, keeping every category the product already has. A product that was not imported is counted and skipped. A product already at the catalog's 100-category limit is left unchanged. A later run does not remove a product that left the Shopify collection
- product variant connections, order line-item connections, and collection product connections are drained with nested cursors before the parent is imported
- order lines carry discounts (`discountAmount` / `discountAmountBasis: 'line'`), shipping adjustments, and tax amounts, respecting Shopify `taxesIncluded`

The cursor is one run's page position, not a change log, so `persistsSharedCursor` is false. A finished run starts from the top next time. An interrupted run resumes from its own cursor.

## Architecture

```
packages/sync-shopify/src/modules/sync_shopify/
  integration.ts    marketplace registration
  di.ts             DataSyncAdapter + health check
  lib/client.ts     Admin GraphQL client, *.myshopify.com only
  lib/importer.ts   catalog, customer, order, and collection commands
  lib/collections.ts  category text and assignment merge
  lib/adapter.ts    streamImport
  lib/preset.ts     OM_INTEGRATION_SHOPIFY_* env bootstrap
```

Credentials: `shopDomain`, `clientId`, `clientSecret`, optional `apiVersion` (default `2026-07`). A stored `accessToken` is still accepted when the client credentials are absent, so an older saved row keeps working until it is replaced. The credentials API treats this legacy value as write-only, using the same masking and save semantics as the client secret.

Env preset, applied from `setup.ts` and `yarn mercato sync_shopify configure-from-env`:

- `OM_INTEGRATION_SHOPIFY_SHOP_DOMAIN`
- `OM_INTEGRATION_SHOPIFY_CLIENT_ID`
- `OM_INTEGRATION_SHOPIFY_CLIENT_SECRET`
- `OM_INTEGRATION_SHOPIFY_API_VERSION` (optional)
- `OM_INTEGRATION_SHOPIFY_FORCE` (optional overwrite)

The app version needs `read_products`, `read_customers`, and `read_orders`, and the app must be installed on the shop. The client credentials grant only works when the app and the shop belong to the same Dev Dashboard organization. The issued token lasts 24 hours; the process cache refreshes it one minute before expiry.

## Data Models

No new tables. External ids are stored on the existing sync mapping:

| Shopify GID | Internal type |
| --- | --- |
| Product | `catalog_product` |
| ProductVariant | `catalog_product_variant` |
| Customer | `customer_person` (customer entity id) |
| Order | `sales_order` |
| Collection | `catalog_product_category` |

Shopify variant prices are written through `catalog.prices.create/update` with `unitPriceGross` so the catalog tax calculation service derives net/gross. Order lines use gross pricing when Shopify `taxesIncluded` is true and net pricing otherwise. Tax-inclusive line discounts are converted to net amounts for the sales command contract; source gross discounts remain the basis for detecting unallocated order discounts. Multiple tax lines on an item contribute their combined rate. Shipping and tax adjustments use `sales.orders.create`.

Initial order imports read `totalReceivedSet`, `totalRefundedSet`, `totalOutstandingSet`, `currentTotalPriceSet`, and `currentTotalTaxSet`. Captured and refunded amounts are recorded through `sales.payments.create`, including partially paid and refunded orders. A negative custom adjustment carries the reduction from original to current order totals, including tax, so refunded orders retain the source balance. Later changes to an already imported order remain outside this slice.

## API Contracts

No new HTTP routes. Runs use the existing `POST /api/data_sync/run` with `providerKey: shopify`.

## Risks & Impact Review

| Risk | Severity | Area | Mitigation | Residual |
| --- | --- | --- | --- | --- |
| A resumed full walk re-applies every product and customer | Medium | data sync | Upserts are keyed by GID. Orders that already mapped are skipped | Product edits in Open Mercato are overwritten on the next product run |
| Catalog price treats the Shopify amount as both net and gross | Medium | catalog | Documented. Tax-accurate prices need a later tax mapping | Prices can disagree with a tax-excluded price kind |
| Order import does not update an existing order | Medium | sales | Skip is explicit in the item payload (`already_imported`) | Later Shopify edits (refunds, edits) are not pulled |
| Orders imported before their products have lines without a catalog link | Low | sales | The line still carries the title, quantity, and price | Re-running orders does not backfill the link |
| Client secret can mint a token that reads the whole shop | High | credentials | The secret is a secret credential. Issued tokens stay in process memory. The client accepts only `*.myshopify.com` and strips the secret from token-endpoint errors | A leaked secret is a full read of products, customers, orders, and collections until it is rotated |
| Collection import adds membership and does not remove it | Medium | catalog | Assignment merges the Shopify category into the product's current categories. A slug already used by another category gets the Shopify numeric id appended | A product removed from a Shopify collection stays in the Open Mercato category. A smart collection is a static snapshot of its current members |

## Out of scope

Shopify remains enabled in the monorepo app only. The standalone template does not install `@open-mercato/sync-shopify`; template synchronization omits its registration and preserves existing scaffold defaults.

Inventory and locations, product metafields, webhooks, export back to Shopify, and installing the connector on a shop outside the Dev Dashboard organization. Those remain on #607.

## Follow-ups

This pull request stops at the import slice above. Later slices, in the order they unblock #607:

1. Inventory quantities and locations, written through the existing WMS models. That slice is [#11433](https://github.com/open-mercato/open-mercato/pull/11433).
2. Product metafields, written through catalog custom fields. Collection import does not create those definitions.
3. Incremental updates. Webhooks so a later Shopify edit is not a full walk, and an order update instead of skipping an order that already mapped. A collection run that drops a product from a category belongs with that incremental slice.
4. Export from Open Mercato back to Shopify.
5. OAuth install for a shop that is not in the same Dev Dashboard organization as the app. The client credentials grant cannot do that.

A Shopify App Store listing is not one of those slices. The grant in this package only works for a shop in the same organization, which matches a merchant who already runs Open Mercato and connects their own store. A public listing is a separate product: an authorization-code install, a protected-customer-data review because the import stores name, email, and phone, the mandatory privacy webhooks, and a Shopify review. It is worth doing only if merchants should discover and install Open Mercato from the Shopify App Store. Until that is the goal, the install path stays the Dev Dashboard app plus the credentials on this integration.

## Integration Coverage

Executable Playwright coverage lives in `packages/sync-shopify/src/modules/sync_shopify/__integration__/TC-SS-001.spec.ts` and runs against a network-free fake Admin API (`OM_SYNC_SHOPIFY_FAKE_API=1`):

| Path | Covered |
| --- | --- |
| Credentials save + health check | yes |
| `POST /api/data_sync/run` for `products`, `customers`, `orders`, `collections` | yes |
| Collection persistence, including a smart collection stored as a static category | yes |
| Collection product membership for an imported product, including a nested product page | yes |
| Repeat collection run updates the categories and does not create a second pair | yes |
| Product/variant persistence (including >100 variants via nested pagination) | yes |
| Customer persistence | yes |
| Order persistence with discounts/shipping and line counts >50 | yes |
| Tax-inclusive order nets (`taxRate` / #7395) and taxed shipping (#7396) | yes |
| PAID, PARTIALLY_PAID, PARTIALLY_REFUNDED, and REFUNDED initial imports: captured/refunded amounts and current balance (#7399) | yes |
| Discounted VAT-inclusive net/gross/tax (#7395) | yes |
| Recreate after local delete of person/order (#7397) | yes |
| Customer backfill on re-run when orders imported first (#7398) | yes |
| Repeat order run / idempotent skip | yes |
| Marketplace detail UI reachability | yes |
| Tenant/organization scoping smoke | yes |
| Legacy `accessToken` masking, save contract, and credentials permission boundary (#8892) | yes |

Unit tests cover nested pagination fixtures, order financial mapping (tax-inclusive rates, shipping tax, free-shipping discount), client-credentials exchange, preset failure reporting (`sync_shopify.preset_failed`), and adapter cancellation. Fixture data is created per run and cleaned up in `finally`.

## Final Compliance Report

- Connector lives in its own workspace package and registers a `DataSyncAdapter`.
- Provider env bootstrap stays in the package (`setup.ts` + CLI), not in core.
- Batch cancellation returns before yielding the abandoned page.
- Catalog writes go through catalog commands; customers and orders go through their command handlers.
- Nested variant, line-item, and collection-product connections are fully drained before mapping storage.
- Credential labels/help and health/connection copy resolve through provider locale resources (`i18n/en.json`, `i18n/pl.json`) via additive `labelKey` / `helpTextKey` / `placeholderKey` fields.
- Preset failures report `sync_shopify.preset_failed` without credential values.
- Integration coverage is listed above and ships in the same change.

## Changelog

- 2026-10-06 — Import slice for products, customers, and orders.
- 2026-10-06 — Credentials are a Dev Dashboard Client ID and client secret. The client exchanges them for a short-lived Admin API token.
- 2026-10-06 — Follow-ups recorded for inventory, metafields, webhooks, export, and OAuth. A Shopify App Store listing stays a later product decision, not the next slice.
- 2026-10-08 — Nested pagination, catalog command writes, order discounts/shipping/tax mapping, i18n credential keys, preset error reporting, and fake-API integration coverage.
- 2026-10-20 — Tax-inclusive `taxRate` mapping (#7395), shipping tax (#7396), recreate after local delete (#7397), customer backfill (#7398), PAID → payment record (#7399). Polish health label `Nieprawidłowy`.

- 2026-11-06 — Correct gross-to-net line discounts and combined item tax rates; import initial partial payments/refunds and current order totals; extend calculator, importer, and fake-API integration regressions; complete Spanish, German, and Korean locales.
- 2026-12-17 — Collection import. Custom and smart collections become catalog categories. Imported products are assigned without dropping categories they already have. Smart-collection rules and membership removal stay out.

## Validation — 2026-11-06

Runner: local Node 24, managed ephemeral Docker database and app. `TC-SS-001` passed (47.9 seconds) with `AUTO_SPAWN_WORKERS=false`, using the shared queue-drain helper as its only consumer. This verifies persisted discounted VAT-inclusive totals, partial payments, partial/full refunds, repeated imports, recreation after deletion, customer backfill, and the existing scoping checks. The test waits for app workers when automatic workers are enabled. A development worker using the same queue directory must be stopped during this run; otherwise it can acknowledge test jobs against its own database.

All 34 provider unit tests, provider typecheck/build, translation sync across five locales, generation, and the managed app production build passed.
