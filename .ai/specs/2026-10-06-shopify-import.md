# Shopify import

| Field | Value |
| --- | --- |
| Date | 2026-10-06 |
| Status | Partial — products, customers, orders, and inventory |
| Issue | [#607](https://github.com/open-mercato/open-mercato/issues/607) |
| Related | [ANALYSIS-005](analysis/ANALYSIS-005-2026-02-24-shopify-integration.md), [SPEC-045b](implemented/SPEC-045b-data-sync-hub.md) |

## TLDR

`@open-mercato/sync-shopify` imports products, customers, orders, and inventory from the Shopify Admin GraphQL API into catalog, CRM, sales, and WMS. Collections, metafields, webhooks, and export stay out of this slice.

## Overview

Issue #607 asks for catalog, price, inventory, customer, and order sync. The February 2026 analysis said products, customers, and orders already map onto Open Mercato, and that the missing piece was a connector package. This spec covers that connector's first import path.

## Problem Statement

Operators running a Shopify storefront have no way to pull products, customers, or orders into Open Mercato. The example module only registers a fake `sync_shopify` id so the external-id widget has something to render.

## Proposed Solution

One data-sync integration, `sync_shopify`, with a Dev Dashboard Client ID and client secret. The client exchanges those for a short-lived Admin API token and refreshes it before expiry. A run walks one entity type (`products`, `customers`, `orders`, or `inventory`) with Shopify cursor pagination. Each record is upserted by Shopify GID:

- products, variants, and prices go through `catalog.products.*`, `catalog.variants.*`, and `catalog.prices.*` (mutation guards, CRUD events, and indexing stay on the command path)
- customers go through `customers.people.create` / `customers.people.update`
- orders go through `sales.orders.create` once; a second run skips an order that already has an external-id mapping
- inventory is its own run, after products. The cursor has two phases, `loc:` then `item:`. Each Shopify location becomes one WMS warehouse plus a `STOCK` bin, through `wms.warehouses.create` and `wms.locations.create`. New warehouses and bins carry `source: sync_shopify` and the exact `shopifyLocationGid` in metadata. Missing mappings are recovered only when both ownership markers match in the same tenant and organization; unmanaged or differently owned code collisions fail without claiming the record. On-hand quantities are written with `wms.inventory.cycleCount`, so a second run with the same quantity writes no movement. The cycle-count reference id includes the sync run and the counted quantity, because WMS treats the same reference and the same adjustment delta as a replay and does not move stock. A level whose variant was never imported is skipped
- product variant connections, order line-item connections, and inventory-level connections are drained with nested cursors before the parent is imported. Inventory item queries fetch only IDs and variants; levels are fetched in separate bounded requests per item to avoid multiplicative requested GraphQL cost. A missing level connection or missing continuation cursor fails the scan.
- order lines carry discounts (`discountAmount` / `discountAmountBasis: 'line'`), shipping adjustments, and tax amounts, respecting Shopify `taxesIncluded`

The cursor is one run's page position, not a change log, so `persistsSharedCursor` is false. A finished run starts from the top next time. An interrupted run resumes from its own cursor.

## Architecture

```
packages/sync-shopify/src/modules/sync_shopify/
  integration.ts    marketplace registration
  di.ts             DataSyncAdapter + health check
  lib/client.ts     Admin GraphQL client, *.myshopify.com only
  lib/importer.ts   catalog, customer, order, and WMS inventory commands
  lib/inventory.ts  location codes, inventory cursor, cycle-count writes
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

The app version needs `read_products`, `read_customers`, `read_orders`, `read_inventory`, and `read_locations`, and the app must be installed on the shop. Inventory import also requires the `wms` module at runtime; it is an optional module dependency, so products, customers, and orders remain available without WMS. The client credentials grant only works when the app and the shop belong to the same Dev Dashboard organization. The issued token lasts 24 hours; the process cache refreshes it one minute before expiry.

## Data Models

No new tables. External ids are stored on the existing sync mapping:

| Shopify GID | Internal type |
| --- | --- |
| Product | `catalog_product` |
| ProductVariant | `catalog_product_variant` |
| Customer | `customer_person` (customer entity id) |
| Order | `sales_order` |
| Location | `wms_warehouse` and `wms_warehouse_location` |

Shopify `on_hand` is the quantity written to WMS `quantity_on_hand`. Available, committed, incoming, lots, and serials are not imported. The warehouse is not marked primary. A variant with no `catalog_product_variant` mapping is skipped (`variant_not_imported`). `performedBy` is the sync run's `triggered_by` when that value is a UUID, otherwise a fixed Shopify-sync actor id.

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
| Client secret can mint a token that reads the whole shop | High | credentials | The secret is a secret credential. Issued tokens stay in process memory. The client accepts only `*.myshopify.com` and strips the secret from token-endpoint errors | A leaked secret is a full read of products, customers, orders, and inventory until it is rotated |
| Inventory import sets on-hand to the Shopify quantity | Medium | wms | `wms.inventory.cycleCount` writes a movement only when the counted quantity differs. A level that would drop on-hand below reserved plus allocated fails that item and the run continues | A later local reservation can make the next Shopify count fail until it is released |
| A resumed inventory walk repeats earlier locations | Low | data sync | The run cursor keeps the `loc:` or `item:` phase, so a resume does not restart the finished phase | A finished run starts from the first location again |

## Out of scope

Shopify remains enabled in the monorepo app only. The standalone template does not install `@open-mercato/sync-shopify`; template synchronization omits its registration and preserves existing scaffold defaults.

Collections, metafields, webhooks, export back to Shopify, and installing the connector on a shop outside the Dev Dashboard organization. Those remain on #607.

## Follow-ups

This pull request stops at the import slice above. Later slices, in the order they unblock #607:

1. Collections and product metafields.
2. Incremental updates. Webhooks so a later Shopify edit is not a full walk, and an order update instead of skipping an order that already mapped.
3. Export from Open Mercato back to Shopify.
4. OAuth install for a shop that is not in the same Dev Dashboard organization as the app. The client credentials grant cannot do that.

A Shopify App Store listing is not one of those slices. The grant in this package only works for a shop in the same organization, which matches a merchant who already runs Open Mercato and connects their own store. A public listing is a separate product: an authorization-code install, a protected-customer-data review because the import stores name, email, and phone, the mandatory privacy webhooks, and a Shopify review. It is worth doing only if merchants should discover and install Open Mercato from the Shopify App Store. Until that is the goal, the install path stays the Dev Dashboard app plus the credentials on this integration.

## Integration Coverage

Executable Playwright coverage lives in `packages/sync-shopify/src/modules/sync_shopify/__integration__/TC-SS-001.spec.ts` and runs against a network-free fake Admin API (`OM_SYNC_SHOPIFY_FAKE_API=1`):

| Path | Covered |
| --- | --- |
| Credentials save + health check | yes |
| `POST /api/data_sync/run` for `products`, `customers`, `orders` | yes |
| Product/variant persistence (including >100 variants via nested pagination) | yes |
| Customer persistence | yes |
| Order persistence with discounts/shipping and line counts >50 | yes |
| Tax-inclusive order nets (`taxRate` / #7395) and taxed shipping (#7396) | yes |
| PAID, PARTIALLY_PAID, PARTIALLY_REFUNDED, and REFUNDED initial imports: captured/refunded amounts and current balance (#7399) | yes |
| Discounted VAT-inclusive net/gross/tax (#7395) | yes |
| Recreate after local delete of person/order (#7397) | yes |
| Customer backfill on re-run when orders imported first (#7398) | yes |
| Repeat order run / idempotent skip | yes |
| `POST /api/data_sync/run` for `inventory` | yes |
| Shopify location → WMS warehouse and `STOCK` bin | yes |
| On-hand balance for an imported variant | yes |
| Skip when the variant was not imported | yes |
| Repeat inventory run does not double on-hand | yes |
| Marketplace detail UI reachability | yes |
| Tenant/organization scoping smoke | yes |
| Legacy `accessToken` masking, save contract, and credentials permission boundary (#8892) | yes |

Unit tests cover nested pagination fixtures, order financial mapping (tax-inclusive rates, shipping tax, free-shipping discount), client-credentials exchange, preset failure reporting (`sync_shopify.preset_failed`), and adapter cancellation. Fixture data is created per run and cleaned up in `finally`.

### Missing inventory levels

After the primary item phase completes, the connector reads its prior cycle-count movements in tenant/organization scope and deduplicates them into previously managed inventory buckets. It then verifies those candidates against a second complete inventory-item/level scan starting from the beginning, including after a resumed primary scan. Every observed level protects its bucket from cleanup, even if its quantity or variant cannot currently be imported. A failed or cancelled verification scan performs no absent-level writes.

Only candidates absent from that successful verification scan may be counted to zero. The existing external-ID mappings must still identify the same warehouse and bin, and both records must retain exact Shopify location ownership metadata. Cleanup uses the same WMS cycle-count command and reserved/allocated-stock refusal as ordinary imports. Lots, serials, unrelated variants, and unowned locations are excluded. The extra verification pass trades additional bounded Shopify requests for safe deletion detection without a new table or schema migration. Shopify does not provide an atomic snapshot across pages; a concurrent source change can require the next run to converge.

### Cancellation checkpoints

`ImportBatch.writesCommitted?: boolean` is an additive opt-in for import adapters whose mutations commit before yielding. On cancellation the engine records the flagged results and safe cursor before stopping. The run service permits a fenced progress-only commit to a cancelled run, preserving its cancelled status and leaving the shared cursor unchanged. Batch-count fencing still rejects a stale delivery; failed/completed runs are not eligible. Existing adapters that omit the flag retain their current behavior.

Shopify inventory checks cancellation between location writes, inventory items, and individual levels. A partial page yields only its completed results and retains the prior source-page cursor, then returns. Resumes replay that page through idempotent commands. Reconciliation checks cancellation before each zero-count write and records any write that completed before the abort. No source cursor advances beyond an unfinished page.

## Migration & Backward Compatibility

WMS remains optional for existing product, customer, and order imports. Only inventory runs require WMS to be enabled. No schema migration or credential changes are needed. New warehouse/bin ownership metadata enables recovery after a mapping write fails. A record without matching ownership metadata is never adopted merely because its code matches; operators must resolve such collisions explicitly.

## Final Compliance Report

- Connector lives in its own workspace package and registers a `DataSyncAdapter`.
- Provider env bootstrap stays in the package (`setup.ts` + CLI), not in core.
- Inventory cancellation stops between locations, items, and levels. Committed results are yielded with `writesCommitted: true` and a cursor for the last safe page; unfinished work is replayed on resume. Other import types retain their existing cancellation behavior.
- Catalog writes go through catalog commands; customers and orders go through their command handlers. Inventory writes go through `wms.warehouses.create`, `wms.locations.create`, and `wms.inventory.cycleCount`.
- Nested variant and line-item connections are fully drained before mapping storage.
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
- 2026-12-01 — Inventory import. Shopify locations become WMS warehouses with a `STOCK` bin, and `on_hand` is reconciled through `wms.inventory.cycleCount`. The cycle-count reference id is per run and counted quantity so a later adjustment is not replayed. A mapping lookup failure fails that item and the run continues. A location whose warehouse or bin was created before its mapping was stored is reattached on the next run.

## Validation — 2026-11-06

Runner: local Node 24, managed ephemeral Docker database and app. `TC-SS-001` passed (47.9 seconds) with `AUTO_SPAWN_WORKERS=false`, using the shared queue-drain helper as its only consumer. This verifies persisted discounted VAT-inclusive totals, partial payments, partial/full refunds, repeated imports, recreation after deletion, customer backfill, and the existing scoping checks. The test waits for app workers when automatic workers are enabled. A development worker using the same queue directory must be stopped during this run; otherwise it can acknowledge test jobs against its own database.

All 34 provider unit tests, provider typecheck/build, translation sync across five locales, generation, and the managed app production build passed.

- 2026-12-01 — Review blockers: verify exact Shopify location ownership before recovering warehouse/bin mappings; keep WMS optional and guard only inventory runs. Unmarked code collisions require operator resolution rather than automatic adoption.

- 2026-12-01 — Review follow-up: separate inventory-item and level queries; reconcile deactivated levels only after a complete verification scan against previously owned WMS buckets.

- 2026-12-01 — Added opt-in committed-batch accounting for cancellation, with fenced progress updates on cancelled runs and safe page replay for interrupted Shopify inventory writes.
