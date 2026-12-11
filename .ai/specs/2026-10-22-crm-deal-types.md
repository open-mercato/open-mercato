# CRM deal types

**Date:** 2026-10-22 · **Revised:** 2026-12-08 (council rounds 1–3 reconciled; implemented; third review round) · **Status:** Implemented (pending review) · **Issue:** [#7700](https://github.com/open-mercato/open-mercato/issues/7700) · **Umbrella:** [`2026-10-22-crm-field-model-phase-1.md`](2026-10-22-crm-field-model-phase-1.md), step 2, slice 4

## v0.10 release port

This port uses the v0.10 deal commands, CRUD factory, detail form, and tenant setup. The implementation and validation history below describes the source change on main. The release-specific differences are:

- The existing detail form displays and edits the classification. The standalone read-only detail renderer and timeline drill-down from main are absent from this release.
- The generic dictionary route retains its v0.10 permissions. `GET /api/customers/deals/type-options` reads the same fixed deal-type vocabulary with `customers.deals.view`.
- The v0.10 configs action catalog has no module upgrade runner. Existing organizations manage the vocabulary in Settings. New tenant setup seeds the defaults idempotently at the root.
- The v0.10 list factory has no route-specific cache version option. Older cached list payloads expire normally or are invalidated by an existing deal write.
- Deal type remains optional. The migration and snapshot add only its column and index. No unrelated schema or authorization changes are prerequisites.

## 📝 TLDR

Add an optional, tenant-configurable deal type, so sales teams can tell new business, upsells, cross-sells and renewals apart without repurposing pipeline stages or status.

The field is a nullable text column on `CustomerDeal`. Its vocabulary is a built-in customers dictionary: route kind `deal_types`, stored kind `deal_type`.

- **Seeding:** defaults are seeded only at root (top-level) organizations, by tenant setup or by the upgrade action run from a root; every descendant inherits them. An existing vocabulary at the root is adopted, never reseeded or modified.
- **Where the field appears:** existing deal commands, every first-party deal create and edit surface, a default-visible deals list column with an advanced filter, the Kanban filter and lane totals, exports, and the API-backed AI deal tools.
- **Independence:** it does not depend on closure, line items, or the pending relationship-types slice (#11868).

## Resolved assumptions

| ID | Question | Decision and rationale |
|---|---|---|
| DT1 | Are the four types a fixed enum? | No. They are seeded dictionary defaults. Stored values are bounded, case-preserved text tokens, matching deal `source`/`status`. |
| DT2 | Should existing deals be classified automatically? | No. Existing rows, and creates that omit the field, stay `null`. Nothing is inferred from other data. |
| DT3 | Does type depend on closure or line items? | No. It is an independent descriptive capability. |
| DT4 | Does renewal drive financial or workflow behavior? | No. It is classification only. |
| DT5 | Route and stored dictionary kind | Route `deal_types`, stored `deal_type`, following the #11868 `company_relationship_types` → `company_relationship_type` precedent. Collisions are handled under Collision and ownership procedure. |
| DT6 | Does "Duplicate deal" copy the type? | Yes. Duplicate copies the user-chosen descriptive fields (pipeline, stage, value, currency, probability, close date, owner). `source` stays uncopied, as today. |
| DT7 | Can an entry's value be renamed? | Yes, exactly as with `source`/`status` today. Deals keep their stored token, and the UI shows unknown tokens as retained raw text. For deal types, a rename that only changes letter case (`Retail` → `RETAIL`) is saved too, because DT10 matches tokens exactly; it keeps the entry's label unless the request sends a new one. Other kinds keep their case-insensitive behavior, where a case-only change is a no-op, because their values carry fixed meaning. |
| DT8 | Timeline and map deal views | Not filtered by type in this slice. They keep showing all deals. Recorded under Risks / follow-ups. |
| DT9 | Effective vocabulary in an organization tree | The union of entries in the selected organization and its ancestors, local first then nearest ancestor first, exactly like `activity_type` today. Defaults live at the root. See Vocabulary, seeding and scoping. |
| DT10 | Token matching | Exact and case-sensitive on the stored deal token and on the dictionary entry `value`, for filters and label lookup alike. The selector always writes `entry.value`. |

## 📝 Overview and Problem Statement

At baseline `e9c0f652d2`, `CustomerDeal` has `source`, `status` and pipeline stage, but no deal type. #7700 asks for four business-motion defaults. The design keeps tenant-specific alternatives and unknown values instead of treating that list as a closed schema.

## 📝 Proposed Solution

- Nullable `CustomerDeal.dealType` (`deal_type`).
- A built-in dictionary kind `deal_types` → `deal_type`, managed in Customers dictionary settings. Default labels are localized through `customers.dictionaries.defaults.<storedKind>.<token>`.
- One `DealTypeField` select, shared by all three deal form models, with an explicit **Unspecified** option.

Rejected alternatives:
- **Fixed enum:** blocks tenant terminology.
- **Defaulting to `new_business`:** fabricates data.
- **Encoding the type in stage:** requires duplicate pipelines.
- **Identity kind `deal-types`:** would capture a tenant's existing custom tag category of that name.
- **Dedicated options endpoint:** unnecessary. Since #10254 the generic dictionary GET accepts any of `customers.people.view`, `customers.companies.view`, `customers.deals.view` or `customers.settings.manage` (`api/dictionaries/context.ts`, proven by `TC-CRM-9450`).
- **Locking administrator dictionary writes, or nearest-marker ownership (council round 1 design):** rejected in round 2. Wrapping the shared dictionary commands in a vocabulary lock moved their cache invalidation before commit, conflicted with callers' transactions, left the kind-settings route outside the lock, and kept a marker after undo. Nearest-marker truncation stopped a child from ever owning a vocabulary through normal administration.
- **Seeding at the top-most organization from any scope (#11868), or at whatever organization the run targets (round 2):** rejected in round 3. The first lets a child-scoped operator write above their scope; the second lets a child-first run create local copies that shadow later root edits, and the per-organization upgrade ledger allows both a child and a root run. Root-only seeding has neither defect.

## 📝 Architecture and Real Call Sites

All runtime changes stay in `packages/core/src/modules/customers/`. Files outside it:
- `packages/core/src/helpers/integration/crmFixtures.ts`: an additive optional `dealType` input on `createDealFixture`.
- `packages/upgrade-actions/src/modules/upgrade_actions/lib/__tests__/upgrade-actions-catalog.characterization.test.ts`: the catalog gains `customers.seed-deal-types`.
- `UPGRADE_NOTES.md`: a new section.

There is no new package, ACL feature, event, DI key, widget spot or API route, and no cross-module import. No `configs`, `cli.ts`, search, encryption or stress-seed changes. Upgrade actions are registered in the module's own `upgrades.ts`, per `packages/core/AGENTS.md` → Upgrade Actions. That supersedes the umbrella's older `configs/lib/upgrade-actions.ts` note.

The default icons (`sparkles`, `trending-up`, `shuffle`, `refresh-cw`) already exist in `packages/ui/src/backend/icons/lucideRegistry.generated.tsx`, so the generated icon registry does not change.

### New files

| Path | Purpose |
|---|---|
| `lib/dealTypeConstants.ts` | Client-safe, dependency-free constants: `DEAL_TYPE_ROUTE_KIND='deal_types'`, `DEAL_TYPE_KIND='deal_type'`, `DEAL_TYPE_FILTER_FIELD='deal_type'`, `DEAL_TYPE_MAX_LENGTH=150` and `DEAL_TYPE_FILTER_MAX_VALUES=32`. Also `DEAL_TYPE_DEFAULTS`: `new_business` (`lucide:sparkles`), `upsell` (`lucide:trending-up`), `cross_sell` (`lucide:layers`) and `renewal` (`lucide:calendar-check`), each with an English label and a hex color stored as dictionary data like existing defaults (icons use the `lucide:<slug>` form `renderDictionaryIcon` expects, and every default is one it can render). Then `normalizeDealTypeToken(value: string)`: trim, empty → `null`, reject `U+0000` and length over 150. Finally `parseDealTypeFilterValues(raw)` (see Token validation). |
| `lib/reservedTagCategoryKinds.ts` | Client-safe, dependency-free **single owner** of reserved tag-category kinds: `RESERVED_TAG_CATEGORY_KINDS` (`deal_types`, `deal_type`) and `isReservedTagCategoryKind(kind)` (trimmed, lowercased). See Rebase vs #11868. |
| `lib/dealTypes.ts` | Server-only: `resolveDealTypeOrganizationChain`, `seedDealTypes` and `prepareDealTypeCacheInvalidation`. |
| `upgrades/0.11.0-seed-deal-types.ts` | `defineUpgradeAction({ id: 'customers.seed-deal-types', version: '0.11.0', … })`, registered in `upgrades.ts`. i18n keys: `customers.config.upgradeActions.dealTypes.{message,cta,success,loading}`. |
| `components/detail/DealTypeField.tsx` | Client leaf, under 250 LOC, shared by every deal form. |
| `backend/customers/deals/pipeline/components/DealTypeFilterPopover.tsx` | Client leaf modelled on `StatusFilterPopover.tsx`. |
| `migrations/Migration20261207120000_customers.ts` | Additive column plus a concurrently built partial index. |

### Vocabulary, seeding and scoping (`lib/dealTypes.ts`)

**Chain.** `resolveDealTypeOrganizationChain(em, { tenantId, organizationId })` loads the organization row through the given `em` and returns `[organizationId, ...ancestorIds.slice().reverse()]`: nearest first, because `ancestorIds` is stored root-first (`directory/lib/hierarchy.ts` computes it that way and takes `ancestorIds[0]` as the root). It returns `null` when the organization is missing, deleted or belongs to another tenant; every caller treats `null` as a failure, never as a root. It is the only chain resolver for this kind: the dictionary GET and the seeder both call it, so the read scope, the cache tags and the invalidation always agree. It never uses the container-scoped hierarchy service, so inside a transaction it reads on that transaction's connection.

**Marker.** A `CustomerDictionaryKindSetting` with kind `deal_type`, `selectionMode: 'single'` and `visibleInTags: false`. A kind setting of kind `deal_type` at an organization means "this organization's deal-type vocabulary was initialized". The marker controls seeding only; it never filters reads.

**Effective vocabulary (DT9).** The dictionary GET for `deal_type` reads entries from the chain only (selected organization plus ancestors), local entries first, then ancestors nearest-first, deduped by `normalizedValue` with the nearest organization winning. This replaces the broad readable set for this kind, mirroring the `activity_type` and #11868 chain scoping. Siblings and descendants of the selected organization never contribute entries.

**Seeding happens only at root organizations.** Defaults belong to a top-level organization and are inherited by its whole subtree. This removes both failure modes raised in review: a child-scoped run can never write to an organization above it, and a child can never receive local copies of the defaults that would later shadow edits made at the root.

**`seedDealTypes(em, scope)`** returns `{ outcome: 'seeded' | 'adopted' | 'present' | 'skipped', organizationIds }`.
- **Precondition:** `em` must already be inside a transaction (`em.isInTransaction()`), or the function throws an `[internal]` error. It never forks, never opens its own transaction, and issues every query on `em`, so it composes with the setup transaction and with the upgrade runner's `withAdvisoryXactLock` transaction.
- **Serialization:** its first statement is `select pg_advisory_xact_lock(hashtextextended(?, 0))` with key `customers:deal-type-seed:<tenantId lowercased>:<organizationId lowercased>`; the caller's commit or rollback releases it.
- **Steps:**
  1. Resolve the chain. `null` throws an `[internal]` error, so the caller's transaction rolls back and the upgrade runner records no completion. If the scope organization has an ancestor, return `'skipped'` without writing: a non-root organization inherits from its root.
  2. If a `deal_type` kind setting exists at the scope organization, return `'present'`. A configured or intentionally emptied vocabulary is never reseeded.
  3. Otherwise, if `deal_type` entries exist at the scope organization, write the marker and return `'adopted'`. Entries are not changed.
  4. Otherwise, insert `DEAL_TYPE_DEFAULTS` with a seed-local insert-if-absent (`em.upsert(CustomerDictionaryEntry, …, { onConflictFields: ['organizationId', 'tenantId', 'kind', 'normalizedValue'], onConflictAction: 'ignore' })` with no follow-up update), write the marker, and return `'seeded'`. It deliberately does not call `ensureDictionaryEntry`, which overwrites the colour and icon of an existing row.
- **Marker write:** an insert with `ON CONFLICT (organization_id, tenant_id, kind) DO NOTHING` on `customer_dict_kind_settings_unique`, so a kind setting created concurrently through the kind-settings route wins and simply serves as the marker.

**Callers.**
- `setup.ts` `seedDefaults` runs the seeder for the tenant's initial (root) organization inside `withAtomicFlush(ctx.em, [...], { transaction: true })`, then runs `prepareDealTypeCacheInvalidation(...)` after commit when the outcome is `'seeded'` or `'adopted'`.
- The upgrade action `customers.seed-deal-types` runs inside the runner's transaction for the operator's selected organization and registers the same invalidation with `deferAfterCommit`. Run from a root organization it seeds, adopts or finds the vocabulary present; run from a child it is `'skipped'` and writes nothing.
- **Upgrade ledger:** the runner records one completion per (tenant, organization, action, version) in `upgrade_action_runs` and answers a rerun with `already_completed` without calling the action (`upgradeActionsService.ts`). The seeder's outcome is not part of the HTTP response, which reports only `completed` or `already_completed`. Upgrade actions also require `UPGRADE_ACTIONS_ENABLED`.
- **Promotion to root:** a child run is recorded as completed, so if that organization later becomes a root, the upgrade action will not run again there. The supported repair is adding the entries in Settings → Deal types at that organization. `yarn mercato seed:defaults --module customers` is not a single-root repair: it runs every customers `seedDefaults` step for every organization of every tenant, and those steps reset the colors and icons of built-in dictionary entries. The deal-type seeder itself skips non-roots and respects existing markers and entries.
- Invalidation calls `invalidateDictionaryCache(cache, { tenantId, mappedKind: 'deal_type', organizationIds: [scopeOrganizationId] })`. The GET tags every cached response with all organizations of its chain (`createDictionaryCacheTags({ organizationIds: scopedOrganizationIds })` in `[kind]/route.ts`), so every descendant's cached read inherits that tag and is dropped too.

**Administrator writes are unchanged.** The existing `customers.dictionaryEntries.{create,update,delete}` commands and the kind-settings route keep their current behavior and their post-commit cache invalidation for every kind, including `deal_type`. An administrator in any organization can add, relabel, reorder or delete entries at their own organization, exactly as for `activity_type`.

**Documented residuals (accepted).**
- **Administrator entry write racing the seed:** administrator writes take no seed lock. If an administrator creates a `deal_type` entry at a root organization while its seed is in flight:
  - a different value simply coexists with the defaults;
  - the same value as a default either is skipped by the seeder's insert-if-absent, leaving the administrator's row untouched (administrator committed first), or fails the administrator's request with a unique-constraint error (seed committed first); retrying the request then updates the existing entry.
  Nothing is lost in either case. Because administrator writes do not take the seed lock, the umbrella's "same lock across seed and entry writes" rule is deliberately not applied: round 2 showed that wrapping the shared dictionary commands in that lock moves their cache invalidation before commit and conflicts with their callers' transactions. The window is one transaction during a one-time seed, and the outcome is at worst four extra entries that an administrator can delete.
- **Kind setting racing the seed:** a concurrent kind-settings upsert either makes the seeder's marker insert a no-op or updates the marker's flags. Both flags are inert for this kind, which is excluded from tag dialogs.
- **Marker removal:** the kind-settings route has no DELETE. The marker disappears only through direct SQL, or through undoing a kind-settings upsert that created a `deal_type` setting which the seeder later adopted as the marker. After that, `seed:defaults` (or a run after the ledger row is removed) reseeds an empty root.
- **Vocabulary emptied before the first run:** entry deletes are hard deletes and leave no trace. An administrator who creates and then deletes every `deal_type` entry at a root before the first seed gets the four defaults on that seed, and can delete them again.
- **Inheritance is additive:** a child sees its own entries plus its ancestors' and cannot suppress an inherited entry.
- **Descendant and all-organizations views:** the deals list and pipeline include descendants' deals, but the vocabulary is the selected organization's chain. A type that exists only in a descendant renders as its raw token without a label. With "all organizations" selected the dictionary GET answers `CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE`, so no labels load and the column renders raw tokens. Deal-type writes (POST, PATCH, DELETE) answer the same code in that view instead of writing to the caller's home organization, through one `requireDictionaryOrganizationId` helper shared by all four handlers. So does a sort-mode `PATCH /api/customers/settings/dictionary-sort-modes` that includes the deal-types kind; other kinds still save there. Settings keeps a section read-only until its first read for the current organization scope succeeds, so a failed read never unlocks management, and closes an open entry dialog when the scope changes or turns out to require an organization. The sort-settings deal-types selector is disabled with the same hint, and every sort-mode save sends only the kind that changed. Both routes detect that view with one `isAllOrganizationsScope` helper: the resolved scope has no selected organization, unless an explicit selection was rejected. That covers the dispatcher narrowing an "all organizations" request to the organizations where the caller holds the route's features, so a settings administrator granted only in their home organization still gets the code instead of a write to that organization. A restricted reader whose requested `organizationId` was rejected keeps the fallback to their own organization. An explicit allowed `organizationId` still loads that organization's vocabulary. In both cases the filters still offer every token present on the loaded rows or cards (see UI filter options).

### Collision and ownership procedure (reserved names)

Reachability before this change:
- **`deal-types` (hyphenated):** a valid custom dictionary kind through the HTTP route (`dictionaryCustomKindSchema`, `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`) and the tag dialogs. It is **not** reserved, is not touched by the seeder, and stays readable, editable, tag-visible and assigned.
- **`deal_type` and `deal_types` (underscore):** entries can exist only through direct invocation of the registered `customers.dictionaryEntries.create` command (its validator accepts `CUSTOM_DICTIONARY_KIND_PATTERN`, which allows underscores), and kind settings only through the kind-settings API, which accepts any bounded string. The HTTP dictionary route rejected both spellings, so neither could be read, edited or shown as a tag category before this change.

Procedure after this change:
- **Existing `deal_type` entries** become the native deal-type vocabulary of their organization. At a root, the seeder adopts them (step 3) instead of adding defaults; at a child, they are that child's own entries and are shown together with whatever the root holds. Rows are preserved unchanged, and they become readable and manageable in Settings → Deal types, which was not possible before.
- **An existing `deal_type` kind setting** at a root counts as the marker (step 2). Its row is never modified.
- **Existing `deal_types` entries or kind settings** are preserved unchanged and remain unreachable over HTTP, as before, because the `deal_types` route now resolves to the native `deal_type` vocabulary.
- **Tag dialogs** exclude both reserved spellings, so a `deal_types` category setting with `visibleInTags` no longer opens the native vocabulary as a tag category. Previously such a setting produced a failing request, so no working behavior is removed.
- **Tag assignments** are never touched by this slice.
- **Extensions that wrote `deal_type` through the command:** this slice reserves the stored kind for the platform, as earlier built-in kinds (`activity_type`, `deal_loss_reason`) did. `UPGRADE_NOTES.md` names both reserved spellings so such an extension can move its data to its own kind before upgrading.

Coverage: command-level unit tests create entries of both underscore spellings through the registered command, and kind settings through the kind-settings route handler; the API integration test creates `deal_type` and `deal_types` kind settings over HTTP and a hyphenated `deal-types` dictionary with an assigned tag.

### Real call-site matrix

| Existing path | Required integration |
|---|---|
| `data/entities.ts` | `CustomerDeal.dealType?: string \| null` (`deal_type text null`). Partial index `customer_deals_type_idx` on `(tenant_id, organization_id, deal_type, id) where deleted_at is null`, using the `@Index({ name, expression })` pattern. |
| `data/validators.ts` | `dealTypeSchema = z.preprocess(toDealTypeInput, z.string().max(150).refine(noNul).nullable().optional())`, where `toDealTypeInput` passes `undefined` (key omitted) and `null` through unchanged, trims strings to `null` when empty, and returns any other value unchanged so zod rejects it. Added to `dealCreateSchema`; `dealUpdateSchema` inherits it. Case-preserving. Tests cover POST and PUT with the key absent. `parseScopedCommandInput` already aliases snake_case keys by default (`aliasSnakeCaseKeys`, `packages/shared/src/lib/api/scoped.ts`), so a write that round-trips a list row's `deal_type` is mapped onto `dealType`; a route test proves it. |
| `commands/deals.ts` | See Command rules below. |
| `commands/dictionaries.ts`, `api/dictionaries/kind-settings/route.ts` | No change. |
| `api/deals/route.ts` | See Filter semantics. Scalar `dealType` values come from the effective, validated `query.dealType` (`string | string[]`): the CRUD factory builds the query with `buildQueryParams(url.searchParams)` (`shared/lib/crud/factory.ts`), which keeps repeated values as an array and keeps commas, and any CRUD interceptor rewrite is honored. The route never re-reads the raw URL for this param. The `deal_type_empty_with_tokens` check runs inside `buildDealListFilters` on that effective query and throws `CrudHttpError(400, { error, code })`, using a new `DEAL_LIST_CONTRADICTION_MESSAGES` entry and its i18n key. Filter shapes are pinned: tokens → `deal_type: { $in: tokens }`; `dealTypeEmpty=true` → `{ $eq: null }`; `dealTypeEmpty=false` → `{ $ne: null }` (with tokens, `$in` alone). `deal_type` is filter-only: it is not added to the search sources, because exact token filters already exist and the classification is not free text. `list.fields` adds `'deal_type'`, which also feeds export. `afterList` defaults `deal_type ?? null`. `dealListQuerySchema` adds `dealType` (string or string[]; `buildQueryParams` preserves repeats as arrays) and `dealTypeEmpty`. `DealListQueryContradiction`, the exhaustive `DEAL_LIST_CONTRADICTION_MESSAGES` record and `dealListContradictionErrorSchema`'s `code` enum all gain `'deal_type_empty_with_tokens'`. OpenAPI: item `deal_type`; query `dealType`, `dealTypeEmpty`. The list cache gets a constant `cacheScope` partition (`deal-type-v1`), so list responses cached before the deploy, which lack `deal_type`, are never served. |
| `api/deals/[id]/route.ts` | Cacheable body `deal.dealType: deal.dealType ?? null` for every `view`, including `lite`. Update the detail response schema. The detail cache key prefix becomes `customers:deal:detail:v2` for the same reason as the list partition. |
| `api/deals/aggregate/route.ts` | Reads raw values with `params.getAll('dealType')` and passes them untouched to the shared helper and cap, plus `dealTypeEmpty`. It must not use `readQueryParamList` / `readArrayParam` for this param, because they split on commas (`shared/lib/crud/query-params.ts`). The route's `querySchema` gains `dealType` and `dealTypeEmpty` so the cache-key builder sees them. SQL uses `deal_type IN (?, ?, …)` with one placeholder per token pushed into `values` (never `= any(?)` with an array, per #4669 and `wms/lib/sqlInClause.ts`), and `deal_type IS NULL` / `IS NOT NULL`. `buildDealsAggregateCacheKey` adds the sorted token array (JSON, preserving boundaries) and the `dealTypeEmpty` tri-state. The route keeps its existing `{ error }` 400 envelope. |
| `api/dictionaries/context.ts` | Add `DEAL_TYPE_ROUTE_KIND` to `BUILTIN_DICTIONARY_ROUTE_KINDS` and `KIND_MAP[deal_types]='deal_type'`. Guards are unchanged. |
| `api/dictionaries/[kind]/route.ts` | For `mappedKind === DEAL_TYPE_KIND`, scope reads to `resolveDealTypeOrganizationChain(em, …)` instead of the broad readable set (`null` → 403, as the `activity_type` branch does). The `activity_type` branch stays byte-identical. An explicit `organizationId` still goes through the existing `resolveOrganizationScopeForRequest` resolution in `resolveDictionaryRouteContext`, which never selects an organization outside the caller's scope. The cache key and tags use the chain IDs. |
| `commands/shared.ts`, dictionary validators | No change: `deal_type` already satisfies `CUSTOM_DICTIONARY_KIND_PATTERN`. |
| `commands/deals.ts` create undo | Add the post-commit `emitCrudUndoSideEffects` (deleted) with the deal indexer, mirroring the delete command, so cached filtered lists and aggregates drop an undone creation. |
| `lib/dictionaries.ts` | Add `'deal_types'` to `CUSTOMER_DICTIONARY_KINDS` (client dictionary maps only). Appearance is `'pill'`. |
| `lib/dictionaryDefaults.ts` | `CUSTOMER_DICTIONARY_DEFAULTS[deal_type] = DEAL_TYPE_DEFAULTS`. Its only consumer is `lib/dictionaryLabels.ts`, for label localization; `seedCustomerDictionaries` and `cli.ts` do not read it, so it cannot seed anything. A setup test asserts exactly four `deal_type` entries and one marker after `seedDefaults`. |
| `setup.ts`, `upgrades.ts` | As above. Update the upgrade-actions catalog characterization test and the `setupSeedsDealLossReasons.test.ts` mocks, as #11868 did. |
| `components/DictionarySettings.tsx`, `DictionarySortSettings.tsx` | Add a "Deal types" section (`customers.config.dictionaries.sections.dealTypes.{title,description}`) to both lists. |
| `components/detail/utils.ts` | Add a `createDictionarySelectLabels` case for `'deal_types'`. |
| `components/detail/ManageTagsDialog.tsx`, `EntityTagsDialog.tsx` | Exclude `isReservedTagCategoryKind(kind)` (imported from `lib/reservedTagCategoryKinds.ts` only) from custom categories. |
| `components/detail/DealForm.tsx` | `DealFormBaseValues.dealType?: string \| null`. Add `dealType` to `dealFormSchema`. Add a `dealType` custom field after `status` in `details`. Add `dealType` to the `embeddedInitialValues` allow-list **only through a conditional spread when the source object owns the key** (never the `?? ''` style used for other fields), so the hydration-safe rule can still see a missing key. The field's `onChange` also sets an internal `dealTypeTouched` form value that is never submitted. **Hydration-safe submit** (see UI contract). |
| `components/detail/create/dealFormTypes.ts` | Optional `dealType?: string` in `BaseValues`; `EMPTY_VALUES.dealType = ''`. |
| `components/detail/create/CreateDealForm.tsx` | Add `'dealType'` to `MORE_DETAILS_FIELDS`. Render `DealFormField` + `DealTypeField` in `DealMoreDetails` beside status. The payload sends the token or `null`. Update the hand-rolled mocks in the existing tests. |
| `components/detail/DealsSection.tsx` | `handleCreate` payload adds `dealType: base.dealType ?? null`, and `normalizeDeal` keeps it. All four hosts share this one adapter: people-v2, companies-v2, legacy people and legacy companies. |
| `backend/customers/deals/pipeline/components/QuickDealDialog.tsx` | The schema is **not** passthrough, so declare `dealType` in `formSchema`. Set `initialValues.dealType=''` and add a `dealType` custom field in the `more` group. The payload sends it only when non-empty. Update the `customers.deals.kanban.quickDeal.more` title in all five locales so its field list includes the deal type. |
| `backend/customers/deals/[id]/hooks/types.ts`, `ReadOnlyDealDetails.tsx` | `dealType?: string \| null`. `ReadOnlyDealDetails` loads `useCustomerDictionary('deal_types', scopeVersion, deal.organizationId)` itself, so read-only viewers see the localized label, or the raw token while loading, on error, or when no entry matches. |
| `backend/customers/deals/page.tsx` | `DealRow.dealType`. `DictionaryKey` includes `'deal_types'`, loaded alongside statuses and stages. Add a **default-visible** `dealType` column after Status, using `DictionaryValue` with a raw-token fallback. Its meta is `{ filterType: 'select', filterKey: 'deal_type', filterOptions, columnChooserGroup, filterGroup }`. `mapDeal` reads `item.deal_type`. `handleRefresh` invalidates `deal_types`. The Duplicate action passes `dealType`. |
| `backend/customers/deals/pipeline/page.tsx` | `dealTypeFilter: { mode: 'all' } \| { mode: 'tokens'; tokens: string[] } \| { mode: 'unspecified' }`. Thread it through `filterSignature` (the deal-type part is serialized as JSON, never comma-joined, so `["a,b"]` and `["a","b"]` get different React Query keys), the aggregate `queryKey` and params, `laneQueryKey` and lane params, load-more params and deps, reset, the chip, and Duplicate. Serialization is in Filter semantics. The chip is gated by the deals view the page already requires. |
| `lib/duplicateDeal.ts` | `DealDuplicateSource.dealType?: string \| null`, additive. Copy it when non-empty. |
| `ai-tools/deals-pack.ts` | `customers.list_deals` input `dealType: z.string().trim().min(1).max(150).optional().describe(…)`; the description says the value is an exact, case-sensitive stored deal-type token, usually a configured value, as returned in `dealType` by the list and get tools. It is forwarded as one scalar `dealType` query value; the AI tools do not expose `dealTypeEmpty` or tree filters. List and `get_deal` mappings add `dealType: … ?? null`. `customers.update_deal_stage` is unchanged. |
| `i18n/{en,de,es,pl,ko}.json` | All new keys, in code-point order. This includes `customers.dictionaries.defaults.deal_type.{new_business,upsell,cross_sell,renewal}`, every new `customers.deals.kanban.*` key, and the updated `quickDeal.more` title, in all five locales. |
| `UPGRADE_NOTES.md` | "CRM deal types (#7700)" covering:<br>• the migration (no query-index rebuild needed; see Store);<br>• running `customers.seed-deal-types` from each root organization (child runs are no-ops; children inherit);<br>• undoing a deal creation now emits deletion side effects, so cached lists and aggregates drop it (all deal creations, not only typed ones);<br>• the new optional fields and params, and the new contradiction code;<br>• the reserved stored kinds `deal_type` / `deal_types` and the collision procedure (extensions that wrote them through the command must move to their own kind);<br>• Settings → Deal types as the repair path for an organization promoted to root, and the all-tenant scope of `seed:defaults --module customers` (it restyles built-in entries), which is not a single-root repair;<br>• custom `deal-types` coexistence;<br>• rollback (keep the column; older versions ignore it). |

### Filter semantics (single source of truth)

**Names per surface**

| Surface | Name |
|---|---|
| Write and detail fields | `dealType` |
| List items and export columns | `deal_type` |
| Scalar query params (list, aggregate, pipeline) | `dealType` and `dealTypeEmpty` |
| AI tool input (`customers.list_deals`) | scalar `dealType` only |
| Advanced-filter tree field and `DataTable` `filterKey` | `deal_type` (snake_case, like `status` / `pipeline_stage`) |

**Token validation (one helper, `parseDealTypeFilterValues` in `lib/dealTypeConstants.ts`).** Shared by the list scalar params, the aggregate and the advanced-tree rules:
- input is a string or an array of strings; any other value shape → 400;
- more than 32 raw values (counted **before** dedupe) → 400;
- each value must be a string (else 400) and goes through `normalizeDealTypeToken`; a value over 150 characters or containing `U+0000` → 400;
- empties are dropped, then values are deduped exactly (case-sensitive), preserving first order;
- commas are literal.

**`dealTypeEmpty` is tri-state:**
- omitted: no constraint;
- `true`: `deal_type IS NULL`;
- `false`: `deal_type IS NOT NULL`.

`true` combined with tokens is contradictory and returns 400:
- on the list, through the existing `findDealListQueryContradiction` `{ error, code }` envelope, with the new code `deal_type_empty_with_tokens` (added to the union and the OpenAPI enum);
- on the aggregate, with its existing `{ error }` envelope.

`false` combined with tokens is the token predicate.

**Advanced tree rules on `deal_type`.** `buildDealListFilters` walks the tree (as it already does for `status` and `pipeline_stage`) and, for every `deal_type` rule:
- allows only `is`, `equals`, `is_not`, `not_equals`, `is_any_of`, `is_none_of`, `is_empty` and `is_not_empty`; any other operator → 400;
- handles the valueless `is_empty` and `is_not_empty` first, ignoring any `value`; validates the other operators' values with `parseDealTypeFilterValues`, where scalar operators need exactly one token after normalization and list operators at least one;
- reads a scalar operator's raw URL value as the literal token, before the shared deserializer would decode a value that starts with `[` or `{` as JSON, so a token such as `["renewal"]` or `{}` matches only itself; list operators keep the JSON-array encoding the filter builder sends. The deals list applies the same rule (`keepScalarDealTypeFilterValuesLiteral` in `lib/dealTypeConstants.ts`) when it hydrates a reloaded or bookmarked URL, in both the tree and the legacy flat format, so `[ "renewal" ]` is not re-encoded as `["renewal"]` and the list and export keep selecting the same deals;
- treats `equals` as `is` and `not_equals` as `is_not`;
- rewrites every negation (`is_not`, `not_equals`, `is_none_of`) into an `or` group of the original rule and `{ field: 'deal_type', operator: 'is_empty' }`, so untyped deals are **included**. Without that rewrite, SQL `!=` / `NOT IN` would drop the NULL rows. Two or more negations inside one AND group are first merged into a single `is_none_of` over the union of their tokens (each `or` doubles the query engine's DNF expansion, capped at 1,000 disjuncts). Nested AND groups, and single-child groups, are inlined into their AND parent before that merge, so negations placed in separate subgroups are merged too. The rewrite then runs once, at the root, instead of once per negation: a deal matches when it matches the tree as written, or when it is untyped and matches the tree with every negation read as true. Under an AND root, the children that contain a negation are replaced by one `or` of those children as written and an `is_empty` branch with the negations satisfied; under an OR root, one `is_empty` alternative is appended. So negations inside several ANDed OR groups add one branch in total, and seven such groups stay under the limit.

The `select` filter menu exposes `is`, `is_not`, `is_any_of`, `is_none_of` and `is_empty`; this slice does not change that menu.

**Lifting simple rules.** When no scalar `dealType` / `dealTypeEmpty` filter is present and the tree root is a single rule or an AND group, `buildDealListFilters` moves top-level non-negated `deal_type` rules out of the tree into base filters: `is` / `equals` / `is_any_of` → `{ $in }`, `is_empty` → `{ $eq: null }`, `is_not_empty` → `{ $ne: null }`. If nothing is left in the tree, the ID lookup below is skipped. The most common rollout query, "unspecified" over a tenant whose deals are all still untyped, therefore never enumerates IDs. Negations, and rules inside OR groups, keep the ID path.

**How remaining tree rules reach the query.** Remaining tree rules flow through the list route's existing path: `consumeAdvancedFilterState` → `mergeAdvancedFilterTree` → `findMatchingEntityIdsWithQueryEngine` → ID intersection (`api/deals/route.ts`, `api/utils.ts`). That helper always returns an array: it pages by 100 and throws an `[internal]` error after 1000 pages rather than returning a partial set, and an empty result intersects to "no rows". A failure therefore surfaces as an error, never as an unfiltered list or export. This path is pre-existing and shared by every tree field, including its ceiling of 100,000 matching IDs; this slice adds no new bound.

**Store.** `deal_type` is a base-table column. `HybridQueryEngine.query` (`packages/core/src/modules/query_index/lib/engine.ts`) routes only `cf:` and `l10n:` filters through the index document; base-column filters compile against `customer_deals` itself. So legacy `NULL` rows match `is_empty` and `dealTypeEmpty=true` without any reindex. The integration test proves it with a deal whose index row predates the field: it is created through the API, then its index document is left untouched while `deal_type` is set to `NULL` by direct SQL.

**Pipeline serialization**
- Mode `all` (and reset) omits both params.
- Mode `tokens` sends repeated `dealType`.
- Mode `unspecified` sends `dealTypeEmpty=true` and is mutually exclusive with tokens in the popover.
- "Has any type" (`dealTypeEmpty=false`) is API-only; the chip does not offer it.
- The popover offers the configured entries plus Unspecified, and prevents a selection beyond 32 tokens.
- Lane cards, load-more and the aggregate receive identical params, and the aggregate cache key includes them.

**UI filter options.** Both the list column filter and the pipeline chip offer the effective vocabulary's entries plus every distinct raw token present on the currently loaded rows or cards, the latter marked "not in list". So a visible retired token, case variant or descendant-only type is selectable, including in the all-organizations view, where only those raw tokens are offered. In the list, Unspecified is the select filter's existing `is empty` operator, not an option value, so a real token named `none` stays an ordinary option. In the pipeline chip, Unspecified is an exclusive option, and the chip loads its vocabulary from the current organization scope, the same one the cards are queried with, not from the chrome's organization picker. The list also offers every token used by the applied filter, so a retired token that an active `is none of` rule removed from the loaded rows stays selectable and can be removed from the rule. A token that appears on no loaded row and in no active rule is filterable through the API only.

### Command rules (`commands/deals.ts`)

| Path | Rule |
|---|---|
| `DealSnapshot` / `loadDealSnapshot` | `dealType?: string \| null`; snapshot `deal.dealType ?? null`. |
| Create execute / redo rebuild | `dealType: parsed.dealType ?? null` / `after.deal.dealType ?? null`. |
| Update execute (existing `runCrudCommandWrite` phase) | `if (parsed.dealType !== undefined) record.dealType = parsed.dealType ?? null`. |
| Update undo, in place | `if (before.deal.dealType !== undefined) deal.dealType = before.deal.dealType ?? null`. A pre-feature snapshot preserves the current value. |
| Update and delete undo rebuilds | `dealType: snapshot.dealType ?? null`. |
| Create undo | Add the post-commit deletion side effects (see matrix). |

**Classification-only guarantee (precise).** A `PUT { id, dealType }` changes `deal_type` and `updated_at` only, emits no won/lost or closure event, and leaves status, closure fields, value and pipeline assignment unchanged. The stored stage label is also unchanged whenever it is populated. For a legacy deal whose `pipeline_stage_id` is set but whose `pipeline_stage` label is `NULL`, the existing update command backfills the label on **any** update (it does so for a title-only save today); that pre-existing repair is not changed by this slice.

**Pre-existing deal-command behavior that this slice deliberately does not change** (council F-12/F-13/F-14). These apply identically to every existing deal field, and changing them would alter the shared deal command contract outside this slice's scope:
- **Snapshots for the command log** are captured by the existing `prepare` / `captureAfter` / `buildLog` forks. `dealType` is captured exactly as `source`/`status` are.
- **Optimistic locking** stays the existing header-based check. The sequential stale-header 409 is tested for a type edit.
- **Legacy stage-label backfill and the detail form's full-field submit** behave as they do for a title-only save today.

These are recorded under Risks / follow-ups.

## 📝 Data Models

| Owner | Property / column | Definition |
|---|---|---|
| `CustomerDeal` / `customer_deals` | `dealType` / `deal_type` | Nullable `text`, default `NULL`. Bounded at 150 characters and NUL-free at the API and command boundary. Not encrypted: it is a bounded business classification. |
| `customer_deals` index | `customer_deals_type_idx` | `(tenant_id, organization_id, deal_type, id) WHERE deleted_at IS NULL`. |
| `CustomerDictionaryEntry` | `kind='deal_type'` | Defaults seeded once per root organization (see above); descendants inherit. |
| `CustomerDictionaryKindSetting` | `kind='deal_type'` | Marker: `selectionMode 'single'`, `visibleInTags false`. |

### Migration and Backward Compatibility

**Generator-first.** Update the entity, then run `yarn db:generate` and keep only the customers `deal_type` column and its snapshot. If the generator cannot run in the worker sandbox, author the scoped SQL under the `packages/core/AGENTS.md` exception, update `.snapshot-open-mercato.json` to match the decorators, and prove it with a `yarn db:generate` no-op probe during validation. The migration body:
- `alter table "customer_deals" add column if not exists "deal_type" text null;`
- then `drop index concurrently if exists "customer_deals_type_idx";`
- then `create index concurrently "customer_deals_type_idx" on "customer_deals" ("tenant_id", "organization_id", "deal_type", "id") where "deleted_at" is null;`

Dropping first means a retry replaces an INVALID stub left by an interrupted build. This mirrors `Migration20261204120000_customers.ts`. The migration has `isTransactional() => false`.

**Rollback preserves data.** `down()` only drops the index (`drop index concurrently if exists`). The column is retained by design, per the umbrella rule "do not drop columns after writes". The supported rollback is an application rollback with the additive column kept, and older versions ignore it.

**Migration tests:**
- A unit test of statement order and `isTransactional`.
- A PostgreSQL integration test mirroring `Migration20261204120000_customers.integration.test.ts`: run `up`, then `up` again with an INVALID stub recovered, then `down`. Assert that the column and a classified value survive, and that the index is valid or absent as appropriate.

**Additive contracts.**
- Request fields are optional; response fields are additive.
- The `DealListQueryContradiction` union and the contradiction `code` enum gain one value (additive).
- Exported TS shapes gain only optional properties (`DealFormBaseValues`, `BaseValues`, `DealDuplicateSource`, `DealDetailPayload.deal`).
- No endpoint, event, ACL feature, DI key, injection spot, form group ID or component ID changes.

**Rebase vs #11868.** Mechanical conflicts are expected in `context.ts`, `[kind]/route.ts`, `lib/dictionaries.ts`, `lib/dictionaryDefaults.ts`, `DictionarySettings.tsx`, the tag dialogs, `upgrades.ts`, `setup.ts`, the snapshot, i18n and `UPGRADE_NOTES.md`. The reserved-kind helper has exactly one owner, `lib/reservedTagCategoryKinds.ts`:
- If this slice lands first, #11868 adds its two kinds to `RESERVED_TAG_CATEGORY_KINDS` and drops its own copy.
- If #11868 lands first, this slice moves #11868's kinds into the owner file and turns both of `companyRelationshipTypeConstants.ts`'s reserved-kind exports, `RESERVED_TAG_CATEGORY_KINDS` and `isReservedTagCategoryKind`, into re-exports of it, so those already-published imports keep working.
- A unit test enumerates every reserved kind and asserts that the tag dialogs import the helper from the owner file.

## 📝 API Contracts

| Route / tool | Additive contract |
|---|---|
| `POST /api/customers/deals` | Optional `dealType: string \| null` (or `deal_type`, aliased). Absent, empty or whitespace stores `null`. Over 150 characters or containing NUL → 400 with `fieldErrors.dealType`. |
| `PUT /api/customers/deals` | Optional `dealType`: omitted preserves; `null`, empty or whitespace clears. The existing optional version header still produces 409 when stale. |
| `GET /api/customers/deals` | Items gain `deal_type`. Query params `dealType` and `dealTypeEmpty`, and advanced-tree `deal_type` rules, follow Filter semantics. Filtering applies before pagination, count and the **current-view** export. The full export ignores UI filters by existing design. New 400 code `deal_type_empty_with_tokens`. |
| `GET /api/customers/deals/{id}` | Adds `deal.dealType`. |
| `GET /api/customers/deals/aggregate` | Same filter semantics, included in the aggregate cache key. Keeps the existing `{ error }` 400 envelope. |
| `/api/customers/dictionaries/deal_types` (+ `/{id}`) | Existing generic GET/POST/PATCH/DELETE and sort settings now cover the built-in kind. GET is chain-scoped (selected organization plus ancestors). Read access: people, companies or deals view, or `settings.manage`. Write access: `customers.settings.manage`. |
| `customers.list_deals` | New optional scalar `dealType` input; items gain `dealType`. ID, features and policy are unchanged. |
| `customers.get_deal` | Output gains `dealType`. |

Scope always comes from auth. A missing feature returns 403; an out-of-scope record returns 404; a stale version returns 409.

## 📝 UI/UX Contract

### `DealTypeField`

- **Props:** `{ id?, value, onChange(next: string | null), organizationId?, mode: 'create' | 'edit', disabled?, ariaLabelledBy? }`.
- **Options:** loaded with `useCustomerDictionary('deal_types', scopeVersion, organizationId)`.
- **Value encoding:** DS `Select` values are encoded disjointly and only inside the component. Unspecified is `none`; every business token is `token:<value>`. The prefix is display-only: `onChange` always receives the decoded token (or `null`), so validation and payloads only ever see the raw token, and a 150-character token round-trips. A stored token equal to `none` cannot collide with the clear option.
- **Option order:** Unspecified, then the dictionary options. When the current value matches no entry `value` exactly, a retained option comes first, showing the raw token marked "not in list".
- **Option list width:** as wide as the trigger and never wider than the available viewport. A long retained token truncates, with the full token in its tooltip, while the "not in list" suffix and the selected check stay visible.
- **Selection:** always writes `entry.value`, never the label or normalized value.
- **States:**
  - **Loading:** disabled, with a spinner.
  - **Organization required:** shown when the GET answers `CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE`, as on an all-organizations selection. The field is disabled and shows a translated "Select an organization to choose a deal type" hint, mirroring the #11868 field. No retry button.
  - **Load error:** keeps the current value, shows an inline translated error and a Retry button (`refetch`), and calls `reportTelemetryError(err, { module: 'customers', code: 'customers.deal_type_lookup_failed' })` from `@open-mercato/shared/lib/telemetry/runtime`.
- **Scope changes:** in `create` mode, a change of `organizationId` or `scopeVersion` resets the draft selection to `null` and ignores late responses from the old scope. In `edit` mode, options are bound to the deal's own `organizationId`.
- **Placement:**
  - `DealForm`: after Status. Used for detail edit, with the deal's organization, and in the embedded `DealDialog` create used by the four `DealsSection` hosts.
  - `CreateDealForm`: the "More details" group.
  - `QuickDealDialog`: the "More" group.

### Hydration-safe submit (`DealForm`)

- **Create mode** always sends the token or `null`.
- **Edit mode** includes `dealType` when either:
  - the form's `initialValues` object has an own `dealType` key (the detail API always returns it, so detail edits always send it); or
  - the internal `dealTypeTouched` value is set, meaning the user interacted with the field, including choosing Unspecified.
- Otherwise `dealType` is omitted, so a projection lacking the key, saved without touching the field, preserves the stored value. A deliberate Unspecified on such a projection sends `null`.

### Deals list
The column is visible by default, after Status, and can be hidden from the column chooser. Labels come from the selected organization's effective vocabulary, matched exactly on `entry.value`; other tokens render raw. The column filter emits an advanced-tree rule on field `deal_type` (the same path the `status` column uses) and never emits the scalar params. Its options follow UI filter options.

### Pipeline
- A "Deal type" chip popover with All, the configured entries plus raw tokens on loaded cards, and an exclusive Unspecified option. It reuses the popover structure of `StatusFilterPopover.tsx` but uses DS radius tokens (`rounded-xl`), not that file's `rounded-2xl`.
- The popover is capped at the available viewport width, with an 8px collision margin, so Close and Apply stay on-screen on a 320px phone.
- Cmd/Ctrl+Enter applies; Escape cancels.
- Reset clears the chip.
- Chips stay on one scrollable row (`TC-CRM-KANBAN-FILTER-ROW-001`).

### Settings
- A "Deal types" section in dictionary settings and in sort settings.
- Tag dialogs never list the reserved kinds.

### General rules
- DS tokens only; translations in all five locales.
- Guarded mutation paths are unchanged.
- The detail save keeps the version header through `useDealFormHandlers`.

### Client boundaries
- No new root `'use client'` and no new dependency.
- `DealTypeField` and `DealTypeFilterPopover` are leaves.
- `lib/dealTypeConstants.ts` and `lib/reservedTagCategoryKinds.ts` are dependency-free.
- The two oversized roots get only state threading.

## 📝 Edge Cases & Failure Scenarios

- **Removing or relabeling an entry:** never rewrites deals; unknown tokens render raw.
- **Case variants:** `Upsell` written through the API does not match the `upsell` entry; it renders raw and filters only by its exact token.
- **Type-only `PUT { id, dealType }` on a closed deal:** see the classification-only guarantee.
- **Stale write:** a stale detail edit or Kanban card write returns 409.
- **Options failure:** keeps the saved type and offers a retry.
- **All-organizations selection:** the field shows the organization-required state; the list column renders raw tokens, and the filters offer the tokens on loaded rows plus Unspecified.
- **Type defined only in a descendant organization:** renders raw in an ancestor's view, and is selectable in the filters once a row carrying it is loaded.
- **Organization promoted to root after a child run:** repaired in Settings → Deal types at that organization.
- **Unresolvable scope organization:** the seeder throws; nothing is written and no completion is recorded.
- **Undoing a deal creation:** removes it from cached filtered lists and aggregates.
- **Upgrade re-run:** the runner answers `already_completed` without calling the seeder. A run from a child organization is a no-op (`'skipped'`).
- **Malformed tree rule:** 400, never an unfiltered list or export.

## 📝 Risks & Impact Review

| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| Field lost on one of three form models or an allow-list | Medium | Call-site matrix; per-form payload tests, including the hydration-safe omission; the coverage map below assigns every host adapter to a test. | Out-of-tree clients must opt in. |
| Kanban cards and lane totals disagree | High | One validation helper; identical params; aggregate cache key; `IN` placeholders; parity tests for one token, two tokens, a literal comma and Unspecified. | Pre-existing: with **Stuck** also active across several organizations, the aggregate's `isStuck` branch uses only the first organization (follow-up; the aggregate cache is bypassed for `isStuck`). |
| Seeder writes outside its authority, shadows the root, or reseeds tenant data | High | Seeds only when the scope organization is a root, and writes only there; a marker or entries at the root stop seeding; per-organization seed lock on the caller's transaction; `ON CONFLICT DO NOTHING` for entries and the marker; collision procedure and fixtures. | Administrator-write and kind-setting races, documented above. A child-only operator gets no defaults until a root run, and can add entries manually. |
| Create undo now emits deletion side effects for every deal | Low | Mirrors the delete command; cached lists and aggregates stop showing undone creations; noted in `UPGRADE_NOTES.md`. | — |
| Descendant-only types and all-organizations views lack labels | Low | Raw-token rendering; tokens on loaded rows are filterable; documented. | Tokens on no loaded row are filterable through the API only (follow-up: a free-text exact-token filter). |
| Tree-only filters over very large result sets | Medium | Simple top-level rules are lifted into base filters, so the rollout "unspecified" query never enumerates IDs. | Negations and OR groups keep the pre-existing 100,000-ID ceiling shared by every tree field. |
| Value rename orphans historical tokens | Low | Retained-unknown rendering, same as `source`/`status`; loaded raw tokens are filter options. | Tokens on no loaded row are filterable through the API only. |
| Pre-existing deal-command log, lock, stage-backfill and full-field-submit behavior | Medium | Unchanged and applied uniformly to all fields; sequential 409 and type-only API tests. | Follow-ups: a command-log after-state captured inside the write transaction; an atomic version predicate; a detail form that submits only changed fields (today any detail save, such as a title-only edit, resubmits status and pipeline fields, which on a closed deal without a stage ID can assign a stage). |
| Timeline and map views not type-filterable | Low | Documented (DT8). | Follow-up slice. |
| Merge conflicts with #11868 | Low | Mirrored structure and a single owner for reserved kinds. | Mechanical rebase. |

## 🧪 Integration and Test Coverage

### Unit tests (jest, `packages/core`)

- **Validators:** an omitted key stays omitted on POST and PUT; null, empty and whitespace normalize to null; 150 characters accepted and 151 rejected; NUL rejected; case preserved; a snake_case `deal_type` key is aliased onto `dealType` by `parseScopedCommandInput`.
- **Commands:** create, update and delete with undo and redo, including pre-feature snapshots (in place and rebuild); create undo emits deletion side effects; a type-only update on a won deal with a populated stage label leaves the other fields and events unchanged.
- **Deals route:**
  - `parseDealTypeFilterValues`: repeated values, literal comma, duplicates, 32 vs 33 raw values, 150 vs 151 characters, NUL, non-string values;
  - the effective query: `buildQueryParams` turns `?dealType=a&dealType=b` into an array and keeps `a,b` as one token; an interceptor-style rewrite of `query.dealType` is what gets filtered; the contradiction 400 carries `code: 'deal_type_empty_with_tokens'` and the messages record covers it;
  - pinned filter shapes for tokens, `dealTypeEmpty=true` and `false`;
  - the `dealTypeEmpty` tri-state and the contradiction code (including the OpenAPI enum);
  - tree rules: allowed and rejected operators, `equals`/`not_equals` aliasing, valueless `is_empty` with `value: null`, the NULL-inclusion rewrite for all three negations, malformed values in a nested group;
  - lifting: a single `is_empty` rule and a top-level AND group are lifted and the ID lookup is not called; a scalar `dealType` present, a negation, or an OR group keeps the tree path;
  - the `afterList` default.
- **Aggregate:** `?dealType=a,b` stays the single token `a,b`; 33 raw values (even identical ones) return 400; `IN` placeholders, `IS NULL`, cache-key boundaries for `["a,b"]` vs `["a","b"]`, and the 400 envelope.
- **Detail route:** `view=lite`.
- **Vocabulary (`lib/dealTypes`):**
  - seeded, adopted and present outcomes at a root, and `'skipped'` with no writes for a child;
  - a missing, deleted or other-tenant organization throws, and no entry, marker or cache invalidation happens;
  - an administrator row with the same value as a default keeps its colour and icon after seeding;
  - an organization promoted to root is seeded when `seedDefaults` runs for it;
  - the lock statement runs first, the seeder throws outside a transaction, and every query runs on the passed `em`;
  - the chain is nearest-first at depth 2 (parent before root), so a parent entry beats a root entry of the same value;
  - a pre-existing `deal_type` kind setting at the root makes the marker insert a no-op;
  - an empty configured vocabulary (marker, no entries) is preserved;
  - entries of `deal_type` and `deal_types` created at the root through the registered `customers.dictionaryEntries.create` command, and kind settings created through the kind-settings route handler, are adopted or ignored as the collision procedure says, with no row modified;
  - a pre-inserted same-value entry produces no exception and no duplicate;
  - invalidation targets the root's tag, and a child's cached GET is dropped by it: the test asserts that the tag set the GET writes for a two-level chain contains the tag the invalidation removes.
- **Dictionary GET (`[kind]` route):** chain scoping for `deal_type` through the shared resolver, local-first then nearest-ancestor dedupe, a sibling's entries excluded, `activity_type` unchanged. Statement counts are asserted as a delta against the same request for an unchanged kind: a cold `deal_type` read adds one organization lookup and keeps one entries query; a warm read issues no entries query. The settings lookup and localization overlay run on both paths for every kind and are not part of the delta. The measured numbers go into the final report.
- **Setup:** `seedDefaults` yields exactly four `deal_type` entries and one marker.
- **Upgrade action:** delegates to the seeder with the runner's `em` and organization, registers invalidation through `deferAfterCommit` only for `'seeded'` or `'adopted'`, and appears in the catalog characterization.
- **Reserved kinds:** the enumerated set; tag dialogs import from the owner file and exclude both spellings.
- **`DealTypeField`:** Unspecified maps to null; a stored token equal to `none` round-trips; a 150-character token round-trips undecorated; retained unknown; exact-case label lookup (`Upsell` vs `upsell`); organization required; error with retry and `reportTelemetryError`; a long retained token keeps its "not in list" suffix inside a viewport-bounded list; reset on an organization switch in create mode, ignoring a late response.
- **Form payloads:** `DealForm` (edit mode with `initialValues` lacking `dealType`: only the title changed omits `dealType`, while a deliberate Unspecified sends `null`; the touched flag is never submitted; the embedded allow-list keeps a missing key missing), `CreateDealForm`, `QuickDealDialog` and `DealsSection`.
- **Pipeline:** the filter signature differs for `["a,b"]` and `["a","b"]`; `DealTypeFilterPopover` keyboard handling, the 32-token cap, and the viewport-bounded popover width; the chip's dictionary requests carry no organization override after a scope change.
- **Read-only detail:** `ReadOnlyDealDetails` loads the deal-type dictionary for the deal's organization and renders the label, or the raw token while loading, on error or without a match.
- **Filter options:** the list column and the pipeline popover offer vocabulary entries plus distinct raw tokens from loaded rows or cards; with the dictionary answering organization-required, only the raw tokens (and Unspecified) remain. After a reload, the list also offers the applied rule's retired tokens and sends a JSON-looking scalar token unchanged.
- **URL hydration and writes:** `dealsListHref` keeps scalar deal-type values literal in tree and legacy URLs across two reloads; the deals route inlines nested AND groups (ten single-rule exclusion groups pass the real `normalizeFilters`), keeps seven ANDed `(deal type is not Tᵢ OR title is Xᵢ)` groups within the branch limit, and selects exactly the deals an untyped-inclusive reading of four mixed trees selects; `isAllOrganizationsScope` treats a feature-narrowed scope as all organizations and a rejected selection as not; the dictionary routes reject deal-type POST, PATCH and DELETE for all organizations before any guard or command, and the sort-mode route rejects a deal-type sort change there while saving other kinds; Settings stays read-only until its first read succeeds and after a failed read; the sort settings disable the deal-types selector without an organization and send only the changed kind; a deal-type case-only rename is saved and keeps an untouched label, a renamed token still becomes the label when none is sent, a case-only change of a status is a no-op, and an identical value is a no-op; every default icon renders.
- **Other:** `duplicateDeal`; AI deals-pack (scalar forward with a literal comma, the `.describe()` text, mappings, the stage tool never sends `dealType`); the migration unit test; `dictionaryLabels` locale coverage.

### API integration: `__integration__/TC-CRM-7700-deal-types.spec.ts`

Self-contained fixtures, cleaned up in `finally`. The integration environment enables the CRUD cache (`ENABLE_CRUD_API_CACHE=true`, `packages/cli/src/lib/testing/integration.ts`). Cache hits are proven with the TC-CRM-5785 technique: warm a read, change the row by direct SQL (`withClient`), and assert the next eligible read still returns the warmed value before testing invalidation. Cache-specific requests never use `search` or `isStuck`, which bypass the cache.

- **Writes and reads:**
  - POST with a type, with null, and omitted.
  - PUT that sets, preserves on omission and clears; a PUT sending `deal_type` (snake_case) sets it.
  - An unknown token and a 150-character token round-trip; 151 characters returns 400.
  - Detail includes `dealType`.
  - A type-only PUT on a closed deal with a populated stage label changes nothing else (status, closure fields, stage, value, events).
- **Filters:**
  - `dealType` with repeated values and a literal comma; a mixed-case token matches only its exact case.
  - The 33-value 400.
  - `dealTypeEmpty` true and false, and the contradiction 400 with its code.
  - Advanced-tree `is_none_of ['upsell']` on rows whose index documents predate the field: an untyped deal and a `renewal` deal are present, an `upsell` deal is absent; an `is` rule matching nothing returns zero rows, not the full list; a column-filter tree rule changes `total`; a malformed tree rule returns 400 on both the list and the current-view export.
  - A legacy NULL row matches `dealTypeEmpty=true` and the lifted `is_empty` across two pages of `pageSize=2`. The fixture sets `deal_type` to `NULL` by SQL and first asserts that the deal's `entity_indexes` document has no `deal_type` key (removing it by SQL if present), so the test proves base-table evaluation.
- **Parity:** aggregate lane totals equal the filtered list counts for one token, two tokens, a literal comma and Unspecified, after a proven cache hit.
- **Export:** the current-view export carries `deal_type` and applies the filter.
- **Isolation (two tenants and two sibling organizations, each with distinguishable vocabulary entries and typed deals with distinct amounts):**
  - scoped list, count and aggregate (re-queried after warming the other scope's cache), export rows, and detail 404 across scope;
  - the dictionary GET as a deals-only reader: with no explicit organization, with an allowed explicit `organizationId`, and with a disallowed one, before and after warming the other scope. Permitted ancestor entries appear, and every sibling or other-tenant entry is absent. For the disallowed `organizationId` the test asserts the outcome, not the mechanism: whether the route answers 403 or falls back to the caller's own selection, no entry of the disallowed organization is returned.
  - with all organizations selected: the deal-type GET, POST, PATCH and DELETE and a deal-type sort-mode PATCH each answer `CUSTOMER_DICTIONARY_ORGANIZATION_REQUIRED_CODE`, the home organization's entries are unchanged afterwards, an explicit allowed `organizationId` still reads, and statuses still read.
  - with all organizations selected by a manager whose roles grant deals reading tenant-wide but settings management only in the home organization (the dispatcher narrows that request to the home organization): the same five requests answer the code; with the home organization selected the same user reads, creates an entry and saves the sort mode there.
- **Locking and undo:**
  - A stale version header returns 409.
  - Undo of a type update restores the value.
  - Undo of a typed creation removes it from the warmed filtered list and aggregate; redo restores a single deal.
- **Dictionary administration:**
  - A deals-only user can GET `deal_types`; POST without `settings.manage` returns 403.
  - As an administrator, create a custom type, patch its label and its value, save the sort mode, delete it; fresh GETs reflect each step, and an existing deal keeps its token.
  - A case-only rename of a deal type (`retail` → `RETAIL`) saves the new spelling and keeps its label; the same change on a status entry leaves it unchanged.
  - Write authority: a settings administrator scoped to a child organization cannot PATCH or DELETE an entry inherited from the root, or a sibling's entry (both fail, and a fresh owner-scoped read shows the rows unchanged); the same administrator can PATCH an entry of their own organization.
- **Upgrade action** (skipped with a reason unless `UPGRADE_ACTIONS_ENABLED` is true and the `upgrade_actions` module is enabled, following `configs/__integration__/TC-CONF-006.spec.ts`; every case runs on fixture organizations created in the test, and `finally` deletes their `upgrade_action_runs` rows, dictionary entries, kind settings and organizations):
  - **Seed and rerun:** on a new root organization the first run answers `completed` and the four defaults plus the marker exist; a second run answers `already_completed`.
  - **Emptied vocabulary stays empty:** delete every entry through the API, delete the ledger row by SQL, run again: `completed`, and the vocabulary is still empty because the marker remains.
  - **Inheritance:** a child of that root GETs the root's defaults, creates a typed deal and filters by it; running the action with the child selected answers `completed` and writes no entry or kind setting at the child.
  - **Coexistence:** on a second new root, a pre-existing custom `deal-types` dictionary with an entry assigned as a tag, plus a `deal_types` kind setting, stay readable, editable, tag-visible and assigned after the run; the four native defaults are seeded separately; the `deal_types` setting is unmodified and absent from the tag-category list.
  - **Collision:** on a third new root with a pre-existing `deal_type` kind setting (created over HTTP), the run seeds nothing (the setting is the marker), the setting is unmodified, and it is absent from the tag-category list.
- The validation phase runs this suite with `UPGRADE_ACTIONS_ENABLED=true` so the upgrade cases execute.

### UI integration: `__integration__/TC-CRM-7700-deal-types-ui.spec.ts`

Reuse the hydration-error watcher from `TC-CRM-7700-creator-provenance-ui.spec.ts`.

**Coverage map: every host adapter and its test**

| Entry point | Adapter | Coverage |
|---|---|---|
| Standalone create page | `CreateDealForm` | Browser: set a type, then read the created deal by API. |
| People-v2, companies-v2, legacy people and legacy companies embedded create | one shared `DealsSection` → `DealDialog` → `DealForm` adapter | Browser: the companies-v2 host (one case covers the shared adapter); unit: `DealsSection` payload. |
| Kanban quick create | `QuickDealDialog` | Browser: set a type, read the created deal by API. |
| Detail edit | `DealForm` edit mode | Browser: change and clear the type; an unknown token stays after saving another field. |
| Deals list Duplicate | `page.tsx` → `duplicateDeal` | Browser: duplicate a typed deal, read the new deal by API. |
| Pipeline card Duplicate | `pipeline/page.tsx` → `duplicateDeal` | Browser: duplicate a typed card, read the new deal by API. |
| Read-only detail | `ReadOnlyDealDetails` | Browser: a deals-view-only user sees the label; unit: raw-token fallback. |
| List column and filter | `page.tsx` | Browser: the column is visible and its filter changes the rows. |
| Pipeline chip | `DealTypeFilterPopover` | Browser: the chip filter keeps lane totals matching the cards. |
| Settings | `DictionarySettings` | Browser: the "Deal types" section administers entries. |

Regressions to run: `TC-CRM-KANBAN-FILTER-ROW-001`, `TC-CRM-5785`, `TC-CRM-9450`, `TC-UNDO-001-deals`.

### Gate and performance evidence (umbrella budgets)

- `yarn generate`, the configured validation gate, `yarn check:client-boundaries` (if configured), DS and i18n checks, and the integration suites.
- A route bundle comparison from `yarn build:app` output, before and after, with at most 10 KiB gzip growth per touched route and no new shared dependency chunk. Routes: deals list, pipeline, deal detail, deal create, people-v2 detail, companies-v2 detail, and the customers configuration page.
- Zero hydration errors, asserted in the UI integration test.
- **Dev-RSS exception (recorded for reviewer approval).** The umbrella's 5% steady-state dev-RSS measurement is replaced for this slice, because it adds no server module, worker, subscriber, queue or dependency (same rationale as #11868); its only new request-path work is the chain-scoped dictionary GET. Replacement criteria: the statement-count assertions above for the cold and warm dictionary GET, plus the bundle comparison. The final report flags this exception for the human reviewer.

## Final Compliance Report — 2026-12-07

Checked against the root, core, customers, ui, shared and AI-assistant guides, the `BACKWARD_COMPATIBILITY.md` surfaces, the umbrella, the #11868 precedent and current code at `e9c0f652d2`:
- additive schema with a safe concurrent index and a data-preserving rollback;
- no new route, ACL feature or event; one additive error code;
- commands with undo and redo, including create-undo invalidation;
- chain-scoped vocabulary reads, root-only seeding under a per-organization seed lock on the caller's transaction, and unchanged administrator commands;
- an explicit collision and ownership procedure;
- one filter validation helper shared by the list, tree rules, aggregate and pipeline, with NULL-inclusive negation;
- one shared UI leaf across all three form models, with hydration-safe submits;
- DS and i18n in all five locales;
- self-contained integration tests, including two-tenant isolation of deals and of the dictionary GET;
- an `UPGRADE_NOTES.md` entry;
- bundle evidence and a recorded dev-RSS exception.

Verdict: ready for implementation. Implemented 2026-12-07; the validation evidence is in the Changelog.

## Changelog

- 2026-10-22: Initial autonomous draft.
- 2026-12-07: Implemented on `feat/7700-crm-deal-types` in three worker packets (data and vocabulary, commands and APIs, UI), validated with a local gate runner:
  - **Gate:** passed `build:packages`, `generate`, `i18n:check-sync`, `i18n:check-usage`, `typecheck`, `build:app` and `lint:ds`. `yarn test` failed only in `docs`, on the pre-existing docusaurus cache error that occurs when the checkout path contains a space. Core jest and the customers suites passed after two follow-up fixes: the list item `deal_type` became optional, and the popover got an explicit sort comparator.
  - **Migrations:** the `db:generate` probe found no customers drift.
  - **Integration:** the API spec ran 12 passed and 4 skipped; the `DT-08` upgrade cases need the optional `upgrade_actions` package, which `apps/mercato` does not enable, and are covered by jest. The UI spec and its regression neighbours ran 18 of 18 passed. The 38-spec customers deal, pipeline and dictionary regression passed 86 of 87 tests. The exception was `TC-CRM-8552` (Close deal, Won), which failed intermittently: the test pressed Escape while the won dialog was still mounting during the post-close reload. The test now waits for focus inside the dialog before pressing Escape once; the final council replaced an earlier retry loop with this wait.
  - **Caches:** list and detail cache keys were partitioned (`deal-type-v1` scope, `customers:deal:detail:v2`) so pre-upgrade cached payloads without `deal_type` are not served.
  - **Bundle:** total client JS gzip fell by 55.6 KB; the new code sits in route chunks only, with the Kanban chunk about 2 KB gzip larger.
  - **Dev-RSS:** the exception stands as recorded.
- 2026-12-07: Final implementation council (fresh Opus, GPT-6.2 Astra, DeepSeek V4 Flash) reconciled. The diff was split into server and UI halves; DeepSeek needed the server half split further because of output limits. Opus approved with no findings.
  - **Fixed:**
    - `dealType` in the detail response schema is optional.
    - A `deal_type` rule hidden behind a repeated `filter[...][field]` key is counted, so an invalid rule fails with `400` instead of being dropped.
    - The list `400` OpenAPI schema also covers the code-less invalid-filter error.
    - A `dealType` write error keeps every invalid field in `fieldErrors`.
    - The Kanban popover keeps applied tokens selectable even when they are neither in the dictionary nor on a loaded card.
    - UI fixture cleanup collects failures instead of stopping at the first one.
    - `TC-CRM-8552` waits for focus inside the won dialog before pressing Escape once, instead of retrying Escape.
    - `UPGRADE_NOTES.md` names the optional `upgrade_actions` module prerequisite and the `seed:defaults` alternative.
  - **Rejected, with reasons:**
    - *Upgrade invalidation without `deferAfterCommit`:* the only runner always supplies it, and invalidating before commit would race. This matches #11868.
    - *Skipped upgrade integration cases:* these need the optional module, as `TC-CONF-010` does; jest covers them.
    - *Seed race test mocks the conflict:* the guarantee is the unique index plus `ON CONFLICT DO NOTHING`.
    - *Tag coexistence test:* the real dialogs are covered by `tagDialogs.reservedKinds.test.tsx`.
    - *List filter over 32 values:* this needs more than 32 configured types and fails closed with a translated `400`. A selection cap belongs in the shared filter.
    - *Load-more tokens:* false positive, because the lane memo already merges appended cards.
    - *Setup nested transaction:* `withAtomicFlush` joins an ambient transaction on the same EntityManager.
    - *Seeder normalization:* identical `trim().toLowerCase()`.
    - *Warm-GET organization read, child completion on promotion, #11868 kind-ownership rebase:* documented by design.
    - *Locale refresh, failed-read labeling, the label-equals-Unspecified collision, per-route bundle figures:* minor, consistent with sibling dictionaries.
    - *Red `yarn test` gate:* only `docs` fails locally, because of a docusaurus 3.9.2/3.10.2 split in `apps/docs/node_modules` that also exists on the main checkout. CI runs the full suite.
- 2026-12-07: PR review and UI QA round reconciled. Two fresh GPT-6.2 Astra subagents ran `om-auto-review-pr` and `om-auto-qa-pr` on #11906.
  - **Review fixes:**
    - `DealTypeField` reports lookup failures through `reportTelemetryError`; the client telemetry guard had failed CI.
    - All-organizations reads of the deal-type dictionary answer organization-required, and Settings turns read-only with a hint.
    - Scalar advanced-filter tokens stay literal (`["renewal"]`, `{}`), and ANDed exclusions merge into one untyped-inclusive branch.
    - The deal form stays clean after a type is changed and restored.
    - Settings dictionary and sort-mode edits invalidate cached pickers.
    - The deals list reports unexpected dictionary failures.
    - The upgrade integration cases probe the server instead of the runner environment.
    - `UPGRADE_NOTES.md` no longer recommends `seed:defaults` as a single-root repair.
  - **QA fixes:**
    - The pipeline popover is capped at the available viewport width. At 320px it measured 291px, with Close, Cancel and Apply on-screen.
    - The detail picker's list matches the trigger width and never exceeds the viewport. At 360px, with a 150-character retired token, it measured 294px instead of 1,259px; the suffix and the check stayed visible.
  - **Regression caught during verification:** the first all-organizations check (`!scope.selectedId`) also matched a restricted reader whose requested `organizationId` was rejected, so DT-05 got `400` instead of the fallback vocabulary. The check now requires both no selected organization and no organization filter. A context unit test covers all three scope shapes.
  - **Integration:** with `upgrade_actions` enabled in a local build (not committed) and `UPGRADE_ACTIONS_ENABLED=true`, the API and UI specs ran 28 of 28 passed, none skipped, including DT-08 and DT-09.
  - **Statement counts:**
    - **Method:** `log_statement = 'all'` on the ephemeral database, as `admin`, for `GET /api/customers/dictionaries/<kind>?locale=en`.
    - **Totals:** statuses warm 15, deal types cold 17, deal types warm 16. Every total includes the same auth, encryption-map, scope and settings statements.
    - **Delta:** deal types adds one `organizations` chain lookup on both reads. The entries query runs once on the cold read and not on the warm read, as for statuses.
    - **Statuses cold:** measured 24, because it was the first request after login and also loaded the RBAC cache. Without those statements it equals the deal-types cold read minus the chain lookup.
- 2026-12-08: Second PR review and UI QA round reconciled. Fresh GPT-6.2 Astra subagents re-ran `om-auto-review-pr` and `om-auto-qa-pr` on `3003c52d3a`.
  - **QA:** 17 of 17 scenarios passed, the three earlier QA defects were confirmed fixed, and no new defects were found.
  - **Review:** eight of the ten earlier findings were resolved. Two were incomplete and three were new; all five are fixed:
    - **Literal tokens on reload:** the list's URL hydration now keeps scalar deal-type values literal, in the tree and legacy formats.
    - **Nested exclusions:** nested AND groups are inlined before exclusions merge, so ten single-rule exclusion groups no longer expand to 1,024 branches.
    - **All-organizations writes:** deal-type POST, PATCH and DELETE answer organization-required instead of writing to the home organization; Settings stays read-only until the scope loads and closes a stale dialog.
    - **Case-only rename:** the update command saves a change of letter case for every dictionary kind; the role-type in-use check still runs first.
    - **Reloaded exclusions:** the list filter offers the applied rule's tokens, so a retired exclusion can be removed after the refetch.
- 2026-12-08: Third PR review round reconciled. A fresh GPT-6.2 Astra subagent re-ran `om-auto-review-pr` on `9a2a8be0dd`: four of the five round-2 findings were resolved, one was incomplete, and five more plus a nit were new. All are fixed:
  - **All-organizations writes under split grants:** the dispatcher narrows an "all organizations" request to the organizations where the caller holds the route's features, so the scope arrived with an organization filter and the route wrote to the home organization. Both dictionary routes now use `isAllOrganizationsScope` (no selected organization, unless an explicit selection was rejected), and a new DT-05 case drives the request through the real dispatcher with role grants split between tenant-wide reading and home-organization management.
  - **Case-only renames:** limited to deal types. Statuses and other kinds with fixed meaning keep the earlier no-op, so a renamed `OPEN` can no longer drop out of overdue and open-count reports. A case-only rename keeps the entry's label when Settings sends only the new spelling.
  - **Sort mode in all organizations:** the sort-mode route rejects a deal-type change there, Settings disables that selector with the organization hint, and each save sends only the changed kind.
  - **Exclusions inside ANDed OR groups:** the NULL-inclusion rewrite is factored once at the root, so seven `(deal type is not Tᵢ OR title is Xᵢ)` groups compile to 129 branches instead of 2,187. A truth-table test checks four mixed trees against an untyped-inclusive reading of the filter.
  - **Failed Settings read:** management unlocks only after a successful read for the current scope.
  - **Pipeline chip vocabulary:** the chip no longer passes the chrome's organization, so it follows the same scope as the cards after a slow or failed navigation refresh.
  - **Default icons:** `cross_sell` and `renewal` use `lucide:layers` and `lucide:calendar-check`, which the dictionary renderer supports; a unit test renders every default.
- 2026-12-07: Grounded against `e9c0f652d2` and the #11868 precedent:
  - removed the dedicated `type-options` route;
  - switched to the route `deal_types` / stored `deal_type` kind;
  - adopted the marker seeder and a module upgrade action;
  - enumerated all three form models, four hosts, duplicate and read-only paths, and pipeline threading.
- 2026-12-07: Council round 1 reconciled: `IN` placeholders, one normalizer with caps, tri-state `dealTypeEmpty`, NULL-inclusive negation, hydration-safe submit, field states and telemetry, create-undo invalidation, a drop-then-create concurrent index, expanded coverage, `UPGRADE_NOTES`, bundle evidence.
- 2026-12-07: Council round 3 rerun reconciled (final spec round):
  - **Seeding:** an unresolvable organization throws instead of counting as a root; defaults are inserted with a seed-local insert-if-absent that never rewrites an administrator's row; documented the promotion repair path (`seed:defaults --module customers`), marker removal through undo, the emptied-before-first-run case, and the deliberate deviation from the umbrella's shared-lock rule.
  - **Filters:** the list reads the effective `query.dealType` (interceptor-safe, commas kept) and checks the contradiction there; pinned filter shapes; the exhaustive messages record; the aggregate reads `getAll` (its list helper splits commas) and its `querySchema` gains both params; valueless `is_empty`; simple top-level tree rules are lifted so the rollout "unspecified" query never enumerates IDs.
  - **UI:** filter options include raw tokens on loaded rows and cards (descendant, retired and all-organizations cases); list Unspecified is the `is empty` operator; a touched flag replaces value comparison for edit submits; the read-only view loads its own dictionary.
  - **Tests:** write authority over inherited and sibling entries; split coexistence and collision roots; a legacy row proven to lack the indexed key.
  - **Rejected with dissent recorded in the final report:** the reserved-kind ownership blocker (mitigated by an `UPGRADE_NOTES.md` notice, as earlier built-in kinds did); a shared seed and administrator lock; emptied-before-first-run tracking; and the pre-existing command-log, atomic-version, full-field-submit and Stuck-parity issues.
- 2026-12-07: Council round 3 reconciled:
  - **Seeding:** root-only seeding (child runs are `'skipped'`), nearest-first chain from the organization row through the passed `em`, one shared chain resolver for GET and seeder, marker insert with `ON CONFLICT DO NOTHING`, upgrade-ledger semantics and `UPGRADE_ACTIONS_ENABLED` gating, and rewritten residuals including descendant and all-organizations views.
  - **Contracts:** omitted `dealType` stays omitted through the validator; repeated `dealType` read with `getAll`; conditional embedded allow-list; JSON pipeline filter signature; `lucide:` icons; `deal_type` filter-only (not searchable); DS radius for the popover.
  - **Tests and docs:** upgrade cases on fixture roots with ledger cleanup; complementary `is_none_of` assertions; statement counts as a delta; depth-2 chain ordering; create-undo change in `UPGRADE_NOTES.md` and Risks.
- 2026-12-07: Council round 2 reconciled:
  - **Vocabulary model:** dropped the administrator-write lock and nearest-marker ownership; moved to scope-organization seed writes with a seed-only lock on the caller's transaction, chain-scoped GET, and documented residuals (refined to root-only seeding in round 3).
  - **Collisions:** an explicit ownership procedure for underscore and hyphenated spellings, with command- and kind-settings-path fixtures.
  - **Filters:** one validation helper for scalar params and tree rules (operators, shapes, raw count, length, NUL); documented the fail-closed ID-lookup path and the base-table store; removed the "has any type" chip; pipeline filter modes; exact case-sensitive matching; UI filter options and the API-only retired-token limitation; the contradiction code in OpenAPI.
  - **Forms and UI:** a defined change-detection rule for edit submits; display-only `token:` encoding; the `quickDeal.more` title; a host-adapter coverage map including both Duplicates and read-only detail.
  - **Tests and evidence:** dictionary GET isolation, proven cache hits, a legacy NULL row with a stale index document, the snake_case alias round-trip, a setup-count test, statement counts, and a recorded dev-RSS exception.
  - **Docs:** named icons, a complete list of outside files, the AI input description, and a precise classification-only guarantee.
  - **Rejected as pre-existing, recorded as follow-ups:** F-11 (aggregate `isStuck` multi-organization mismatch), F-12 (command-log after-state), F-13 (atomic version predicate).

## 📋 Phasing and Implementation Plan

1. **Data and vocabulary.** Entity, index, migration and snapshot, constants, validators, kind mapping and client kind lists, defaults and labels, reserved kinds, `lib/dealTypes` (chain, seeder, invalidation), `[kind]` GET chain scoping, setup, upgrade action, plus unit tests.
2. **Commands and APIs.** Deal command snapshots, create, update, undo, redo and create-undo side effects; list, tree, detail, aggregate and export filters; OpenAPI; AI tools; duplicate helper; integration fixture; plus unit tests and the API integration spec.
3. **UI.** `DealTypeField`, the three form models, `DealsSection`, detail and read-only views, the list column and filter, the pipeline popover and threading, dictionary and sort settings, tag dialogs, i18n, plus unit tests and the UI integration spec.
4. **Validate and document.** `UPGRADE_NOTES.md`, the gate, `db:generate` no-op probe, integration suites and bundle evidence with the recorded runner. No local `db:migrate` without authorization.
