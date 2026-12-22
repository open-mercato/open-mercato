# Execution Plan — Catalog Pricing View Permission (`catalog.pricing.view`)

Source doc: `.ai/specs/2026-12-21-catalog-pricing-view-permission.md`
Refs: #13696
Issue: #11670

## Goal

Add `catalog.pricing.view` permission with backward-compatible migration and deprecated `0.12.x` `catalog.pricing.manage` bridge so roles omitting it cannot see or read catalog prices across `/backend/catalog/products`, `/backend/catalog/products/<id>`, `/backend/catalog/prices`, `GET /api/catalog/prices`, and `GET /api/catalog/products`.

## Scope

- `packages/core/src/modules/catalog/acl.ts`
- `packages/core/src/modules/catalog/setup.ts`
- `packages/core/src/modules/catalog/migrations/Migration20261221120000_catalog.ts`
- `packages/core/src/modules/auth/i18n/{en,pl,es,de,ko}.json`
- `upgrade-notes/unreleased/2026-12-21-catalog-pricing-view-permission.md`
- `upgrade-notes/compatibility-records/2026-12-21-catalog-pricing-view-permission.md`
- `apps/docs/docs/api/catalog.mdx`
- `packages/core/src/modules/catalog/api/prices/route.ts` (+ test)
- `packages/core/src/modules/catalog/api/products/route.ts` (+ test)
- `packages/core/src/modules/catalog/ai-tools/prices-offers-pack.ts` (+ test)
- `packages/core/src/modules/catalog/backend/catalog/prices/page.meta.ts`
- `packages/core/src/modules/catalog/components/products/ProductsDataTable.tsx` (+ test)
- `packages/core/src/modules/catalog/components/products/ProductVariantsDataTable.tsx` (+ test)
- `packages/core/src/modules/catalog/backend/catalog/products/[id]/page.tsx` (+ test)
- `packages/core/src/modules/catalog/__integration__/TC-CAT-11670-pricing-view-permission.spec.ts`

Non-goals: `VariantPriceInput.tsx`, `variantForm.ts`, `VariantBuilder.tsx`, `products/create/page.tsx` (owned by open PR #13694), Omnibus history endpoints (`/api/catalog/prices/history`, `/omnibus-preview`).

## Progress

PR: #13697

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: ACL, defaults, migration, i18n, and docs

- [x] 1.1 Add catalog.pricing.view ACL feature, update setup.ts defaults, add Migration20261221120000_catalog.ts, auth i18n, upgrade/compat notes, and API docs — d3cbbd9415

### Phase 2: API and AI tool enforcement

- [x] 2.1 Gate GET /api/catalog/prices, redact GET /api/catalog/products per org with fail-closed RBAC, update catalog.list_prices, and add unit tests — 6e21ac0c38

### Phase 3: UI enforcement and integration coverage

- [x] 3.1 Gate /backend/catalog/prices page.meta, ProductsDataTable, ProductVariantsDataTable, and product detail page on catalog.pricing.view with unit tests — 42df56046a, 2c704544fd
- [x] 3.2 Add self-contained Playwright integration test TC-CAT-11670-pricing-view-permission.spec.ts covering EN and PL locales with narrow tenant-scoped roles — 42df56046a
