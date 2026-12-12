# CRM company relationship types

**Date:** 2026-10-22 · **Revised:** 2026-12-05 · **Status:** Approved for implementation · **Issue:** [#7700](https://github.com/open-mercato/open-mercato/issues/7700)

## 📝 TLDR

Let one company be a customer account, partner, supplier or another tenant-defined business relationship at the same time. Add a company-only multi-select `relationshipType`, shown in the UI as **"Company types"**. It is backed by a new built-in customers dictionary kind (route kind `company_relationship_types`, stored kind `company_relationship_type`) and stored as per-company assignment rows. It ships with a full multi-value list filter, export, optimistic locking and undo through the existing company commands. Lifecycle, person buying roles, company hierarchy, company-to-company links, access control and legal identity remain separate concepts.

## Resolved assumptions

| ID | Question | Decision and rationale |
|---|---|---|
| T1 | Bundle with lifecycle consolidation? | No. This feature needs no lifecycle, health or renewal migration. |
| T2 | Does a type imply permissions, ownership or inheritance? | No. It is descriptive classification only. It has no effect on lifecycle, people, child companies, sales authorization or visibility. |
| T3 | Can old integrations omit the field? | Yes. Omitted means unchanged; `[]` explicitly clears; no existing record is auto-classified. |
| T4 | User-facing name? | "Company types". The company-to-company links feature (`2026-10-26-crm-company-relationships.md`, open PR #11568) uses "Relationship types" in the same settings page for link types. API and storage identifiers keep the issue's `relationship_type` name. |
| T5 | Which dictionary identity? | A new **built-in** kind: route kind `company_relationship_types` → stored kind `company_relationship_type`. Custom dictionary kinds only accept kebab-case slugs (`api/dictionaries/context.ts`), and the tag dialogs create categories by kebab-case slugification, so no custom dictionary can exist at the underscore route kind. Every existing custom kind, including `relationship-types` and the exact `company-relationship-types`, keeps its URL, entries, kind settings, tag category and assignments. |
| T6 | New options endpoint for company-only readers? | No. The generic `GET /api/customers/dictionaries/{kind}` accepts `customers.companies.view` (`api/dictionaries/context.ts` `CUSTOMER_DICTIONARY_READ_FEATURES`, since #10254, TC-CRM-9450). |
| T7 | Reject `relationshipType` on people/deal writes? | No. Their zod schemas strip unknown keys today; a 400 would narrow a STABLE input contract. |
| T8 | Which list filter operators? | The full multi-value set (product decision 2026-12-05): has any of, has all of, has none of, is empty. The companies route rewrites each rule into a scoped company-ID condition, so every operator and every AND/OR tree shape is correct. |
| T9 | Can a type's token change? | No (product decision 2026-12-05). An entry's `value` is immutable for this kind; label, color and icon stay editable. No assignment can be orphaned by a rename, in any organization. |
| T10 | Rollback below this release? | Documented limitation in `UPGRADE_NOTES.md` (product decision 2026-12-05); no rollout gate. |

## 📝 Overview and Problem Statement

Baseline: `main` @ `770cc80f80ffbafe360c3d1f2398a96837d4667c`, after company hierarchy (#11578) and creator provenance (#10998) landed. Customer companies carry single-value `status`, `lifecycle_stage`, `source` and `industry` classifications but no multi-valued relationship classification. A supplier can also be a customer; forcing one single-value field to encode both makes filters ambiguous. The requirement comes from #7700. [HubSpot's property documentation](https://knowledge.hubspot.com/properties/hubspots-default-contact-properties) shows why lifecycle and other classifications need separate purposes. This spec does not claim market evidence for its seeded value names.

As an account manager, I can mark a company both customer and reseller without changing its lifecycle. As an operator, I can filter all companies that are suppliers or partners, or that are not competitors, and export the same set.

## 📝 Proposed Solution and Architecture

Everything stays inside the `customers` module:

- A new assignment entity holds the company's selected tokens.
- The values come from the existing customers dictionary storage under the new built-in kind (T5).
- The existing `customers.companies.create`, `customers.companies.update` and `customers.companies.delete` commands own the assignment lifecycle.

No new route, command, event, DI service, ACL feature or cross-module relation is added.

### Coexistence with company-to-company links

The links feature uses `CustomerCompanyLinkType` / `customer_company_link_types`, `CustomerCompanyLink` / `customer_company_links`, `/api/customers/company-link-types`, `/api/customers/company-links` and the `customers.company_link_type(s).*` identities. It reserves `CustomerCompanyRelationshipType` / `customer_company_relationship_types` for this spec. Neither feature reads or writes the other's data. This feature's i18n keys live under:

- `customers.companies.relationshipTypes.*` (form, list, filter, errors);
- `customers.config.dictionaries.sections.relationshipTypes.*` (settings section);
- `customers.dictionaries.defaults.company_relationship_type.*` (seeded labels, via `customerDictionaryLabelKey`);
- `customers.config.upgradeActions.companyRelationshipTypes.*` (upgrade action).

Both features can ship in either order. Shared files may need ordinary merge-conflict resolution.

### Modules

- **`lib/companyRelationshipTypeConstants.ts`** is client-safe and has no imports beyond zod. It holds:
  - `COMPANY_RELATIONSHIP_TYPE_ROUTE_KIND = 'company_relationship_types'` and `COMPANY_RELATIONSHIP_TYPE_KIND = 'company_relationship_type'`;
  - `RESERVED_TAG_CATEGORY_KINDS`, containing both;
  - `COMPANY_RELATIONSHIP_TYPE_DEFAULTS`;
  - the limits (`MAX_RAW = 64`, `MAX_DISTINCT = 32`, `MAX_LENGTH = 150`);
  - `normalizeCompanyRelationshipToken(value)` (trim plus lowercase).

  The tag dialogs, field leaf, list page, validators and dictionary defaults import from here.
- **`lib/companyRelationshipTypes.ts`** is server-only and imports the constants. It holds:
  - the assignable-set resolver;
  - `seedCompanyRelationshipTypes`;
  - `rewriteCompanyRelationshipTypeFilterRules`;
  - assignment load, replace and restore helpers.

  No client component imports it. `yarn check:client-boundaries` covers both.

### Tokens

- **Normalization.** A token is the dictionary entry's normalized value: trimmed and lowercased, the same rule as `customer_dictionary_entries.normalized_value`. Assignment identity, uniqueness, filtering and output all use it. Display labels come from the entry whose `value.trim().toLowerCase()` equals the token. The dictionary GET does not return `normalizedValue`, so every client consumer (field leaf, list column, filter options) keys options and label maps by `value.trim().toLowerCase()`. A token without a matching entry is shown raw.
- **Shape validation** (zod in `data/validators.ts`). The input is a string array; each string is trimmed and lowercased; an empty string or one over 150 characters is rejected. The raw array is limited to 64 entries before deduplication and 32 distinct tokens after it; `null` is rejected. These rules use `superRefine` issues carrying `params.i18nKey` (`customers.companies.relationshipTypes.errors.{invalid,tooMany,tooLong}`), so the CRUD factory translates them.
- **Membership validation** (command, needs the database). A token must be assignable (next section) or already assigned to the company. Otherwise the command raises a 400 field error `relationshipType` with the translated message `customers.companies.relationshipTypes.errors.unknown`.
- **Immutable values (T9).** `customers.dictionaryEntries.update` rejects any `value` change that alters the entry's normalized value (the token) for kind `company_relationship_type`, with a translated 400 field error on `value` (`customers.companies.relationshipTypes.errors.valueImmutable`). The guard sits in the existing `value.normalized !== entry.normalizedValue` branch next to the `person_company_role` rule. A case-only spelling change keeps the token, so it is allowed, as are label, color and icon edits. Dictionary update undo never changes the token for this kind, because it never changed.
- **Deleting entries.** Deleting an entry is allowed and never deletes assignments, unlike the in-use delete block for `person_company_role`. Retained tokens stay visible as raw chips, can be explicitly removed, and stay filterable through the API. The UI filter only offers current dictionary options.
- **Ordering.** Output arrays are sorted by code point.

### Assignable values and organization scope

- **Assignable set.** A token is assignable to a company when it matches an entry of kind `company_relationship_type` in the company's organization or one of its ancestors. Ancestors come from `organizationHierarchyService.resolveAncestorIds`, which returns them root-first; reverse that for nearest-first. The nearest organization wins on an equal normalized value; an organization that cannot be resolved fails closed with 403.
- **Dictionary GET narrowing.** The dictionary GET gains a branch for this kind identical to the `activity_type` branch (`api/dictionaries/[kind]/route.ts`): selected organization plus reversed ancestors. Options for a company's organization therefore equal the command's assignable set. This is additive because the kind is new.
- **Row scope.** Assignment rows always carry the company's own `tenant_id` and `organization_id`.

### Concurrency and optimistic locking

The company's `customer_entities.updated_at` (resource kind `customers.company`, `RESOURCE_KIND_COMPANY` in `customers/di.ts`) is the single version token. Assignment rows are aggregate children.

Update execute runs inside the existing `withAtomicFlush(em, phases, { transaction: true })`. It flushes after each phase, all in one transaction.

1. **New first phase, only when `relationshipType` is present.** Nothing has been mutated yet in this transaction.
   1. If the request changes the parent to a non-null company, call `lockCompanyHierarchy`. This is the lock `applyCompanyParent` takes; advisory transaction locks are re-entrant. This keeps the order "hierarchy lock → company row lock", the same order delete and create-undo use.
   2. Lock the company with `SELECT updated_at FROM customer_entities WHERE id = ? AND tenant_id = ? AND organization_id = ? AND kind = 'company' AND deleted_at IS NULL FOR UPDATE`, run as a raw `em.execute`. No row returns the existing indistinguishable 404.
   3. Call `await enforceCommandOptimisticLockWithGuards(ctx.container, { resourceKind: 'customers.company', resourceId, current: <locked updated_at>, request: ctx.request ?? null })`. This is the guard-aware helper every customers command uses: it runs the OSS check plus any configured guard and honors their overrides. It compares against the pre-request version. When the versions match, the entity and profile the command loaded before the transaction are still current.
   4. Load the current assignment rows and compute the requested set, the diff and `relationshipTypesChanged`.
2. **Existing scalar phase.** `applyCompanyParent`, scalar and profile changes, then the version bump `shouldBumpOptimisticLockVersion(profileFieldsUpdated || parentChanged || relationshipTypesChanged, custom, tags)` (signature unchanged).
3. **Existing tag sync phase.**
4. **New assignment phase.** Delete rows whose token left the set, then insert new tokens; unchanged rows keep their IDs.
5. **Existing custom-field phase.**

Two writes that both change types and carry one expected version give one success and one 409. Writes without the header keep today's last-writer-wins behaviour, serialized by the row lock. A combined profile, hierarchy and type edit never conflicts with its own bump.

An ordinary update without `relationshipType` takes no new lock. It never touches assignments, so it cannot lose a concurrent type edit; it simply bumps the version afterwards. Delete already takes `PESSIMISTIC_WRITE` on the company and captures assignments under that lock. Create needs no lock. Unique-index violations rely on the existing CRUD unique-constraint → 409 mapping.

### Commands, snapshots and undo

Assignment rows for the log are never taken from `prepare`/`captureAfter` reads, because those run outside the writer's lock. Each execute returns the rows it read and wrote under its own transaction (`relationshipTypes: { before, after, changed }`, each row `{ id, value, createdAt }`). `buildLog` stores them under a dedicated `payload.undo.relationshipTypes` key (like the existing `labelAssignments` and `dependencies` keys). It also copies `after` into the `after` snapshot's optional `CompanySnapshot.relationshipTypes` member, which create redo replays. The `skipLog` equality check compares these rows. An update that does not send `relationshipType` captures no rows, so its snapshots and undo payload carry no `relationshipTypes` member at all (absent means "not touched", never "empty"). `createdAt` is revived through `CUSTOMER_ENTITY_UNDO_DATE_OPTIONS`, extended with the new paths, for undo, and explicitly in the create-redo path, which does not use those options. Legacy logs without the key are valid.

| Path | Behaviour |
|---|---|
| create execute | Validates and inserts rows in the same atomic flush as the entity and profile; returns the inserted rows (`changed` = rows exist). |
| create undo | Deletes the company's assignment rows inside the existing removal transaction, before the entity row. |
| create redo | Inside the existing `resolveRedoSnapshot` restore `withAtomicFlush`, re-inserts `after.relationshipTypes` with original IDs, values and revived `createdAt`. These are trusted history, so no dictionary validation runs. Legacy snapshots restore none. |
| update execute | As in Concurrency; returns the lock-captured `before` and `after` and `changed`. |
| update undo | Only when the log's `relationshipTypes.changed` is true, so a name-only edit's undo never touches a later classification. Inside the existing `baseEm.transactional` callback, after the tag sync, it deletes rows not in `before` first, then re-inserts missing `before` rows with original IDs, values and `createdAt`. It commits or rolls back with the entity version bump. Everything else the existing update undo restores (scalars, profile, parent, tags) is unchanged existing behaviour. |
| update redo | Re-executes the logged input (existing explicit redo). A token retired since the original save is accepted only if it is still assigned; otherwise redo fails with the 400 and changes nothing. |
| delete execute | Inside the existing delete transaction and its `PESSIMISTIC_WRITE` target lock, reads and deletes the assignment rows and returns them. The FK cascade only covers older writers. |
| delete undo | Re-creates the company (existing logic), then re-inserts the recorded rows with original IDs inside the same restore transaction. |
| delete redo | Re-executes the delete input (bus default), which removes and records the rows again. |

**Existing behaviour, unchanged.**

- Custom-field restores in update undo, create redo and delete undo run after their transactions. A custom-field restore failure there can leave already-restored types, just as it leaves restored tags today.
- Update undo restores the whole `before` snapshot of scalars, profile, parent and tags for every update.

**Side effects.** These are the existing effects per lifecycle operation, unchanged:

- create execute, update execute and update undo: `emitCrudSideEffects` / `emitCrudUndoSideEffects` with `companyCrudEvents` / `companyCrudIndexer`, plus the `customer_entity` query-index upsert;
- delete execute and create undo: `emitQueryIndexDeleteEvents` for the company entity, with their existing CRUD events;
- create redo and delete undo: the existing restore effects.

No new event ID is introduced. Relationship changes reuse `customers.company.created`, `customers.company.updated` and `customers.company.deleted` with unchanged payloads. Effects run after commit, and they invalidate CRUD list caches.

**Logging.** Audit snapshots persist tokens next to existing company fields by design, behind audit-log permissions. Diagnostic logs and telemetry never include tokens or company details.

## 📝 Data Models

`CustomerCompanyRelationshipType`, table `customer_company_relationship_types`. Each row is one assignment of one token to one company. The name is reserved by the umbrella and links specs.

| Field | Type / invariant |
|---|---|
| `id` | UUID primary key, `gen_random_uuid()`. |
| `tenant_id`, `organization_id` | Required UUIDs copied from the company. |
| `company_entity_id` | Required UUID, `ManyToOne` to `CustomerEntity` (same module), FK `ON DELETE CASCADE`. The command verifies a live `kind = 'company'` row in the caller's scope. |
| `relationship_type` | Required text, normalized token, max 150 characters. |
| `created_at` | `timestamptz`, default `now()`. |

There is no `updated_at` and no `deleted_at`. Rows are never edited: they are inserted or hard-deleted, like `customer_tag_assignments`, and the parent company's `updated_at` is the version token.

Two indexes:

- unique `customer_company_relationship_types_company_value_uq` on `(company_entity_id, relationship_type)` serves the FK cascade, the delete and per-company hydration;
- `customer_company_relationship_types_scope_value_idx` on `(tenant_id, organization_id, relationship_type)` serves the filter rewrite, which selects by scope and token before grouping by company.

Tokens are plaintext dictionary values, like company `lifecycle_stage`. They are not added to `encryption.ts`.

### Dictionary registration, defaults and seeding

- **Registration.** The stored kind `company_relationship_type` is added to `KNOWN_DICTIONARY_KINDS` (`data/validators.ts`). The route kind `company_relationship_types` is added to `BUILTIN_DICTIONARY_ROUTE_KINDS` and `KIND_MAP` (`api/dictionaries/context.ts`), and to the `CustomerDictionaryKind` client union. All are additive.
- **Defaults.** `COMPANY_RELATIONSHIP_TYPE_DEFAULTS`: `customer_account`, `partner`, `reseller`, `supplier`, `competitor`, `investor`, with English labels, distinct hex colors (editable dictionary data, like the other customers dictionary defaults) and lucide icons. They are registered in `CUSTOMER_DICTIONARY_DEFAULTS[COMPANY_RELATIONSHIP_TYPE_KIND]`, so `localizeCustomerDictionaryEntries` translates the seeded labels. Keys are added to every shipped customers locale file (`packages/core/src/modules/customers/i18n/{de,en,es,ko,pl}.json`).

`seedCompanyRelationshipTypes(em, container, { tenantId, organizationId })` uses the caller's entity manager and transaction. It first takes a transaction-scoped advisory lock per tenant (`customers:company-relationship-type-seed:<tenantId>`), so runs for sibling organizations that resolve the same top-most owner are serialized and the second one finds the first one's marker:

1. **Marker in the organization or an ancestor.** If the organization or any ancestor (same resolver) has a `customer_dictionary_kind_settings` row (`CustomerDictionaryKindSetting`) for this kind, the dictionary is initialized: do nothing. This covers child organizations that inherit.
2. **Adopt existing entries.** If the organization or an ancestor already has entries of this kind but no marker, insert the marker at the organization that owns the nearest entries (`selection_mode = 'multi'`, `visible_in_tags = false`) and seed nothing. This adopts a curated dictionary without overriding it.
3. **Seed.** Otherwise, insert the six defaults through `ensureDictionaryEntry` at the top-most organization of the chain, plus the marker row there, in the same transaction. Every organization below it inherits the defaults. If the action runs for a child organization first, a later run for its parent finds the marker and does nothing, and the parent's label edits are not shadowed by child copies.

After a seed, the cache is invalidated for the seeding organization and its ancestors. A sibling organization that cached an empty list before the seed can keep showing it until the dictionary cache TTL (5 minutes) expires; data is unaffected.

Once a marker exists, deleting every entry never makes the kind absent again, so no caller refills it. As with every inherited customers dictionary, a child organization that keeps its own list also sees an ancestor's entries once that ancestor is seeded later.

Callers:

- **`setup.ts` `seedDefaults`.** Runs at tenant provisioning, for the initial organization. When it seeds or adopts, it invalidates the kind's dictionary cache for the organization and its ancestors after its transaction commits (`prepareCompanyRelationshipTypeCacheInvalidation`).
- **Upgrade action `customers.seed-company-relationship-types`.** File `upgrades/<version>-seed-company-relationship-types.ts`, registered in `upgrades.ts`.
  - **Version.** Upgrade actions are gated by the platform release version; use the release this ships in (`0.11.0` at baseline, per `packages/core/package.json`).
  - **Runner.** The runner (`upgradeActionsService.executeUpgradeAction`) executes `run` inside its own advisory lock and transaction and records the run in `upgrade_action_runs` per organization, in that transaction. The action passes the runner's `em`.
  - **Cache.** It registers the same invalidation (organization plus ancestors, built by `prepareCompanyRelationshipTypeCacheInvalidation`) through `ctx.deferAfterCommit`.
  - **Pending scope.** The action is pending for every organization, including organizations created later in an existing tenant. An organization under a seeded ancestor finds the marker and does nothing.

If an admin creates the same token at the instant a seed inserts it, the loser gets the existing unique-constraint 409 and can retry; there are no duplicates. The umbrella's cross-command `customers_dictionary_kind` advisory lock is deliberately not adopted (see Deliberate decisions).

## 📝 API Contracts

| Path | Contract |
|---|---|
| `POST /api/customers/companies` | Optional `relationshipType: string[]`; absent or `[]` → no assignments; `null` → 400. |
| `PUT /api/customers/companies` | Optional `relationshipType: string[]`; absent → unchanged; `[]` → clear; `null` → 400. Atomic with other company changes and protected by the company optimistic lock as above. Response unchanged (`{ ok, updatedAt }`). |
| `GET /api/customers/companies` | Each item gains `relationship_type: string[]` (normalized tokens, code-point order; `[]` when none). Filter: advanced-filter rules on the virtual field `relationship_type`, operators `has_any_of`, `has_all_of`, `has_none_of` (values are normalized tokens, 1–32 per rule) and `is_empty`. |
| `GET /api/customers/companies/{id}` | `company.relationshipType: string[]` (camelCase like every other `company.*` detail field). All existing fields are retained. |
| `GET/POST/PATCH/DELETE /api/customers/dictionaries/company_relationship_types[/{id}]` | Existing routes and guards. GET accepts any of `customers.people.view`, `customers.companies.view`, `customers.deals.view`, `customers.settings.manage`, and returns the selected organization plus ancestors. Writes need `customers.settings.manage`. A `value` change that alters the normalized token returns 400 with `fieldErrors.value` (T9); letter-case-only edits are allowed. |

### Filter mechanics

Before the advanced-filter tree is compiled, the companies route calls `rewriteCompanyRelationshipTypeFilterRules(tree, { em, tenantId, organizationIds })` on both the list and export paths, in the same place `consumeAdvancedFilterState` / `expandCreatedAtDayRules` produce the tree. `organizationIds` is the list's effective organization scope (`ctx.organizationIds`); when it is `null` (unrestricted), only the tenant scopes the query.

The function replaces every condition whose `field` is `relationship_type` with an `id` condition, in place, keeping its position, group and combinator. Each replacement comes from one scoped query on `customer_company_relationship_types`:

| Rule | Replacement |
|---|---|
| `has_any_of [v…]` | `id is_any_of` (companies with any token in `v`) |
| `has_all_of [v…]` | `id is_any_of` (companies with every token in `v`: `GROUP BY company_entity_id HAVING count(DISTINCT relationship_type) = n`) |
| `has_none_of [v…]` | `id is_none_of` (companies with any token in `v`) |
| `is_empty` | `id is_none_of` (companies with any assignment) |

- **Other operators** on the field return a translated 400 (`customers.companies.relationshipTypes.errors.unsupportedOperator`).
- **Value normalization.** Values are normalized with `normalizeCompanyRelationshipToken` before the query.
- **Empty results.** An empty `is_any_of` matches nothing; an empty `is_none_of` matches everything.
- **Size cap.** The rules of one filter together may materialize at most 20,000 IDs (for `has_none_of` and `is_empty`, the excluded companies count); beyond that the request returns a translated 400 (`...errors.filterTooBroad`), keeping well below PostgreSQL's 65,535 bind-parameter limit.
- **Same ID path.** The route's existing advanced-filter path already materializes the matching company IDs (`findMatchingEntityIdsWithQueryEngine` → `applyEntityIdRestriction`). The rewrite feeds the same mechanism, so search, `ids`, tags, hierarchy and every other rule intersect or union with it exactly as the tree says.

### Hydration and export

The existing `hooks.afterList` loads company profiles. Its scope is corrected from `organizationId = ctx.selectedOrganizationId` to `organizationId IN ctx.organizationIds` (tenant-only when unrestricted). That way companies from descendant organizations included in the list get their profile fields and types.

It then loads assignment rows for the returned company IDs, scoped the same way, in chunks of 1,000 IDs. That is one query per list page and `ceil(n / 1000)` queries for an export, where the factory calls the hook once with all exported rows. It sets `relationship_type` on every item.

Every export format (CSV, JSON, XML, Markdown) runs the same hook. CSV, XML and Markdown cells use the exporter's existing array serialization (tokens joined with `", "`), and JSON keeps the array.

### Errors

Validation runs before any mutation; scope comes from auth.

- An unknown or inaccessible company returns 404.
- A shape, `null` or limit violation returns the standard validation 400, whose `details` entry has the path `relationshipType`. An unknown token returns 400 with the translated field error `fieldErrors.relationshipType`.
- An unsupported filter operator or a too-broad filter returns 400.
- A stale version returns 409.

OpenAPI for the companies, detail and dictionary routes documents the field, the filter field and operators, and these errors. No URL, envelope or ACL changes.

People, deal and other write routes are unchanged (T7). Customers AI tools, `search.ts` and fulltext/vector indexing are unchanged.

## 📝 UI/UX and Frontend Architecture Contract

| Surface | Change |
|---|---|
| Company create — `backend/customers/companies/create/page.tsx`, formConfig `profile` group | New "Company types" multi-select field `relationshipType`, enabled by a new opt-in `includeRelationshipTypes` option on `createCompanyFormFields` / `createCompanyFormGroups`, like `includeParentCompany`. Other shared formConfig consumers do not opt in and never send the key. |
| Company detail v2 — `backend/customers/companies-v2/[id]/page.tsx`, formConfig `businessProfile` group | Same field via `createCompanyEditFields` / `createCompanyDaneFiremyGroups` with `includeRelationshipTypes: true`. Saved through the existing `CrudForm`, which sends `updatedAt`. The payload builder includes `relationshipType` only when the normalized selection differs from the loaded value. Without `customers.companies.manage`, the page passes `readOnlyRelationshipTypes: true`, so the field shows the assigned labels with no picker or remove control. |
| Classic company detail `backend/customers/companies/[id]` | Unchanged; never sends the key. |
| Companies list `backend/customers/companies/page.tsx` | "Company types" column rendering each token as a `Tag` chip with its label. A "Company types" advanced-filter column with `filterKey: 'relationship_type'` and `filterType: 'tags'`, so the builder offers exactly has any of, has all of, has none of and is empty, with option values set to normalized tokens. Options and labels come from the page's existing `ensureCustomerDictionary` loader for the selected organization, like the lifecycle-stage and source columns. A row whose token has no entry in that scope shows the raw token (neutral). URL mirroring, perspectives and both export URLs carry the rule through the existing tree serialization. |
| Customers settings `components/DictionarySettings.tsx` | New section with kind `company_relationship_types`, titled "Company types". |
| Tag dialogs: `components/detail/EntityTagsDialog.tsx` ("Edit tags") and `components/detail/ManageTagsDialog.tsx` ("Manage tags") | Both import `RESERVED_TAG_CATEGORY_KINDS` from the constants module, so neither lists the built-in route or stored kind (for example the seed's hidden kind-settings marker) as a custom category. Category creation needs no reservation check: it slugifies to kebab-case, which can never equal an underscore kind. Existing custom categories, including `relationship-types` and `company-relationship-types`, are unaffected. |

The field is a small client leaf, `components/detail/CompanyRelationshipTypeField.tsx` (under 300 LOC).

- **Options.** It loads options from `/api/customers/dictionaries/company_relationship_types` for the form's organization with `apiCall`, aborting stale loads when the organization changes.
- **Saved values.** It hydrates saved tokens independently of option loading, so a saved token without an option shows as a retained chip until cleared.
- **Changing organization.** On the create page, changing the organization clears the selection.
- **Read-only.** With `readOnly`, it renders the assigned chips without remove buttons and without the picker, or "No company types" when nothing is assigned. It shows a load error only when it has chips to label.

All strings are translated in all five customers locale files. The UI uses design-system tokens only, with `Tag` for chips (not `StatusBadge`). No new top-level `use client` root, global provider or dependency is added.

## 📝 Migration and Backward Compatibility

- **Migration.** Generate the migration with `yarn db:generate`, keeping only this table's SQL, and update `migrations/.snapshot-open-mercato.json`. A second `yarn db:generate` must report no customers changes. There is no backfill: existing companies start with empty sets.
- **API compatibility.** Every API addition is optional. Every existing route, event ID, ACL feature, widget spot, dictionary kind (including tenant custom kinds such as `relationship-types`) and custom field keeps its behaviour. The dictionary GET narrowing and value immutability apply only to the new kind.
- **No slug collision.** The built-in route kind `company_relationship_types` uses underscores, which the custom-kind route schema has rejected since custom kinds were introduced, so no tenant can own a custom dictionary at that URL. A custom dictionary at the kebab-case slug `company-relationship-types` stays a custom dictionary: its entries, kind settings, tag category and `crmTagCategory:` assignments are unchanged, and the seed and upgrade action only read and write the stored kind `company_relationship_type`.
- **`afterList` scope correction.** The hook now also hydrates profile fields for descendant-organization companies that the list already returns. Previously those rows came back without profile fields, a fix in passing.
- **Rollback below this release (T10).** Older code ignores the table. Its company delete removes assignment rows through the FK cascade, and its undo cannot restore them. `UPGRADE_NOTES.md` states that deleting or undoing a classified company in a rolled-back release loses that company's types.

## 📝 Edge Cases & Failure Scenarios

- **Concurrent type edits.** Two type edits with one expected version produce one success and one 409; the database holds exactly the winner's set.
- **Delete racing an edit.** A delete that commits first makes a concurrent type edit's row lock find no row, which returns 404.
- **Retired option.** An option deleted while a form is open is accepted only if it was already assigned; otherwise the field error is returned and the field reloads its options.
- **Inherited options.** An ancestor's entry is assignable to a child-organization company; a sibling organization's entry is not.
- **Mixed-case or padded input.** `" Partner "` and `"PARTNER"` both become `partner`, and only one row is stored.
- **Mixed-case admin entries.** An admin entry with value `Strategic Partner` stores the token `strategic partner`, and labels match through the normalized key.
- **Undo after later edits.** Name-only edit, then type change, then undo of the name-only edit leaves the types untouched.
- **Filter semantics.** "Has none of: competitor" includes companies with no types. "Has all of: supplier, partner" returns only companies with both. Two AND-ed rules behave like their intersection, and OR groups like their union.
- **No propagation.** A type never changes access and never propagates to people or child companies.
- **Dictionary lookup failure on the list.** When any of the list's dictionary lookups (status, source, lifecycle stage, company types) fails, the list reports it through `reportTelemetryError` (`customers.companies_list_dictionary_lookup_failed`) and shows a localized error with a retry button above the table. Rows still render, with raw tokens until the retry succeeds.
- **Company viewer on the v2 detail page.** A user with `customers.companies.view` but not `customers.companies.manage` sees the assigned types read-only and cannot change them, so the form never sends a type change the API would reject with 403.
- **Telemetry failure while seeding.** A throwing telemetry reporter inside the cache-resolution fallback is logged and swallowed, so setup and the upgrade action still treat the cache as optional.

## 📝 Risks & Impact Review

| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| Wrong filter results on a multi-valued field | High | Rule-to-ID rewrite on the route, using one scoped query per rule; tree shape preserved; tests for every operator, AND/OR groups, list and export. | Sets over 20,000 IDs return a 400 asking to narrow the filter. |
| Concurrent replacement loses assignments | High | Row lock plus pre-mutation guard-aware version check, version bump, unique index, lock-captured undo sets. | Header-less clients remain last-writer-wins (serialized). |
| Tenant dictionary value leaks across scopes | High | One self-plus-ancestors resolver for options and validation; rows carry the company scope; rewrite and hydration queries are tenant- and organization-scoped. | None intended. |
| Collision with tenant tag categories | Medium | Underscore route kind that no custom kind can take; both tag dialogs hide the built-in route and stored kinds; seed reads and writes only the stored kind. | None. |
| Seed refills or overrides a curated dictionary | Medium | Marker plus ancestor-aware adoption; the runner records each run. | None intended. |
| Users confuse company types with company links | Medium | Distinct label and i18n namespaces; no shared tables, routes or settings sections. | Both appear on the same settings page. |

## 🧪 Integration and Test Coverage

Every integration test creates its own fixtures (companies, dictionary entries, users, roles, organizations) through the API and deletes them in teardown. None relies on seeded or demo data.

| Path / behaviour | Test |
|---|---|
| Shape validation and translated issues; normalization; limits (64 / 32 / 150, 101–150-char tokens); `null` | unit `data/__tests__/companyRelationshipTypeSchema.test.ts` |
| Assignable set: local, inherited, sibling excluded, nearest wins (reversed ancestors), unresolvable organization 403 | unit `lib/__tests__/companyRelationshipTypes.test.ts` |
| Seed: absent → six defaults plus marker; ancestor marker → no-op; adopt entries without a marker; emptied after seed → no refill; rerun idempotent; caller's `em` only | unit `lib/__tests__/companyRelationshipTypes.seed.test.ts` |
| Upgrade action: runs on the runner's `em`, defers cache invalidation, already-configured organization untouched, retry | unit `upgrades/__tests__/seedCompanyRelationshipTypes.test.ts` |
| Filter rewrite: each operator, unsupported operator 400, too-broad 400, empty sets, tree shape preserved in AND/OR groups, scope with and without `organizationIds` | unit `lib/__tests__/companyRelationshipTypes.filter.test.ts` |
| Commands: phase order (lock and check before mutation), guard-aware check, version bump on a type-only change, combined edit without self-conflict, 404 on a vanished row, stable IDs, lock-captured `before`/`after`/`changed` in `buildLog`, create/update/delete undo and redo (incl. create redo with `createdAt` revival), `changed` gating, delete-before-insert restore, legacy logs, retired-token redo | unit `commands/__tests__/companies.relationshipTypes.test.ts` |
| Dictionary: GET narrowing for the kind; value change 400; label change allowed; delete allowed with assignments retained | unit `api/dictionaries/__tests__/companyRelationshipTypes.test.ts`, `commands/__tests__/dictionaries.relationshipTypes.test.ts` |
| List route: rewrite wired on list and export paths, chunked `afterList` hydration with `organizationIds` scope; detail field | unit `api/companies/__tests__/list.relationshipType.test.ts`, `api/companies/__tests__/detail.relationshipType.test.ts` |
| Both tag dialogs: built-in route and stored kinds not listed; custom `relationship-types` and the legacy `company-relationship-types` categories still listed | unit `components/detail/__tests__/tagDialogs.reservedKinds.test.tsx` |
| Legacy slug: `company-relationship-types` maps to itself as a custom kind and its GET reads its own rows; the seed never reads or writes it | unit `api/dictionaries/__tests__/companyRelationshipTypes.test.ts`, `lib/__tests__/companyRelationshipTypes.seed.test.ts` |
| Field leaf and formConfig: retained token, failed option load, organization change reset, mixed-case labels, payload only when changed, read-only mode for viewers (no picker or remove control, empty state, no needless load error); v2 detail page passes read-only unless the user can manage companies; companies list: a rejected dictionary lookup is reported, shows a retry and recovers | unit `components/detail/__tests__/CompanyRelationshipTypeField.test.tsx`, `components/__tests__/formConfig.test.ts`, `backend/customers/companies-v2/[id]/__tests__/page.test.tsx` |
| Migration up → down → up on disposable PostgreSQL: empty for existing companies, duplicate rejected, cascade scoped to the deleted company | `migrations/__tests__/Migration<timestamp>_customers.integration.test.ts`, following the hierarchy migration test |
| API — `POST/PUT/GET /api/customers/companies` and detail: create with types; omit vs `[]` vs `null`; unknown token 400; custom, inherited and mixed-case options; retained-after-delete round trip; max 32 | integration `__integration__/TC-CRM-7700-company-relationship-types.spec.ts` |
| API — same file: multi-page fixture with 0/1/2 tokens; each operator alone, two AND-ed rules and an OR group, combined with tags and search (exact IDs and `total`); CSV and JSON exports of unfiltered and filtered lists (exact rows and cell content) | integration `__integration__/TC-CRM-7700-company-relationship-types.spec.ts` |
| API — same file: stale `updatedAt` → 409; two concurrent PUTs with one version → one 409; undo/redo of create, update and delete via the `audit_logs` module's `api/audit-logs/actions/undo` and `.../redo` routes; dictionary value change 400 | integration `__integration__/TC-CRM-7700-company-relationship-types.spec.ts` |
| API — same file: a custom dictionary at the exact legacy slug `company-relationship-types` keeps its entries, kind setting and a company's `crmTagCategory:` assignment readable and editable, stays separate from the built-in options (its value is rejected as a company type), and deletes cleanly; the unit seed regression covers the upgrade action | integration `__integration__/TC-CRM-7700-company-relationship-types.spec.ts` |
| Isolation and RBAC: other-tenant/org company 404. A company-only reader loads options and the list field. A user allowed in two sibling organizations only gets the target company's self-plus-ancestors options. A parent-organization list hydrates child-organization companies' types and filters and exports them. Filtered export excludes sibling and foreign-tenant rows. A company viewer is denied `POST`/`PUT` with types (state unchanged). A company manager without `customers.settings.manage` is denied dictionary `POST`/`PATCH`/`DELETE`. A principal without any dictionary-read feature is denied GET. People/deal routes are unchanged with an extra key. | integration `__integration__/TC-CRM-7700-company-relationship-types-isolation.spec.ts` |
| UI: create with types; v2 detail edit and stale-form conflict; a company viewer reads the assigned types on v2 detail without a picker or remove control; list column; tags-type filter with each operator; URL/perspective round trip and export; settings "Company types" section add and label edit; keyboard (Cmd/Ctrl+Enter, Escape); no hydration errors on the touched routes | integration `__integration__/TC-CRM-7700-company-relationship-types-ui.spec.ts` |

## Deliberate decisions

- **Table and entity name.** `customer_company_relationship_types` / `CustomerCompanyRelationshipType` is kept for per-company assignment rows, because the umbrella and links specs reserve exactly that identity.
- **No umbrella advisory lock.** The umbrella's cross-command `customers_dictionary_kind` advisory lock is not adopted. The runner's own lock is per organization, so the seed takes a narrow per-tenant seed lock of its own (see Seeding). The kind-settings marker and the unique index (with the existing 409 mapping) make the only remaining race, an admin creating the same token during a seed, harmless. Retrofitting the lock onto every dictionary command is out of scope.
- **Update redo replays the input.** Update redo re-executes the logged input, like tags: a request that resubmitted an unchanged set replaces the set again on redo. The UI sends `relationshipType` only when the selection changed.
- **Scalar-only edits keep the existing lock.** An update that does not send `relationshipType` keeps the route-level optimistic check that every customers update uses; the under-lock re-check is added only where this feature writes assignment rows.
- **List appearance.** List chips and filter options take labels from the selected scope's dictionary, like the status, source and lifecycle columns of the same list.
- **Rollback (T10).** Rollback below this release is a documented limitation, not a zero-loss path.
- **Filter IDs.** The filter rewrite materializes company IDs, like the route's existing advanced-filter path, with an explicit 20,000-ID cap instead of new query-engine operators.
- **Frontend budgets.** The umbrella's measurements are applied as a route bundle comparison from `yarn build:app` output, with ≤ 10 KiB gzip growth each and no new shared dependency chunk. The routes compared are the companies list, create, v2 detail, and the customers configuration route that hosts `DictionarySettings` and the tag dialogs' host pages. Zero hydration errors are asserted in the UI integration test. Dev-RSS growth is not measured, because no server module, worker, subscriber or dependency is added.

## Final Compliance Report — 2026-12-05

Re-verified against `main` @ `770cc80f80` after three fresh-context council rounds (Claude, deepseek-flash, gpt-astra). Product decisions T8–T10 were confirmed by the requester on 2026-12-05. Checked against the root/core/customers/ui/shared AGENTS.md files, the architecture guide's §31 checklist and BACKWARD_COMPATIBILITY.md:

- Writes go through the existing commands with `withAtomicFlush` phases and `DataEngine` side effects.
- Undo sets are lock-captured.
- List reads go through QueryEngine with `entityId`, `indexer` and the existing advanced-filter ID path.
- Validation is in zod with translated issues, plus command-level membership checks.
- Tenant/org scoping is explicit everywhere.
- Optimistic locking uses the guard-aware helper under a row lock.
- No cross-module relation; additive schema only; no change to a frozen or stable surface.
- Client and server modules are split.
- UI uses `CrudForm`, `apiCall`, `Tag`, i18n in every shipped locale and DS tokens.
- Integration coverage is enumerated per path, including denied writes.

Verdict: ready for implementation. The final implementation council re-reviews this spec with the code.

## Changelog

- 2026-10-22: Split from classification consolidation after a fresh-context scope review.
- 2026-12-05 (council round 1): Removed the redundant options route. Defined the version bump and under-lock check, canonicalization, seeding, filter/hydration/export, undo, form hosts, the "Company types" label, `Tag` chips and a per-path test table. Dropped people/deal rejection.
- 2026-12-05 (council round 2): Moved to a collision-safe built-in kind reserved in both tag dialogs; narrowed the kind's GET to self plus ancestors; normalized tokens to lowercase; ordered the lock before mutation; captured undo sets under the lock; added create redo; reworked seeding around the caller's `em`, a marker and an ancestor-aware check; added migration and isolation tests.
- 2026-12-05 (council round 3 + product decisions):
  - Product decisions: full multi-value filter via a route-side rule rewrite (T8), immutable token values (T9), documented rollback (T10).
  - Concurrency: guard-aware version check; lock-captured `before`/`after`/`changed` under a dedicated undo key; `changed`-gated update undo with delete-before-insert; create-redo `createdAt` revival.
  - Hydration: `organizationIds`-scoped and chunked.
  - Modules: client-safe constants split from server code; normalized-key label matching.
  - Seeding: adoption marker for curated dictionaries.
  - Tests: denied-write RBAC.
  - Corrected helper and constant names, ancestor order and the side-effect map; dropped the assignment `updated_at`.
- 2026-12-05 (implementation): Restored a scope-and-token index for the filter rewrite after the author-side review; the seed now writes defaults at the top-most organization of the chain, so child-first upgrade runs cannot shadow the parent.
- 2026-12-07 (final review, round 1): The filter's 20,000-ID cap now applies across all rules of one filter; command validation queries only requested tokens that are not already assigned. A stale pre-lock read for writers that send no version header is unchanged existing behaviour (they remain last-writer-wins); re-reading under the lock would bypass the scoped decryption helper.
- 2026-12-07 (final review, round 2): An update that does not send `relationshipType` no longer records an empty type list in its audit snapshots; the member is now absent (round 1's fallback had no effect, because snapshot reads never load assignment rows). Seeding takes a per-tenant advisory lock, and setup invalidates the dictionary cache after it seeds. The v2 detail form offers the field only when the detail response carries the stored set. The picker reloads its options after any new field error. Documented the error envelopes, update redo, the scalar-only lock and list appearance as deliberate decisions.
- 2026-12-07 (final review, round 3): Create redo and delete undo now reconcile an explicitly empty saved set (legacy snapshots without the member still restore nothing); NUL characters are rejected in tokens and filter values; the PATCH route passes field errors through only for this kind; the list shows the shared empty-value placeholder; the picker explains a create form without a target organization. Documented the per-sibling cache TTL residual and corrected the dictionary PATCH contract wording.
- 2026-12-07 (PR review): Moved the built-in route kind from `company-relationship-types` to `company_relationship_types`, a slug no custom dictionary kind can take, so a tenant's existing custom dictionary at the old kebab-case slug keeps its URL, entries, kind settings, tag category and assignments. Dropped the now-unneeded reserved-slug refusal in Manage tags. Added unit and integration regressions for the exact legacy slug.
- 2026-12-07 (PR re-review): The companies list reports a failed dictionary lookup and offers a retry instead of silently showing raw tokens; the seed's cache fallback survives a throwing telemetry reporter. Added regressions for both.
- 2026-12-07 (QA): A user with only `customers.companies.view` could remove a type on the v2 detail page and press Save, which the API rejected with 403. The field now has a read-only mode, and the v2 detail page uses it unless the user has `customers.companies.manage`. Added unit and browser regressions.

## 📋 Phasing and Implementation Plan

1. **Data and dictionary.** Entity, generated migration, snapshot and migration round-trip test. Built-in kind registration and GET narrowing. Value-immutability guard. Constants and server lib modules (normalization, resolver, seed). Dictionary defaults. `setup.ts` seeding. Upgrade action. Unit tests.
2. **Commands.** Validators; create, update and delete changes (phase order, lock, guard-aware check, version bump, lock-captured log rows, undo/redo); unit tests.
3. **API.** Filter rewrite on list and export; `afterList` scope and chunked hydration; detail field; OpenAPI; unit tests; API and isolation integration specs.
4. **UI.** Field leaf, formConfig opt-in, create and v2 detail hosts, list column and tags-type filter, settings section, tag-dialog reservation, i18n in all five locales; unit tests; UI integration spec.
5. **Gates.** `UPGRADE_NOTES.md` entry; `yarn generate`; the configured validation gate; `yarn check:client-boundaries`; DS and i18n checks; integration suites; route bundle comparison. No local `yarn db:migrate` without explicit authorization.
