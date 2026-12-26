# Catalog Pricing View Permission (`catalog.pricing.view`)

## 📝 TLDR

Store operators need a way to let copywriters or external content agencies view and edit catalog products without seeing prices. Today every catalog price read surface (`GET /api/catalog/prices`, `GET /api/catalog/products`, `/backend/catalog/prices`, `/backend/catalog/products`, and the product detail variants list) is gated only on `catalog.products.view`. This spec introduces `catalog.pricing.view` (plus a backward-compatible migration and `legacyRequireFeatures` bridge for existing `catalog.pricing.manage` grants) so roles that omit it cannot see or read catalog prices in the API or backoffice lists.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
| --- | --- | --- | --- | --- |
| Q1 | Feature ID and dependency graph | Add `catalog.pricing.view` with `dependsOn: ['catalog.products.view', 'currencies.view']`; change `catalog.pricing.manage` `dependsOn` to `['catalog.pricing.view']`. | Matches #11670 and the existing `<area>.view` / `<area>.manage` convention in `packages/core/src/modules/catalog/acl.ts` (`catalog.products`, `catalog.services`, `catalog.categories`). | reversible |
| Q2 | Existing roles and API keys on upgrade | Add `catalog.pricing.view` to `defaultRoleFeatures.admin` and `defaultRoleFeatures.employee` in `setup.ts`; add an idempotent data migration appending `catalog.pricing.view` to active `role_acls` and `user_acls` rows that hold `catalog.pricing.manage`; add deprecated `legacyRequireFeatures: [['catalog.pricing.manage']]` on `GET /api/catalog/prices` (`earliest-removal=0.13.0`). Do **not** backfill from `catalog.products.view`. | Keeps admins (`catalog.*`), seeded `employee`, and existing price-management roles/API keys working without interruption, while letting copywriter roles (and `catalog.products.view`-only roles) omit price visibility. Backfilling from `catalog.products.view` would defeat the feature. Operators with read-only price viewers holding only `catalog.products.view` must explicitly grant `catalog.pricing.view`. | reversible |
| Q3 | Variant edit/create form `Prices` section | Keep `/backend/catalog/products/[productId]/variants/[variantId]/page.tsx` and `/variants/create/page.tsx` out of scope for this change; rely on `catalog.variants.manage` page gating and server-side `GET /api/catalog/prices` enforcement. | Avoids overlap with open PR #13694 (`VariantPriceInput.tsx`, `variantForm.ts`, `VariantBuilder.tsx`, `products/create/page.tsx`). Neither copywriter nor product-only viewer roles hold `catalog.variants.manage`, and server-side `GET /api/catalog/prices` already returns `403` when `catalog.pricing.view` is absent. | reversible |
| Q4 | Omnibus history and preview endpoints | Leave `/api/catalog/prices/history` and `/api/catalog/prices/omnibus-preview` gated on `catalog.price_history.view`, but suppress `omnibus` blocks alongside `pricing` on `GET /api/catalog/products` when the caller lacks `catalog.pricing.view`. | Keeps Omnibus tests and roles independent while preventing reference-price leakage through the product list endpoint. | reversible |
| Q5 | `catalog.list_prices` AI tool | Update `requiredFeatures` from `['catalog.products.view']` to `['catalog.pricing.view']`. | Aligns the tool declaration with `GET /api/catalog/prices` so agents do not advertise price listing to copywriter roles. | reversible |

## 📝 Problem Statement

Issue #11670 reports that a store cannot create a copywriter role that edits product copy while hiding prices:

- `/backend/catalog/products` always renders the `Price` (`Cena`) column.
- `/backend/catalog/products/<id>` always fetches `/api/catalog/prices` and renders the `Prices` (`Ceny`) column in `ProductVariantsDataTable`.
- `/backend/catalog/prices` (`page.meta.ts`) requires only `catalog.products.view`.
- `GET /api/catalog/prices` requires only `catalog.products.view`.
- `GET /api/catalog/products` always queries `CatalogProductPrice`, runs `catalogPricingService.resolvePriceMany`, and attaches `pricing` and `omnibus` blocks to every returned item regardless of pricing read permission.

Taking away `catalog.pricing.manage` prevents editing prices, not reading them.

## 📝 Proposed Solution

Introduce a dedicated read capability `catalog.pricing.view` enforced across the catalog price API and backoffice UI:

1. **ACL & role defaults** (`acl.ts`, `setup.ts`, `auth/i18n/{en,pl,es,de,ko}.json`):
   - Declare `catalog.pricing.view` in `packages/core/src/modules/catalog/acl.ts`.
   - Point `catalog.pricing.manage.dependsOn` at `['catalog.pricing.view']`.
   - Add `'catalog.pricing.view'` to `defaultRoleFeatures.admin` (alongside `'catalog.*'` and `'catalog.pricing.manage'`) and `defaultRoleFeatures.employee`.
   - Add localized `auth.acl.features.catalog.pricing.view` entries in `packages/core/src/modules/auth/i18n/{en,pl,es,de,ko}.json`.
2. **Data migration & deprecated API bridge**:
   - Add an idempotent data migration `packages/core/src/modules/catalog/migrations/Migration20261221120000_catalog.ts` mirroring `customers/migrations/Migration20260401172819.ts`: append `'catalog.pricing.view'` to active `role_acls` and `user_acls` rows whose `features_json` array contains `'catalog.pricing.manage'` and does not already contain `'catalog.pricing.view'`.
   - On `GET /api/catalog/prices`, set `requireFeatures: ['catalog.pricing.view']` and `legacyRequireFeatures: [['catalog.pricing.manage']]` (`earliest-removal=0.13.0`).
   - On `GET /api/catalog/products`, check per-organization `catalog.pricing.view` or bridged legacy `catalog.pricing.manage` (`earliest-removal=0.13.0`) via `rbacService.loadOrganizationAcls`. The `role_acls`/`user_acls` migration ensures UI users holding `catalog.pricing.manage` also hold `catalog.pricing.view` directly, while the API bridge preserves pre-0.12.0 `catalog.pricing.manage` API keys and roles during the `0.12.x` line.
3. **API enforcement**:
   - `GET /api/catalog/prices`: gated by `requireFeatures: ['catalog.pricing.view']`, `legacyRequireFeatures: [['catalog.pricing.manage']]`. Write methods (`POST`, `PUT`, `DELETE`) remain on `catalog.pricing.manage`.
   - `GET /api/catalog/products`: `requireFeatures` stays `['catalog.products.view']` so copywriters keep listing products (and CSV/JSON exports keep working through `afterList`). Inside `decorateProductsAfterList`, resolve `orgsWithPricingView` using `rbacService.loadOrganizationAcls` (failing closed to an empty set if RBAC resolution is unavailable or throws, logging and reporting telemetry). When a product's organization is not permitted:
     - Skip querying `CatalogProductPrice` when no returned product's org is permitted.
     - Exclude disallowed products from `resolvePriceMany` and `attachProductListOmnibusBlocks`.
     - Set `item.pricing = null` and omit `item.omnibus`.
   - `POST/PUT/DELETE /api/catalog/products`: unchanged (`catalog.products.manage`).
   - `catalog.list_prices` AI tool (`ai-tools/prices-offers-pack.ts`): change `requiredFeatures` to `['catalog.pricing.view']`.
4. **UI enforcement (fail-closed while checking, org-scope reactive)**:
   - `ProductsDataTable.tsx`: check `catalog.pricing.view` via `POST /api/auth/feature-check` (re-evaluated on `scopeVersion` change). Default `canViewPrices` to `false`. Include the `pricing` column only when `canViewPrices` is `true`.
   - `ProductVariantsDataTable.tsx`: add optional `showPricesColumn?: boolean` (default `true` for backward compatibility with direct consumers). Omit the `prices` column when `false`, and pass `canViewPrices: showPricesColumn` in `injectionContext` (additive).
   - `backend/catalog/products/[id]/page.tsx`: check `['catalog.variants.manage', 'catalog.pricing.view']` in a single `POST /api/auth/feature-check` call (re-evaluated on `scopeVersion` change). Default `canViewPrices` to `false`. Only request `GET /api/catalog/prices?productId=...` when `canViewPrices` is `true` (avoiding spurious `403` console/network errors). Pass `showPricesColumn={canViewPrices}` to `<ProductVariantsDataTable>`.
   - `backend/catalog/prices/page.meta.ts`: change `requireFeatures` from `['catalog.products.view']` to `['catalog.pricing.view']` so the sidebar hides **Price rules** and direct navigation is denied when missing.
   - `backend/catalog/prices/create/page.meta.ts` and `[id]/edit/page.meta.ts`: remain on `['catalog.pricing.manage']`.
5. **Scope boundary**:
   - Do **not** edit `VariantPriceInput.tsx`, `variantForm.ts`, `VariantBuilder.tsx`, or `backend/catalog/products/create/page.tsx` (owned by open PR #13694).

### Alternatives considered

- **Column-level hook only (no ACL feature):** does not protect `GET /api/catalog/prices` or `GET /api/catalog/products`, so prices remain exposed in network responses and exports. Rejected.
- **Backfilling `catalog.pricing.view` from `catalog.products.view`:** silently grants price visibility to existing copywriter-like roles, breaking the requested isolation. Rejected.
- **Removing `legacyRequireFeatures` immediately:** breaks pre-0.12.0 API keys and custom roles holding `catalog.pricing.manage` until `sync-role-acls` or manual edits run. Deferred removal to `0.13.0` per `BACKWARD_COMPATIBILITY.md`.

## 📝 Architecture

```mermaid
flowchart LR
  RoleAcl["RoleAcl / UserAcl / ApiKey"] --> Rbac["rbacService.loadOrganizationAcls"]
  Rbac --> FeatureCheck["POST /api/auth/feature-check"]
  Rbac --> ProductsApi["GET /api/catalog/products (afterList redaction)"]
  Rbac --> PricesApi["GET /api/catalog/prices (requireFeatures + legacy bridge)"]
  FeatureCheck --> ProductsTable["ProductsDataTable (hides pricing column)"]
  FeatureCheck --> ProductDetail["products/[id]/page.tsx (skips /api/catalog/prices fetch)"]
  ProductDetail --> VariantsTable["ProductVariantsDataTable (showPricesColumn)"]
  Rbac --> PricesPage["/backend/catalog/prices (page.meta requireFeatures)"]
```

All existing components are reused (`rbacService.loadOrganizationAcls`, `authorizeFeatures`, `POST /api/auth/feature-check`, `legacyRequireFeatures`). The new public surfaces are the additive ACL feature ID `catalog.pricing.view` and the optional prop `showPricesColumn?: boolean` on `ProductVariantsDataTable`.

## 📝 Data Model

No schema changes, new tables, or snapshot updates. One idempotent data-only migration (`packages/core/src/modules/catalog/migrations/Migration20261221120000_catalog.ts`) appends `'catalog.pricing.view'` to active `role_acls` and `user_acls` rows whose `features_json` JSON array contains `'catalog.pricing.manage'` and lacks `'catalog.pricing.view'`. `down()` is a safe no-op because pre-migration rows cannot be distinguished from intentionally granted rows afterward.

## 📝 API Contracts

- `GET /api/catalog/prices`:
  - `requireFeatures`: `['catalog.pricing.view']`
  - `legacyRequireFeatures`: `[['catalog.pricing.manage']]` (deprecated bridge, `earliest-removal=0.13.0`)
  - Returns `403` when caller lacks `catalog.pricing.view` (and `catalog.pricing.manage` during the bridge window).
  - `POST`, `PUT`, `DELETE`: unchanged (`['catalog.pricing.manage']`).
- `GET /api/catalog/products`:
  - `requireFeatures`: unchanged (`['catalog.products.view']`).
  - `fields`: include `F.organization_id` (already standard on `CatalogProduct`, needed for per-organization pricing redaction in All-organizations mode).
  - Response item schema: unchanged (`pricing` is already nullable/optional; `omnibus` is already optional).
  - When caller lacks `catalog.pricing.view` (or legacy `catalog.pricing.manage` bridge) for a product's organization: `item.pricing` is `null` and `item.omnibus` is omitted. Query parameters such as `priceDate`, `customerId`, `channelId`, `quantity` produce no price output for redacted rows.
- `POST /api/auth/feature-check`: unchanged; evaluated for `catalog.pricing.view`.

### Additional catalog price-read paths

Phase 2 must apply the same organization-scoped decision to the following existing consumers before it ships:

- `GET /api/catalog/offers`: skip price queries and resolution for unauthorized products; preserve offer metadata and existing response keys, returning `prices: []` for denied rows. Cover offer-bound and fallback prices, mixed-organization lists, and exports.
- `GET /api/catalog/price-kinds`: add the pricing-view reader alongside existing settings and variant-management readers. Price-kind metadata is not a product price; preserve those metadata workflows without exposing product price amounts.
- `catalog.get_product`, `catalog.get_product_bundle`, and `catalog.list_selected_products`: preserve metadata access and response shapes, but empty or omit all raw, resolved, and nested price outputs when denied. Skip price queries and resolvers for those products, including mixed-organization selections.
- `catalog.list_offers`: inherit offer-price redaction from its API-backed implementation.
- `catalog.search_products`: reject price-based filters without pricing-view access so product inclusion cannot reveal hidden amounts. Ordinary product searches remain available and their results contain no unauthorized prices.

Reuse one module-local `lib/pricingAccess.ts` helper composing existing RBAC primitives. An explicit removal of `catalog.pricing.view` via `isAclFeatureRemoved` takes precedence over wildcard grants and the temporary legacy-manage bridge. Do not infer price access from product or variant management. This adds no cross-module service or pricing algorithm and preserves existing tool IDs and inputs.

The Q3 variant-form exclusion is a UI scope boundary, not a guarantee about custom role composition. A role with `catalog.variants.manage` but no pricing-view/manage grant must not retrieve prices from the protected paths. Existing create/edit screens may encounter a denied price request; improving that form UX is deferred without weakening server enforcement.

## 📝 UI/UX

- Default state with `catalog.pricing.view`: unchanged.
- State without `catalog.pricing.view`:
  - `/backend/catalog/products`: `Price` / `Cena` column absent from table and column list (fails closed while checking).
  - `/backend/catalog/products/<id>`: `Prices` / `Ceny` column absent from Variants table; no `/api/catalog/prices` network request fired.
  - Sidebar navigation: `Price rules` / `Reguły cenowe` hidden.
  - `/backend/catalog/prices`: access denied by page metadata guard.
- Organization switching: `ProductsDataTable` and `products/[id]/page.tsx` re-check `catalog.pricing.view` when `scopeVersion` changes so switching between an org where the user has `catalog.pricing.view` and one where they do not updates column visibility and fetching immediately.
- Note: UI mockups are omitted in this text-only spec PR because no live app environment was booted for the spec pass; real headless Playwright screenshots (EN and PL locales, narrow roles with and without `catalog.pricing.view`) will be attached to the implementation PR.

## 📝 Edge Cases & Failure Scenarios

- **Wildcard grants (`catalog.*`, `*`) and superadmin:** authorized via `authorizeFeatures` / `isSuperAdmin` as usual.
- **Explicit null override (`entry.overrides.acl.features['catalog.pricing.view'] = null`):** `rbacService.loadOrganizationAcls` / `authorizeFeatures` keeps null overrides authoritative, hiding prices even if a role holds `catalog.*`.
- **RBAC resolution throws or missing DI service in `GET /api/catalog/products`:** fail closed (`orgsWithPricingView = new Set()`), log error + `reportTelemetryError`, return products with `pricing: null` and no `omnibus`.
- **All-organizations view with mixed org grants (Org A grants `catalog.pricing.view`, Org B does not):** Org A rows include `pricing` (and `omnibus` when enabled); Org B rows have `pricing: null` and no `omnibus`. `CatalogProductPrice` is queried only for Org A's product/variant IDs.
- **CSV / JSON export on `GET /api/catalog/products`:** passes through `afterList`, so exported rows also omit `pricing` and `omnibus` when unauthorized.
- **Stale `feature-check` race on rapid org switch:** `cancelled` cleanup guards prevent stale responses from overwriting the new organization's flag.
- **Legacy `catalog.pricing.manage` role/API key during 0.12.x:** continues reading `GET /api/catalog/prices` and `GET /api/catalog/products` pricing via the deprecated bridge until `0.13.0`; `role_acls`/`user_acls` migration adds `catalog.pricing.view` explicitly for UI pages.
- **Direct navigation to `/backend/catalog/prices` without `catalog.pricing.view`:** rejected by `page.meta.ts` guard.
- **Copywriter editing product title/description:** unaffected (`catalog.products.view` + `catalog.products.manage`).

## 📝 Migration & Backward Compatibility

- **ACL Feature IDs (FROZEN):** Additive only — adds `catalog.pricing.view`. No existing feature ID is renamed or removed.
- **API Route URLs & response schemas (STABLE):** No URL or method changes. `GET /api/catalog/prices` narrows default read guard from `catalog.products.view` to `catalog.pricing.view` with a deprecated `legacyRequireFeatures: [['catalog.pricing.manage']]` bridge (`earliest-removal=0.13.0`). `GET /api/catalog/products` keeps `catalog.products.view` and keeps `pricing: null` / optional `omnibus` (no schema break).
- **Who is affected:**
  - `admin` (`catalog.*`), seeded `employee`, and active `role_acls`/`user_acls` rows holding `catalog.pricing.manage`: **no loss of access** (covered by wildcard, `setup.ts`, and `Migration20261221120000_catalog.ts`).
  - Pre-0.12.0 API keys holding `catalog.pricing.manage` without `catalog.pricing.view`: keep working via `legacyRequireFeatures` during `0.12.x`; migrate keys to include `catalog.pricing.view` before `0.13.0`.
  - Custom roles / user ACLs / API keys holding **only** `catalog.products.view` (without `catalog.pricing.view` or `catalog.pricing.manage`): intentionally lose price visibility on upgrade. Operators who want those principals to continue viewing prices must grant `catalog.pricing.view`.
- **Upgrade & compatibility records:** ship `upgrade-notes/unreleased/2026-12-21-catalog-pricing-view-permission.md` and `upgrade-notes/compatibility-records/2026-12-21-catalog-pricing-view-permission.md`.
- **Rollback:** reverting the application commits restores `catalog.products.view` gating on reads. The appended `catalog.pricing.view` entries in `role_acls`/`user_acls` are harmless when unused.

## 📝 Risks & Impact Review

- **High (ACL & API surface):** Changing price read gating affects API consumers and custom roles. Mitigated by the `catalog.pricing.manage` migration, `legacyRequireFeatures` bridge, fail-closed RBAC handling, unit tests, and Playwright integration tests with narrow tenant-scoped roles.
- **Medium (multi-org leakage):** `GET /api/catalog/products` in All-organizations mode must evaluate `catalog.pricing.view` per `item.organization_id`, not once globally. Covered by unit test with mixed-org ACL map.
- **Low (UI overlap):** Avoiding `VariantPriceInput.tsx`, `variantForm.ts`, `VariantBuilder.tsx`, and `products/create/page.tsx` keeps zero conflict with open PR #13694.

## 📋 Phasing

- **Phase 1 (shippable):** ACL feature, `setup.ts`, idempotent data migration, i18n (`auth/i18n/{en,pl,es,de,ko}.json`), docs, upgrade note, and compatibility record.
- **Phase 2 (shippable):** API enforcement (`GET /api/catalog/prices`, `GET /api/catalog/products`, `catalog.list_prices` AI tool) + unit tests.
- **Phase 3 (shippable):** Backoffice UI enforcement (`ProductsDataTable.tsx`, `ProductVariantsDataTable.tsx`, `products/[id]/page.tsx`, `prices/page.meta.ts`) + unit tests + self-contained Playwright integration test (`TC-CAT-11670-pricing-view-permission.spec.ts`) covering EN and PL locales with narrow tenant-scoped roles.

## 📋 Implementation Plan

### Phase 1: ACL, defaults, migration, i18n, and docs

1. Add `catalog.pricing.view` and update `catalog.pricing.manage.dependsOn` in `packages/core/src/modules/catalog/acl.ts`; add `'catalog.pricing.view'` to `defaultRoleFeatures.admin` and `defaultRoleFeatures.employee` in `packages/core/src/modules/catalog/setup.ts`.
2. Add idempotent data migration `packages/core/src/modules/catalog/migrations/Migration20261221120000_catalog.ts` appending `'catalog.pricing.view'` to active `role_acls`/`user_acls` rows containing `'catalog.pricing.manage'`.
3. Add `auth.acl.features.catalog.pricing.view` to `packages/core/src/modules/auth/i18n/{en,pl,es,de,ko}.json`.
4. Add `upgrade-notes/unreleased/2026-12-21-catalog-pricing-view-permission.md`, `upgrade-notes/compatibility-records/2026-12-21-catalog-pricing-view-permission.md`, and update `apps/docs/docs/api/catalog.mdx`.

### Phase 2: API and AI tool enforcement

5. Update `packages/core/src/modules/catalog/api/prices/route.ts` `metadata.GET` to `requireFeatures: ['catalog.pricing.view']` with `legacyRequireFeatures: [['catalog.pricing.manage']]`, and add unit tests in `api/__tests__/prices.route.test.ts`.
6. Update `packages/core/src/modules/catalog/api/products/route.ts` to include `F.organization_id` in list fields and gate price querying/resolution/`omnibus` decoration per organization on `catalog.pricing.view` (or legacy `catalog.pricing.manage`), failing closed on RBAC errors; update `api/__tests__/products.channels.test.ts` and add positive/negative/mixed-org/fail-closed tests.
7. Update `packages/core/src/modules/catalog/ai-tools/prices-offers-pack.ts` (`catalog.list_prices` `requiredFeatures: ['catalog.pricing.view']`) and update its unit test if asserted.

### Phase 3: UI enforcement and integration coverage

8. Update `packages/core/src/modules/catalog/backend/catalog/prices/page.meta.ts` to require `['catalog.pricing.view']`.
9. Update `packages/core/src/modules/catalog/components/products/ProductsDataTable.tsx` to check `catalog.pricing.view` via `/api/auth/feature-check` (re-checked on `scopeVersion`, fail-closed) and hide the `pricing` column when absent; update `ProductsDataTable.test.tsx`.
10. Update `packages/core/src/modules/catalog/components/products/ProductVariantsDataTable.tsx` (optional `showPricesColumn = true` prop hiding `prices` column when `false`) and `packages/core/src/modules/catalog/backend/catalog/products/[id]/page.tsx` (check `catalog.pricing.view` alongside `catalog.variants.manage`, re-checked on `scopeVersion`, skip `/api/catalog/prices` fetch when absent, pass `showPricesColumn`); add unit tests.
11. Add self-contained Playwright integration test `packages/core/src/modules/catalog/__integration__/TC-CAT-11670-pricing-view-permission.spec.ts` creating narrow tenant-scoped roles (without vs with `catalog.pricing.view`, plus legacy `catalog.pricing.manage` API check) and verifying `/backend/catalog/products`, `/backend/catalog/products/<id>`, `/backend/catalog/prices`, `GET /api/catalog/prices`, and `GET /api/catalog/products` in both EN and PL locales with cleanup.

## Integration Coverage Summary

- Unit: `acl-dependencies.test.ts`, `declared-feature-guards.test.ts`, `prices.route.test.ts`, `products.channels.test.ts`, `ProductsDataTable.test.tsx`, `ProductVariantsDataTable` render tests, `prices-offers-pack.test.ts`.
- Integration: `TC-CAT-11670-pricing-view-permission.spec.ts` (API + UI, EN + PL locales, narrow tenant-scoped roles, cleanup in `finally`).
- Extend the integration matrix above to offers (including fallback prices), price-kind metadata readers, and execution of `catalog.list_prices`, `catalog.list_offers`, `catalog.get_product`, `catalog.get_product_bundle`, `catalog.list_selected_products`, and `catalog.search_products`. Exercise product-only, pricing-view, legacy pricing-manage, and variant-management-only principals; mixed-organization selections; explicit null overrides; forbidden price-filter inference; and unchanged metadata/ordinary searches. Fixtures and cleanup must be self-contained. Unit coverage for offers, price kinds, product AI tools, merchandising tools, and their shared helper must prove denied paths do not query or resolve prices.

## Final Compliance Report

- Reuses existing scoped RBAC, CRUD, and AI contracts; no new tables, relationships, monetary fields, or price calculation algorithms.
- Documents the intentional read-permission restriction, migration, temporary legacy bridge, upgrade records, and rollback without removing routes, tool IDs, or response keys.
- Requires API, AI, export, and UI integration coverage in the implementation change. This specification-only change does not implement or claim execution of those tests.

## Changelog

- 2026-12-21: Specify catalog pricing-view access and migration. Review revision closes offer and AI read-path gaps, defines shared override precedence, and extends the integration coverage matrix.
