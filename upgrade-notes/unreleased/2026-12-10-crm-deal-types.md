---
pr: 11906
spec: .ai/specs/2026-10-22-crm-deal-types.md
---

## CRM deal types (#7700)

**Additive (`customers`).** Deals gain an optional classification, `dealType`, picked from a new built-in dictionary (Settings → Deal types). Spec: `.ai/specs/2026-10-22-crm-deal-types.md`.

**Action:** run `yarn db:migrate`, then run the upgrade action `customers.seed-deal-types` once from each **root** organization.

- **Migration.** `Migration20261207120000_customers` adds the nullable column `customer_deals.deal_type` (`text`) and builds the partial index `customer_deals_type_idx` concurrently, outside a transaction. Existing deals stay `NULL` ("Unspecified"). No query-index rebuild is needed: `deal_type` is a base-table column, so filters read it from `customer_deals` directly.
- **Default vocabulary.** New tenants get the four defaults (`new_business`, `upsell`, `cross_sell`, `renewal`) at their initial organization during setup. For existing tenants, run `customers.seed-deal-types` from each root organization. Upgrade actions need the optional `upgrade_actions` module (`@open-mercato/upgrade-actions`) enabled in the app and `UPGRADE_ACTIONS_ENABLED`; without them, add the entries in Settings → Deal types at each root organization. `yarn mercato seed:defaults --module customers` also seeds them, but it runs every customers default seeder for every organization of every tenant, and those seeders reset the colors and icons of built-in dictionary entries (customer statuses, lifecycle stages, sources and address types) to their defaults. Use it only when that is acceptable for every tenant. Child organizations inherit their root's entries and can add their own; a run from a child records a completion and writes nothing. A root that already has `deal_type` entries keeps them unchanged and gets no defaults; a root that already has a `deal_type` kind setting is left untouched.
- **Organization promoted to root.** The runner records one completion per organization, so a child that ran the action and later became a root will not run it again. Add the entries in Settings → Deal types at that organization. Do not reach for `seed:defaults` to repair a single root: it reaches every tenant (see above).
- **New optional fields and parameters.**
  - `POST` / `PUT /api/customers/deals` accept `dealType` (or `deal_type`): absent keeps the value, `null` or blank clears it, over 150 characters or containing NUL answers `400`.
  - `GET /api/customers/deals` items add `deal_type`; `GET /api/customers/deals/{id}` adds `deal.dealType`.
  - The deals list and `GET /api/customers/deals/aggregate` accept repeated `dealType` (exact, case-sensitive tokens; commas are literal; at most 32 values) and `dealTypeEmpty` (`true` = untyped, `false` = typed). The list also accepts advanced-filter rules on `deal_type`; negations include untyped deals.
  - `dealTypeEmpty=true` together with `dealType` answers `400`. On the list the envelope carries the new contradiction code `deal_type_empty_with_tokens`; clients that switch over `code` should handle it. The aggregate keeps its `{ error }` envelope.
  - The AI tool `customers.list_deals` accepts an optional `dealType`; `customers.list_deals` and `customers.get_deal` return `dealType`.
- **Behaviour change: undoing a deal creation.** Undo of `customers.deals.create` now emits the same deletion side effects as deleting the deal, so cached deal lists, aggregates and the search index drop the undone deal. This applies to every deal, typed or not.
- **Reserved dictionary kinds.** The stored kind `deal_type` and the route kind `deal_types` now belong to the platform, as `activity_type` and `deal_loss_reason` do. Before this release neither could be read or written over HTTP; entries could only exist if an extension called the `customers.dictionaryEntries.create` command directly. Existing rows are never modified: `deal_type` entries at a root become its deal-type vocabulary, a `deal_type` kind setting counts as already initialized, and `deal_types` rows stay unreachable as before. Both spellings are hidden from tag-category dialogs. **An extension that stored its own data under `deal_type` or `deal_types` must move it to its own kind before upgrading.**
- **Custom `deal-types` dictionaries.** The hyphenated custom kind `deal-types` is not reserved. Existing `deal-types` dictionaries and their tag assignments keep working unchanged, next to the built-in deal types.
- **Rollback.** Keep the column: `down()` drops only the index, and older versions ignore `deal_type`. Seeded dictionary entries and the `deal_type` kind setting can stay as well.
