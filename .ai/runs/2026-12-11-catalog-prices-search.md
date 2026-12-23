# Catalog prices list search filtering

## Goal

Make `GET /api/catalog/prices?search=...` filter price rules so the existing "Search price rules" input on `/backend/catalog/prices` (`PricesDataTable`) narrows results instead of returning every row.

## Scope

- `packages/core/src/modules/catalog/api/prices/route.ts` — declare `search` on `listSchema` (and OpenAPI query schema) and apply tenant/org-scoped `$or` search filtering in `list.buildFilters` across direct columns (`kind`, `currency_code`) and related `CatalogProduct` (`title`, `sku`, `handle`), `CatalogProductVariant` (`name`, `sku`, `barcode`, and variants of matching products), and `CatalogPriceKind` (`code`, `title`). The query engine applies the related predicates before counting and paginating.
- `packages/core/src/modules/catalog/api/__tests__/prices.route.test.ts` — add unit tests covering direct column matches, related product, variant and price-kind predicates, and wildcard sanitization and escaping.
- `packages/core/src/modules/catalog/__integration__/TC-CAT-PRICES-006-search.spec.ts` — verify 501 matches across pages, explicit product filters, and organization and tenant isolation against Postgres.

### Non-goals

- Adding DataTable filter bar controls (`channelId`, `priceKindId`, `currencyCode`, `customerGroupId`) to `PricesDataTable.tsx` (tracked separately as an additive UI enhancement).
- Changing `PricesDataTable.tsx` or `packages/customer-groups` customer-group chip labels.
- Changing database schema, migrations, or pricing resolution semantics (`catalog/lib/pricing.ts`).

## Implementation Plan

### Phase 1: API search filtering and regression tests

1. **1.1** Add `search` to `listSchema` and implement tenant/org-scoped `buildPriceSearchFilter` in `packages/core/src/modules/catalog/api/prices/route.ts`, wired into `list.buildFilters`.
2. **1.2** Add regression unit tests in `packages/core/src/modules/catalog/api/__tests__/prices.route.test.ts`.

## Risks

- The query engine scopes related products and variants by tenant and organization. Price kinds use tenant scope because they are shared across organizations. Related soft-deleted rows are excluded by default.
- `QueryEngine` throws on an empty `$or` array, so search filtering must always emit non-empty `$or` disjuncts (starting with `kind` and `currency_code` `$ilike`) and preserve any existing `$or` clauses via `$and`.
- Preserving `buildPriceFilters(query)` signature unchanged keeps backward compatibility for existing callers/tests.

## Progress
PR: #12320

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: API search filtering and regression tests

- [x] 1.1 Implement search parameter and tenant/org-scoped filter in catalog prices route — f5cb0c6290
- [x] 1.2 Add unit test coverage for catalog prices search filtering — 8245af9ef3
- [x] Post-review fix: type variant search filter clauses for MikroORM inference — 5f846d6b9f
- [x] Post-review fix: cap related search lookup IDs at 500 — 9b3be62b65
- [x] Review fix: apply related predicates before pagination and add database-backed pagination and scope coverage.
