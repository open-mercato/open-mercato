---
pr: 11938
spec: .ai/specs/2026-11-15-modularize-core-business-modules.md
---

## eCommerce modules move to their own packages (#11938)

**No database migration.** `cart`, `promotions`, `ecommerce`, `customer_groups`, `availability` and `assisted_selling` moved out of `@open-mercato/core` into `@open-mercato/cart`, `@open-mercato/promotions`, `@open-mercato/ecommerce`, `@open-mercato/customer-groups`, `@open-mercato/availability` and `@open-mercato/assisted-selling`. Module ids, tables, migration history (`mikro_orm_migrations_<id>`), API routes, events, ACL features, DI tokens, widget spots and notification ids are unchanged. Spec: `.ai/specs/2026-11-15-modularize-core-business-modules.md`.

**Action, for apps that enable any of these modules:**

1. Add each package you use to the app's `package.json` (`@open-mercato/<package>` at the same version as `@open-mercato/core`). `@open-mercato/core` no longer ships the code, so this step is required.
2. In `src/modules.ts`, change `from` to the new package, for example `{ id: 'cart', from: '@open-mercato/cart' }`. Entries that still say `from: '@open-mercato/core'` (or have no `from`) keep working while the package is installed: the CLI redirects them and prints a deprecation warning. If the package is missing, `yarn generate` stops with an error that names it, and `mercato module doctor` reports it.
3. Run `yarn generate`. `yarn db:migrate` finds no new migration.

**Imports.** `@open-mercato/core/modules/<id>/...` imports keep resolving through deprecated re-exports (`earliest-removal=0.13.0`), provided the new package is installed. Switch to `@open-mercato/<package>/modules/<id>/...`. The bridges cover every path the old core exports reached except tests: every `.ts`/`.tsx` file including migration classes (re-exports, so `@open-mercato/core/modules/<id>/migrations/<Migration>` is the same class as the new path), plus byte-identical copies of the locale files (`modules/<id>/i18n/<locale>.json`) and the migration snapshot (`modules/<id>/migrations/.snapshot-open-mercato.json`). The JSON copies are deprecated on the same terms (`earliest-removal=0.13.0`) and are never loaded as core translations or migrations. The list is `packages/core/src/compat/moved-modules.manifest.json`.
