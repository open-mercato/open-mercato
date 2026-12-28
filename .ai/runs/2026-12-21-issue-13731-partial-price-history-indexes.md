# Partial Offer and Channel Indexes on `catalog_price_history_entries`

- **Issue:** #13731
- **Branch:** `fix/issue-13731-partial-price-history-indexes`
- **Engine:** `om-auto-create-pr (steps: 4, --loop: no)`

## Goal

Convert three nullable composite indexes on `catalog_price_history_entries` (`catalog_price_history_product_channel_idx`, `catalog_price_history_variant_channel_idx`, `catalog_price_history_offer_idx`) to partial indexes (`WHERE channel_id IS NOT NULL` / `WHERE offer_id IS NOT NULL`) to eliminate ~42% index bloat without regressing query plans.

## Scope

- **In scope:**
  - `packages/core/src/modules/catalog/data/entities.ts`: update the three `@Index` decorators on `CatalogPriceHistoryEntry` to explicit partial index `expression` strings preserving `"recorded_at" desc` (matching `catalog_price_history_idempotency_uq`).
  - `packages/core/src/modules/catalog/migrations/Migration20261221205006_catalog.ts`: add a forward migration whose `up()` drops and recreates the three indexes with partial predicates and whose `down()` restores the non-partial composite indexes.
  - `packages/core/src/modules/catalog/migrations/.snapshot-open-mercato.json`: update the three index entries on `catalog_price_history_entries` to match the entity `expression` definitions.
  - `packages/core/src/modules/catalog/__tests__/price-history-schema.test.ts`: assert partial index expressions on the entity and snapshot and verify `up()`/`down()` SQL for the new migration while keeping historical `Migration20261005150824_catalog.ts` assertions intact.
  - PostgreSQL verification of migration `up`/`down`/`up`, `pg_indexes`, `EXPLAIN` plans for channel-scoped history and `fetchOmnibusFirstOfferIds`, and `omnibusHistoryQueries.integration.test.ts`.
- **Non-goals:**
  - Do not modify historical `Migration20261005150824_catalog.ts`.
  - Do not alter non-nullable or already-partial indexes (`catalog_price_history_product_idx`, `catalog_price_history_variant_idx`, `catalog_price_history_price_idx`, `catalog_price_history_idempotency_uq`).
  - Do not change query semantics in `omnibusHistoryQueries.ts` or `priceHistoryQuery.ts`.

## Implementation Plan

### Phase 1: Schema, migration, and snapshot

- **1.1** Update `CatalogPriceHistoryEntry` `@Index` decorators in `packages/core/src/modules/catalog/data/entities.ts` to explicit partial index expressions with `"recorded_at" desc` and `where "channel_id" is not null` / `where "offer_id" is not null`.
- **1.2** Add `packages/core/src/modules/catalog/migrations/Migration20261221205006_catalog.ts` (`up`/`down`) and update `packages/core/src/modules/catalog/migrations/.snapshot-open-mercato.json`.

### Phase 2: Tests and verification

- **2.1** Update `packages/core/src/modules/catalog/__tests__/price-history-schema.test.ts` and add a PostgreSQL migration/EXPLAIN test covering the new partial indexes.
- **2.2** Verify migration up/down, `EXPLAIN` plans, `omnibusHistoryQueries.integration.test.ts`, and targeted validation checks.

## Risks

- Snapshot drift if `.snapshot-open-mercato.json` index shape diverges from MikroORM's `@Index({ name, expression })` representation (mitigated by matching `catalog_price_history_idempotency_uq` and verifying schema tests).
- Dropping and recreating indexes acquires table locks on existing production tables during migration (standard for MikroORM transactional migrations; indexes are already present and being narrowed).

## Progress
PR: #13734

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Schema, migration, and snapshot

- [x] 1.1 Update CatalogPriceHistoryEntry partial index decorators — 964bafe2ecc
- [x] 1.2 Add forward migration and update catalog snapshot — f9210094686

### Phase 2: Tests and verification

- [x] 2.1 Update schema tests and add migration verification tests — 4b208411883
- [x] 2.2 Run PostgreSQL verification and validation gate — 4b208411883
- [x] Post-review fix: harden PG test teardown and cover populated rows in migration round-trip — f181f1c3d3a
