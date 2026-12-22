# CRM Company Relationships

**Date:** 2026-10-26 · **Status:** Implemented (pending upstream review) · **Depends on:** `2026-10-22-crm-company-hierarchy.md` (#7700, shipped in #11578)

## 📝 TLDR

Let CRM users record typed relationships between two companies. Each tenant/organization defines its own **relationship types**. A type has a name and a **dependency type**: `parent_child` (directional; each side has its own label, e.g. "Parent company" / "Subsidiary") or `equal` (symmetric, one label, e.g. "Partner"). A new **Relationships** tab on the v2 company detail page lists the company's direct relationships and lets users add, edit and remove them. Corporate parentage is **not** duplicated here: the single canonical parent is `CustomerCompanyProfile.parentCompanyId` from `2026-10-22-crm-company-hierarchy.md`, and the Relationships tab neither repeats nor edits it — the Hierarchy tab stays its only view. Everything stays inside the `customers` module.

## 📝 Overview

- **Module:** `packages/core/src/modules/customers` (the reference CRUD module).
- **Surfaces touched:** two new entities plus migration, two CRUD APIs, one read API scoped to a company, one settings section, one new tab on `backend/customers/companies-v2/[id]`, an extra blocker in the company delete command, and one upgrade action that seeds the default type for existing organizations.
- **Out of scope (deferred):** corporate/ownership hierarchy (owned by `2026-10-22-crm-company-hierarchy.md`; this feature neither shows nor edits it), hierarchy tree / corporate-group view, extra fields on a relationship (notes, dates, custom fields), the classic `companies/[id]` page, person↔person and person↔company relationships, AI tools, fulltext search over relationships.

## Implementation decisions

No upstream PR or issue implements company relationships (#9503 merged this spec). No entity, table, route, event or i18n key collides with `2026-10-22-crm-company-relationship-types.md`.

- **D1 — Namespaces:** i18n keys use `customers.companyLinkTypes.*` and `customers.companyLinks.*` (the module's camelCase key style); command ids are `customers.company_link_types.*` / `customers.company_links.*`, event ids `customers.company_link_type.*` / `customers.company_link.*`.
- **D2 — Company removal:** both company-removing paths (`deleteCompanyCommand` and `createCompanyCommand.undo`, which also hard-deletes the row) lock the company row, refuse while active relationships exist (`relationships` blocker) and hard-delete soft-deleted relationship rows in the same transaction.
- **D3 — Error codes:** every relationship error returns `{ error: <translated>, code }` with a stable code (table under *API Contracts*).
- **D4 — Undo of create:** undo of a type or relationship create soft-deletes the row (type: refused with `inUse` while active relationships use it); redo restores the same id and re-runs every invariant under the same locks.
- **D11 — Undo and redo:** each runs only over the state its action left behind. Under the row lock the stored business fields and the exact removal time are compared with the logged state (`after` for undo, `before` for redo), and a difference is refused with `replayConflict`, so an old undo or redo never overwrites or removes somebody else's edit. A record somebody else removed, or that no longer exists, is refused too, so undoing and redoing its create cannot bring it back. `updatedAt` is not compared, because every replay stamps a new one and several undos in a row would refuse each other. A repeated update re-runs every invariant, like the original one. Each relationship entry names both companies (parent and related resource), so the Changelog tab of either company shows it, under its action label: field changes are not logged, because they would show as raw ids (the snapshots keep them). As in most customers commands, a replay checks the tenant and organization but not the write feature again.
- **D12 — The type the user saw:** the dialog sends the `updatedAt` of the type it displayed (`linkTypeUpdatedAt`). The create and update commands compare it with the locked type row, so a type whose dependency or labels changed while the form was open can never give a stored company order a meaning the user did not choose.
- **D13 — Organization of a type in the settings:** relationship types belong to one organization, while the settings list follows the organization scope (the selected organization and its descendants). When the scope holds more than one organization, the settings name the organization of every type and ask for it explicitly on create.
- **D5 — Corporate hierarchy:** the Relationships tab does not show the corporate hierarchy. The Hierarchy tab next to it is the only view of the canonical parent and children, and the details form is the only editor. The Relationships tab opens directly on the typed relationships.
- **D6 — Batch coverage:** the integration case crosses one read batch with 260 links (batch size 250); the 2,000-link cap is proven on PostgreSQL by `commands/__tests__/companyLinks.concurrency.integration.test.ts`, which races two creates of different types for the last free slot.
- **D7 — `companyId` list filter:** `GET /company-links?companyId=` needs an OR across two columns that the query engine filter DSL cannot express, so the route narrows the list to the ids where the company is either side (at most `MAX_COMPANY_LINKS`, so bounded) before the generic list runs.
- **D8 — `usageCount`:** counts active (not soft-deleted) relationships of the type in the caller's scope.
- **D9 — Tab badge:** the section reports its unfiltered `total` once loaded and the badge shows from then on (no extra request on every page load).
- **D10 — Build evidence:** component tests cover keyboard submit/cancel and hydration of both sections. The bundle comparison and the client-boundary check were run on production builds of the branch and of the same tree without it (2026-12-22); the numbers are under Bundle budgets.

## 📝 Problem Statement

The CRM links people to companies (`customer_person_company_links`) and deals to companies (`customer_deal_companies`). It cannot say how two companies relate to each other. B2B users can't record corporate groups (holding → subsidiaries), franchise networks or peer partnerships. Today they fall back on tags or notes, which can't be queried, aren't directional, and don't show up from the other company's side.

## 📝 Proposed Solution

1. **Relationship types** (entity identity `CustomerCompanyLinkType` / `customer_company_link_types`, because `CustomerCompanyRelationshipType` is already taken by the classification spec — see *Relationship to the existing CRM specifications*): a new tenant/org-scoped entity managed in Customers configuration (`/backend/config/customers`), next to Pipelines and Dictionaries.
2. **Company relationships** (entity identity `CustomerCompanyLink` / `customer_company_links`): a new entity with one row per relationship, connecting two `customer_entities` rows of kind `company`. For `parent_child`, `source` is the parent and `target` is the child. For `equal`, the pair is stored in canonical order (lower UUID as `source`), so A↔B and B↔A are the same row.
3. **Invariants enforced by the server** (inside the command, in a transaction):
   - no relationship from a company to itself;
   - no duplicate (same type + same pair; for `equal` types the order of the pair doesn't matter);
   - **one parent per company per `parent_child` type**;
   - **no cycles** within a `parent_child` type;
   - both companies are in the same tenant and organization as the relationship.
4. **Relationships tab** (v2 company page only): a table of the company's direct relationships, each shown from the viewed company's point of view (the related company, then its role: "Parent company", "Subsidiary", "Partner"), with search, an inline type filter, sorting by company name and pagination over the complete set (no truncated candidate window — see the read contract below). Adding and editing share one dialog that asks for the type, the direction and one company, and reads the result back as a sentence before saving; removing is a row action. The tab does not show the corporate hierarchy, which stays on the Hierarchy tab.
5. **Seeded defaults** per tenant/org in `setup.ts` → `seedDefaults`: **"Partner"** (`equal`) only. There is no seeded "Corporate group" type: corporate parentage has exactly one home (`CustomerCompanyProfile.parentCompanyId`), and seeding a second, unrelated `parent_child` data path would let the hierarchy picker and this tab disagree. Names and labels are resolved through `resolveTranslations()` at seed time (locale keys under `customers.companyLinkTypes.defaults.*`); after seeding they are ordinary user-editable data, and tenants may add their own descriptive `parent_child` types (for example "Franchisor" / "Franchisee") that never write the corporate hierarchy. Existing organizations get the same default through the upgrade action `customers.seed-company-link-types` (`upgrades/0.12.0-seed-company-link-types.ts`), which runs the same seeder for the organization it is run in. The seeder does nothing in an organization that has ever had a relationship type (deleted ones included), so it never re-adds a type an administrator renamed or deleted.

### Alternatives considered

| Alternative | Why it lost |
|---|---|
| A new dictionary kind in `customer_dictionary_entries` | A dictionary entry has nowhere to store the dependency type or the per-side labels, and can't enforce "block delete while in use" or "dependency type frozen while in use" without special-casing the generic dictionary commands. |
| A self-referencing `parent_company_id` column on `customer_companies` (the Odoo/Salesforce "Parent Account" approach) | Covers only one hierarchy and no peer relationships. Typed relationships handle both. |
| Two directed rows for `equal` relationships (A→B and B→A) | Two rows to keep in sync on every write and undo. A canonical single row plus a direction-agnostic read query is simpler. |

### Relationship to the existing CRM specifications

Two earlier CRM specs already own the concepts this feature might otherwise re-implement. Both stay untouched; this spec consumes them and uses distinct identities so no entity, table, route or migration can collide.

- **Company classification (`2026-10-22-crm-company-relationship-types.md`, #7700)** already specifies `CustomerCompanyRelationshipType` / `customer_company_relationship_types` as a *per-company assignment* (`company_id` + dictionary token) used to classify an account as customer, supplier or partner. This spec therefore does **not** reuse that name: the tenant-level type dictionary here is `CustomerCompanyLinkType` / `customer_company_link_types`, the pair rows are `CustomerCompanyLink` / `customer_company_links`, and the routes, commands, events and i18n keys follow the same `Link*` identity (`/api/customers/company-link-types`, `/api/customers/company-links`, `customers.company_link_types.*`, `customers.company_link_type.*`). User-facing copy still says "relationship" / "relationship type"; only the implementation identity differs, which is what keeps entity discovery, migrations and readers of the classification spec unambiguous. The classification feature has since shipped (#11868); this feature neither reads nor writes its assignments, and a company delete, which active relationships block, removes its soft-deleted relationship rows and its classification assignments independently.
- **Corporate hierarchy (`2026-10-22-crm-company-hierarchy.md`, #7700)** already specifies the single canonical parent: `CustomerCompanyProfile.parentCompanyId` / `parent_company_id`, with its own parent picker, hierarchy route and list filter. This spec does not create a second one:
  - it seeds **no** corporate `parent_child` type and never writes `parentCompanyId` from the relationships API;
  - the Relationships tab leaves corporate parentage to the Hierarchy tab and the company form: it has no hierarchy group and no Add/Edit/Remove control for corporate parentage;
  - `parent_child` link types remain available for descriptive business relations (franchisor/franchisee, managed-by, referral), but their rows are labelled as a link and can never present themselves as the company's corporate parent, so the hierarchy picker and the tab can never disagree about who a company's parent is.

### Market check

- **Salesforce:** "Parent Account" (one parent, one hierarchy) plus, in Financial Services Cloud, *Account-Account Relationships* with **reciprocal roles**, where each side has its own label. This matches our per-side labels for `parent_child`.
- **HubSpot:** company-to-company *association labels*, either paired (e.g. "Parent"/"Child", one parent company) or unpaired (symmetric). This is the same split as `parent_child` vs `equal`. HubSpot limits the built-in parent/child association to one parent, the same as our single-parent rule.
- **Odoo:** a single `parent_id` on the partner record, so one hierarchy and no peers.
- **What we skip for v1:** the hierarchy tree view (Salesforce "View Hierarchy"), association limits per type, and relationship-level custom fields. Corporate hierarchy itself is specified separately (`2026-10-22-crm-company-hierarchy.md`) and is not shown on this tab.

## 📝 Architecture

```
Settings (config/customers)                  Company v2 detail page
  CompanyLinkTypeSettings              CompanyDetailTabs  ── 'relationships' tab
        │ apiCall + useGuardedMutation              │
        ▼                                           ▼ CompanyLinksSection
/api/customers/company-link-types    GET /api/customers/companies/{id}/links   (oriented read)
        │ makeCrudRoute + commands            /api/customers/company-links             (writes)
        ▼                                           │ makeCrudRoute + commands
customer_company_link_types ◄──FK── customer_company_links ──FK──► customer_entities (×2)
```

- **Reused:** `makeCrudRoute` with `indexer`, the undoable command pattern (`commands/pipelines.ts`, `commands/personCompanyLinks.ts`), `withAtomicFlush`, `emitCrudSideEffects` / `emitCrudUndoSideEffects`, `ParentCompanySelectField` (the hierarchy capability's company picker, reused for the related company through a new optional `labels` prop; it offers only companies of the viewed company's organization and never the company itself), `DataTable` / `FilterBar` / `RowActions`, the upgrade-action manifest (`upgrades.ts`), `useGuardedMutation`, `buildOptimisticLockHeader` / `surfaceRecordConflict`, `CompanyDetailTabs`.
- **New files** (under `customers/`): `commands/companyLinkTypes.ts`, `commands/companyLinks.ts`, `lib/companyLinks.ts` (invariant checks, canonical ordering, orientation helper), `api/company-link-types/route.ts`, `api/company-links/route.ts`, `api/companies/[id]/links/route.ts`, `components/CompanyLinkTypeSettings.tsx`, `components/detail/CompanyLinksSection.tsx`, `components/detail/CompanyLinkDialog.tsx`, `upgrades/0.12.0-seed-company-link-types.ts`.
- **ACL:** no new features. Types: read with `customers.companies.view`, write with `customers.settings.manage`. Relationships: read with `customers.companies.view`, write with `customers.companies.manage`. All three features already exist. With the default grants in `setup.ts`, only admins (via `customers.*`) can manage types; employees can view types and manage relationships if they hold `customers.companies.manage`. The settings section is shown only to users who also hold `customers.companies.view`, because it reads the types through the `GET` above.
- **Coupling:** everything is inside `customers`. ORM relations between these entities and `CustomerEntity` are allowed because they are in the same module. No other module is touched.

## 📝 Data Model

### `customer_company_link_types` — `CustomerCompanyLinkType`

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | `gen_random_uuid()` |
| `organization_id`, `tenant_id` | uuid | scope |
| `name` | text | required, 1–150 chars; the type's name in settings and pickers; also the label on both sides for `equal` |
| `dependency_type` | text | `'parent_child' \| 'equal'`; **cannot change while active relationships use the type** |
| `parent_label` | text, nullable | how the parent is described from the child's side (e.g. "Parent company"); required when `parent_child`, null when `equal` |
| `child_label` | text, nullable | how the child is described from the parent's side (e.g. "Subsidiary"); required when `parent_child`, null when `equal` |
| `normalized_name` | text | lower-cased, trimmed `name`; used for uniqueness |
| `created_at`, `updated_at`, `deleted_at` | timestamptz | `updated_at` has onCreate + onUpdate (optimistic locking) |

Indexes: `(organization_id, tenant_id)`; unique `(organization_id, tenant_id, normalized_name) WHERE deleted_at IS NULL`.

### `customer_company_links` — `CustomerCompanyLink`

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `organization_id`, `tenant_id` | uuid | scope; must equal both companies' scope |
| `link_type_id` | uuid FK → `customer_company_link_types.id` | `ManyToOne` |
| `dependency_type` | text | copied from the type at write time; lets partial unique indexes target `parent_child` rows (it stays correct because the type's dependency type is frozen while in use) |
| `source_company_entity_id` | uuid FK → `customer_entities.id` | parent for `parent_child`; lower UUID for `equal` |
| `target_company_entity_id` | uuid FK → `customer_entities.id` | child for `parent_child`; higher UUID for `equal` |
| `created_at`, `updated_at`, `deleted_at` | timestamptz | soft delete for undo |

Constraints and indexes:
- `CHECK (source_company_entity_id <> target_company_entity_id)`
- `CHECK (dependency_type <> 'equal' OR source_company_entity_id < target_company_entity_id)` (backs the canonical order in the DB; JS compares lowercased UUID strings, which sorts the same as Postgres `uuid` ordering)
- unique `(link_type_id, source_company_entity_id, target_company_entity_id) WHERE deleted_at IS NULL` (no duplicates)
- unique `(link_type_id, target_company_entity_id) WHERE deleted_at IS NULL AND dependency_type = 'parent_child'` (single parent)
- indexes `(organization_id, tenant_id)`, `(source_company_entity_id)`, `(target_company_entity_id)`

The two unique indexes back up the application-level checks: a concurrent race fails with a mapped 409 instead of writing a bad row. No column holds sensitive data, so there are no encryption entries.

Migration: one SQL migration in `customers/migrations/` plus an updated `.snapshot-open-mercato.json`. Purely additive. Both entities are registered for the query indexer (entity ids generated by `yarn generate`; `makeCrudRoute` `indexer: { entityType }`).

## 📝 API Contracts

All routes are tenant/org scoped through the standard `withScopedPayload` / organization-scope helpers. List and detail responses include `updatedAt`. Writes go through the command bus (undoable), mutation guards and optimistic locking (default ON). Record-level write denial is not checked by these routes, as on the other company sub-resources (addresses, tags, comments): `_access.canEdit` is a rendering convention, and a record-access provider that must block link writes governs `/api/customers/company-links` (entity `customers:customer_company_link`, command resource kind `customers.company_link`) through its mutation guards or interceptors. The same holds for the generic `GET /api/customers/company-links` list: it returns company ids without names and checks record access on the relationship itself, so a provider that hides companies must govern `customers:customer_company_link` as well.

### Relationship types — `/api/customers/company-link-types` (`makeCrudRoute`)

- `GET` (`customers.companies.view`): paginated (`pageSize` ≤ 100), `search`, `ids`, and an optional `organizationId` that narrows the list to one organization inside the caller's scope (never widens it). The list response is never cached, because `usageCount` changes with relationship writes. The tab and the settings section walk every page the server reports, without a page limit. `page` and `pageSize` must be whole numbers. Each item: `{ id, name, dependencyType, parentLabel, childLabel, organizationId, tenantId, usageCount, updatedAt }`. `usageCount` is the number of active relationships of the type, used by the settings UI to explain why a type can't be deleted or have its dependency type changed. It is added in the route's `afterList` hook with one grouped `count(*) … group by link_type_id` query over the ids on the page.
- `POST` / `PUT` (`customers.settings.manage`): zod schema in `data/validators.ts`:
  ```ts
  { name: string(1..150), dependencyType: 'parent_child' | 'equal',
    parentLabel?: string(1..150) | null, childLabel?: string(1..150) | null }
  ```
  Refinement: `parentLabel` and `childLabel` are both required when `parent_child` and both forced to `null` when `equal`.
  - `409 customers.companyLinkTypes.errors.duplicateName` when the name is taken.
  - `409 …errors.dependencyTypeLocked` when `PUT` changes `dependencyType` while `usageCount > 0`.
- `DELETE` (`customers.settings.manage`): soft delete.
  - `409 …errors.inUse` (with `count`) while active relationships reference the type.
- Commands: `customers.company_link_types.{create,update,delete}`, each with undo.

### Relationships — writes at `/api/customers/company-links` (`makeCrudRoute`)

- `POST` (`customers.companies.manage`):
  ```ts
  { linkTypeId: uuid, linkTypeUpdatedAt?: string, sourceCompanyId: uuid, targetCompanyId: uuid }
  ```
  `linkTypeUpdatedAt` is the `updatedAt` of the type the caller displayed. When it is sent and the locked type has another version, the write is refused with `typeChanged`. API callers that show no type to a user may leave it out.
  For `parent_child`, `source` is the parent. For `equal`, the server puts the pair in canonical order before storing, so callers can send it in either order.
- `PUT` (`customers.companies.manage`): `{ id, linkTypeId?, linkTypeUpdatedAt?, sourceCompanyId?, targetCompanyId? }`. Lets the user change the type or swap the direction. The pair of companies must stay the same (only its order may change). On every update the command:
  - recomputes `dependency_type` from the (possibly new) type;
  - re-canonicalizes the pair when the new type is `equal`;
  - requires explicit `sourceCompanyId` and `targetCompanyId` when the new type is `parent_child` and the old one was `equal` (otherwise `400 …errors.directionRequired`), so the stored UUID order never silently becomes the direction;
  - re-runs all invariant checks against the new type.
- `DELETE` (`customers.companies.manage`): soft delete.
- `GET` (`customers.companies.view`): generic list filtered by `companyId` / `linkTypeId` / `ids` (for API consumers and the indexer).
- Commands: `customers.company_links.{create,update,delete}`, each with undo.
- Errors (`409`, translated):

  | Key | When |
  |---|---|
  | `…errors.selfRelation` | both sides are the same company |
  | `…errors.duplicate` | the same type already links this pair |
  | `…errors.parentExists` | the child already has a parent of this type; the response does not name that parent (the caller may not have access to it) |
  | `…errors.cycle` | the new link would make the parent its own descendant |
  | `…errors.companyNotFound` | a company is missing, deleted, or in another scope; returned as `404` |
  | `customers.companyLinkTypes.errors.notFound` (code `company_link_type_not_found`) | the type is missing, deleted, or in another scope; returned as `404` |
  | `…errors.cardinalityLimit` | adding the link would give one of the companies more than `MAX_COMPANY_LINKS` (2,000) active relationships; the response includes `{ limit }` |
  | `…errors.pairChanged` | a `PUT` names a company outside the stored pair; returned as `400` (remove the relationship and add a new one instead) |
  | `…errors.replayConflict` | undo or redo of an action whose row no longer has the values the action left behind (or whose type changed its dependency type) |
  | `…errors.typeChanged` (code `company_link_type_changed`) | the relationship type was edited after the caller loaded it (`linkTypeUpdatedAt` differs); nothing is stored |
  | `…errors.changed` (code `company_link_changed`) | a `PUT` or `DELETE` sent without a version header races a concurrent type change of the same relationship |

### Relationships for one company — `GET /api/customers/companies/{id}/links`

Feature `customers.companies.view`. This is a read-only route modelled on `api/companies/[id]/people/route.ts`. Query: `page`, `pageSize` (≤ 100, default 50), `search` (related company name), `linkTypeId`, `sort` (`name-asc` default, `name-desc`).

```ts
{ items: Array<{
    id, updatedAt,
    role: 'parent' | 'child' | 'peer',          // the RELATED company's role relative to {id}
    label: string,                               // parentLabel | childLabel | name, chosen by role
    linkType: { id, name, dependencyType, parentLabel, childLabel },
    relatedCompany: { id, displayName, deletedAt: null },
  }>,
  total, page, pageSize, totalPages, organizationInScope }
```

Related company names are loaded with `findWithDecryption`, selecting only the id, the scope columns and `display_name`, so no other encrypted column is decrypted. `display_name` is encrypted (`encryption.ts`), so `search` and the name sort can't run in SQL. Unlike the People tab's single unbounded read, this route reads the **complete** candidate set in bounded keyset batches, so no saved relationship is silently dropped from search, the type filter, `total` or pagination:

- `linkTypeId` and the tenant/organization scope are applied in the SQL `WHERE` clause.
- Record access applies as on the sibling company routes: the viewed company must pass `resolveRouteRecordReadGuard(...).canRead(customers:customer_entity, id)` (else 404), and each batch's related companies go through `readRows`, so relationships to unreadable companies are dropped before search, `total` and pagination, and a name hidden or masked by field access is the one searched, sorted and returned.
- The route walks the rows where `{id}` is either side in `id`-ascending keyset batches of `COMPANY_LINK_READ_BATCH_SIZE` (250): `… WHERE id > :lastId ORDER BY id ASC LIMIT 250`, stopping only when a batch returns fewer rows than the batch size. Each batch hydrates and decrypts its related `customer_entities` rows with `findWithDecryption`.
- The merged set is filtered by `search` (case-insensitive substring on the decrypted `displayName`, the same matcher as the People tab) and sorted by related company name (locale-compared, case-insensitive, in the `sort` direction), then type name, then relationship `id` as a stable tie-break. `total` is the size of the post-filter set; `totalPages` and the clamped `page` are computed from it, as in `api/companies/[id]/people/route.ts`.
- `organizationInScope` is `false` when the company belongs to an organization outside the current organization selection (possible for users who may open every organization). The type and company lists follow the selection, so the tab then asks the user to switch the organization instead of saying that no types exist.
- Rows whose related company isn't visible under the caller's organization scope are left out before filtering, so `total` never counts them.

Completeness is bounded rather than assumed: writes cap each company at `MAX_COMPANY_LINKS` (2,000) active relationships, so the walk always terminates (at most eight batches) and one request decrypts at most 2,000 names — the same order of work as the People tab's full read, but with a hard bound and without a truncated candidate window.

### Invariant checks (`lib/companyLinks.ts`)

These run inside `withAtomicFlush(em, …, { transaction: true })` in the create, redo-of-create, update, redo-of-update, undo-of-update and undo-of-delete commands. Every command locks in one order: type rows, company rows, then the relationship row. Each lock step is one `SELECT … ORDER BY id` with a row lock over its ids:

1. Lock the involved type rows with `PESSIMISTIC_WRITE` (`SELECT … FOR UPDATE`): the one type on create/undo-of-delete; the old and the new type on update/undo-of-update, always in ascending id order to avoid deadlocks. This serializes all writes for one type, so two concurrent inserts can't together form a cycle. The type's `dependency_type` is read **after** the lock is taken.
2. Lock both company `customer_entities` rows with `FOR NO KEY UPDATE`, in ascending id order. `deleteCompanyCommand` locks its row `FOR UPDATE` (issue #7613), which conflicts with that mode, so a relationship insert and a company delete serialize instead of racing into an FK violation. The company locks come before the relationship row, in the order a company delete uses when it purges that company's removed rows. The mode does not block the key-share lock of a foreign key, so a company update that sets the other company as its parent, or a deal write that lists both companies, cannot deadlock with a relationship write.
3. Check both companies (`kind = 'company'`, not deleted, same tenant and organization) and the type (not deleted).
4. Check self-relation, duplicate and single parent (these mirror the DB indexes and produce friendly errors).
5. **Cycle check** (`parent_child` only): use a recursive CTE to walk *up* from the proposed parent over active rows of the same type. If the proposed child appears among the ancestors, reject. The single-parent rule means the walk is a simple chain, bounded by the depth of the hierarchy. Add a guard limit (e.g. 1000 hops) that fails closed.
6. **Cardinality cap** (`MAX_COMPANY_LINKS = 2000` in `lib/companyLinks.ts`): count the active relationships of both companies with one grouped query, and reject with `409 …errors.cardinalityLimit` (response carries `{ limit }`) when the insert would take either company past the cap. Both company rows were locked in step 2, so two concurrent inserts that would together cross the cap serialize and the second sees the first. Undo-of-delete re-runs the same check, so an undo that would exceed the cap fails with the same 409 and leaves the row deleted. `PUT` never changes the company pair, so it never changes either company's count and skips the check.

**Request cost.** Statements per command, transaction control excluded, measured on PostgreSQL by the same integration test and independent of the number of existing relationships: relationship create 7, update 6, delete 4; type create 3 (one of them checks that the organization is a live organization of the tenant), update 4, delete 4. The per-company view reads one page of relationships, their types and their companies per batch of 250 (3 statements for up to 249 relationships). These figures cover the command or the view, without what every route adds for authentication, scope and the lookup of the viewed company. The two generic lists use the CRUD factory's count and page queries; `GET /company-links?companyId=` adds one id lookup and `GET /company-link-types` adds one grouped usage count, whatever the page size. The tab coalesces live events into one refresh per 500 ms.

**Type-side serialization.** The type update, type delete, their redo, undo-of-type-update and undo-of-type-delete commands take the same `PESSIMISTIC_WRITE` lock on the type row before checking `dependencyTypeLocked` / `inUse`. A relationship write and a type change therefore can't interleave, which is what keeps the copied `dependency_type` on relationship rows correct.

### Company delete (`commands/companies.ts`)

`deleteCompanyCommand` counts active relationships where the company is the source or the target, and adds a `customers.companies.delete.blockers.relationships` entry ("company relationships ({{count}})") to `buildCompanyHasDependentsError`. The company delete is blocked, the same way active person links already block it. Soft-deleted relationship rows referencing the company are hard-deleted in the same transaction to satisfy the FKs, following the existing person-link precedent. Undoing a company create purges such rows too, so it needs `customers.companies.manage` when there are any, as it does for removed person links. Because the company itself is hard-deleted:
- an earlier relationship delete can no longer be undone once the company is gone (undo fails with `404 companyNotFound`);
- undoing the company delete restores the company but none of its earlier, already-removed relationships.

### Events (`events.ts`, additive)

- `customers.company_link_type.{created,updated,deleted}` (`category: 'crud'`)
- `customers.company_link.{created,updated,deleted}` (`category: 'crud'`, `clientBroadcast: true`, so open company pages on either side refresh the tab). The payload carries `id`, `linkTypeId`, `sourceCompanyEntityId`, `targetCompanyEntityId`, `organizationId` and `tenantId`; the tab refetches when its company id is either side.

## 📝 UI/UX

### Settings: `CompanyLinkTypeSettings` in `CustomersConfigurationSections`

- A table section built like the sibling dictionary sections (Address types): a card with a title and description, and a `DataTable` with the columns Name, Dependency ("Parent → child" / "Equal"), Labels ("Parent company / Subsidiary", only for `parent_child`) and In use (count). Name, Dependency and In use are sortable; the table has a search box, a refresh button and an Add button in its header; each row opens the edit dialog on click and has a row actions menu (Edit, Delete) in the actions column, which is pinned from the `md` breakpoint up; narrower screens scroll the table sideways, as the sibling sections do. The labels are descriptive copy for the link type; none of them is the company's corporate parent, which stays on the Hierarchy tab and the company form.
- The section has the anchor `#company-link-types`; the Relationships tab links to it, and the section scrolls into view when the page opens with that hash.
- The create/edit dialog has Name, Dependency type (radio) and, for `parent_child` only, Parent label and Child label, with a short preview line: "Acme Holding is the *Parent company* of Acme Retail; Acme Retail is a *Subsidiary* of Acme Holding". (Not implemented in this iteration; the labels are shown in the table instead — see Implementation Status.)
- The Dependency type radio is disabled while the type is in use, with a hint explaining why.
- Delete on a type that's in use never opens a confirmation it cannot honour: it opens an information dialog (no confirm button) that says how many relationships use the type, and sends no request. The action isn't hidden, so the reason is reachable. The list is reloaded when that dialog closes, so a count that changed elsewhere is picked up. A type that became used after the list loaded still gets the server's `inUse` answer, and the list is reloaded.
- **Organizations (D13):** when the organization scope holds more than one organization, the table gets an Organization column (the path from the root, so equally named types and equally named branches stay distinguishable), the header an organization filter, and the create dialog a required Organization select. It starts at the filtered organization and is otherwise empty, so nothing is created in an organization nobody chose; the edit dialog shows the organization read-only. With one organization in scope there is no extra control. The names come from `GET /api/directory/organization-switcher`; when that fails the section shows its error with Retry instead of an ambiguous list. The Relationships tab opens the section with `?linkTypesOrganizationId=<organization of the viewed company>`, which preselects the filter; an id outside the scope is dropped.
- A duplicate name (`company_link_type_duplicate_name`) is reported on the Name field of the dialog, not as a flash.
- Non-`CrudForm` writes go through `useGuardedMutation` with optimistic-lock headers. Dialogs support `Cmd/Ctrl+Enter` to submit and `Escape` to cancel.

### Company v2 detail page: Relationships tab

- **Tab registration:** `CompanyDetailTabs` gets a built-in `'relationships'` tab (icon `Network`, label `customers.companies.detail.tabs.relationships`, next to the other company detail tab keys) placed right after the hierarchy capability's `hierarchy` tab (icon `GitBranch`), which itself follows People, with an optional additive `relationshipsCount` badge prop. The tab is shown to everyone with `customers.companies.view`. Add/Edit/Delete controls appear only when the page is editable: `customers.companies.manage` and record-level edit access on the viewed company (`recordAccess.canEdit`), the same `canEditCompany` flag that gates the rest of the page.
- **`CompanyLinksSection`:** the tab opens directly on a `DataTable` of typed links; it has no heading of its own (the tab label names it) and no corporate hierarchy group (decision D5). Columns:
  - **Company** — first, sortable (`sort=name-asc` / `name-desc`), linking to that company's v2 page on its Relationships tab (`?tab=relationships`); a long name wraps;
  - **Relationship** — the related company's role as a neutral chip (the link type's own label, e.g. "Partner", or the per-side label of a `parent_child` type), followed by the type name as muted text only when it differs from the label. The cell wraps, so a long type name is readable in full;
  - row actions (Edit, Remove with a confirm dialog) in the actions column, pinned from the `md` breakpoint up. Below `md`, where the table scrolls sideways, the same menu is repeated next to the company name, so it is on screen at 390 px. Edit is offered once relationship types are known, and a click on a row opens it, as in other tables.

  The toolbar holds the search box with the type filter inline next to it (shown when the organization has more than one type). A filter whose type no longer exists, or whose select is gone because one type is left, is dropped, and clearing a filter that matched nothing keeps the table on screen while the full list loads. The **Add relationship** button is the tab's own toolbar action, following `2026-10-03-customer-tab-actions.md`; it is published only when the user may manage relationships and the organization has at least one type, so it is never shown disabled without a reason.
- **Add and edit (`CompanyLinkDialog`):** one dialog for both. Its fields come in the order the sentence is read:
  1. **Type** — preselected only when the organization has exactly one type;
  2. **Direction**, for `parent_child` types — "*{viewed company}* is the" with the type's two labels as a radio list ("Parent company" / "Subsidiary"), so long labels wrap. Nothing is preselected on add, and choosing another type on add clears the direction; on edit the stored direction is selected;
  3. **Company** — one company, picked with `ParentCompanySelectField` from the viewed company's organization (the viewed company itself is not offered; already-related companies stay selectable, because a company can be related through several types). On edit the company is shown read-only: to point at another company, remove the relationship and add a new one;
  4. a **read-back sentence** of what will be saved ("Atlas Logistics is the Franchisee of Tech Solutions.", or "… and … are related as Partner." for `equal` types).

  The primary button is enabled only once the type, the company and (for `parent_child`) the direction are chosen; type and direction sit above the company, so they are visible without scrolling before the button can be enabled, at 1440×900 and at 390×844. The dialog adds one company per save; saving an edit that changed nothing closes it without a request. A failed save keeps the dialog open and shows the reason in an inline error that stays until the form changes or the dialog is closed; a refused second parent (`company_link_parent_exists`) names the company that already has a parent — the child side of the attempted link. A type that changed while the dialog was open (`company_link_type_changed`) reloads the types, clears the direction and asks the user to check both before saving again; the direction is also cleared when the open dialog receives new labels or a new dependency for the selected type. The `POST` carries the viewed company's `organizationId`, so the write is scoped to that company's organization rather than the caller's selected one (`withScopedPayload` still checks the caller can see it), and the Type select lists only that organization's types. The edit `PUT` is wrapped in `withScopedApiRequestHeaders(buildOptimisticLockHeader(row.updatedAt), …)`, and conflicts go through `surfaceRecordConflict(err, t)`; the conflict bar's Refresh closes the dialog and reloads the list, so the next edit starts from the current version. Unexpected failures (network, 5xx, failed loads) are reported to telemetry; answers from a server rule (4xx) are only shown to the user.
- **States:** `LoadingMessage`, `ErrorMessage`, and an empty state with a short explanation plus an Add button (when permitted). When the organization has no relationship type, the empty state says so and, for a user who can open the customers settings (`customers.settings.manage` + `customers.people.view`), links to the relationship types section there (`/backend/config/customers?linkTypesOrganizationId=…#company-link-types`); other users are told to ask an administrator. When the types request fails, the tab shows a separate error with Retry instead of the "no types" text; types that were already loaded stay in use, so the filter, Add and Edit keep working. An SSE event `customers.company_link.*` that involves this company triggers a refetch, and so does a reconnect of the event bridge (`useLiveRefetch`). The search sends at most the 200 characters the API accepts.
- All strings come from the `customers` locale files. Only DS tokens are used, with no status colors (the label chip uses the neutral `Tag`/`Badge` variant).

### Frontend architecture contract

Both surfaces live inside **existing client roots**: the settings page at `/backend/config/customers` (inside `CustomersConfigurationSections`) and the company detail page at `/backend/customers/companies-v2/[id]` (inside `CompanyDetailTabs`). This feature adds no top-level `use client` page root, no global provider, no new context and no new runtime dependency; those roots keep their existing legacy client-root exception and gain only the leaf mount points plus, for the tab, an optional `relationshipsCount` prop.

| Client unit | Kind | Responsibility and guardrail |
|---|---|---|
| `CompanyLinkTypeSettings` (`components/CompanyLinkTypeSettings.tsx`) | client leaf loaded on demand (`next/dynamic`) by the existing settings root | type table (search, sort, pagination, row actions) and create/edit/delete dialogs; all reads/writes through `apiCall` + `useGuardedMutation`; a late answer from a superseded load is ignored |
| `CompanyLinksSection` (`components/detail/CompanyLinksSection.tsx`) | client leaf rendered in the existing company-detail tab | typed-link table, search, inline type filter, company sort, pagination, SSE refetch, empty / no-types / types-failed states; takes `companyId`, `companyName`, `canManage` and `canOpenSettings` as props |
| `CompanyLinkDialog` (`components/detail/CompanyLinkDialog.tsx`) | client leaf | add/edit dialog (type, direction, one company, read-back sentence, inline error); the section owns the request, the scoped optimistic-lock header and the conflict bar; `Cmd/Ctrl+Enter` submit and `Escape` cancel; under 300 LOC |

- **Server-side data owners:** the three API routes plus `makeCrudRoute` own tenant/org scoping, decryption, invariant checks, the keyset-batched complete-set read and the cardinality cap. No client file imports ORM (`@mikro-orm/*`) or encryption helpers, and neither leaf runs a recursive or unpaginated query.
- **Provider and dependency scope:** no new React context or global provider; the existing app shell supplies auth/tenant scope, and the section receives `companyId`/`canManage` explicitly.
- **Client-root growth:** no orchestration moves into either legacy root; the company-detail root gains only the tab's lazy section mount.
- **Bundle budgets:** no new shared dependency chunk; added route code is capped at **5 KiB gzip** for the settings route and **10 KiB gzip** for the company-detail route (the same budget as the hierarchy spec for this page). Investigate any growth above budget before merge.
  Measured on production builds (gzip, 2026-12-22): both pages are served by the one backend catch-all route, whose initial JavaScript grows by **0.5 KiB** (7295.8 → 7296.3 KiB). The Relationships tab loads one extra chunk of **9.4 KiB** when it is opened, within its budget. The type settings load one extra chunk of **9.1 KiB** after the settings page is shown; that is above the 5 KiB set before the section became a table with search, sorting, organizations and two dialogs. It was in the initial JavaScript at first and was moved to its own chunk, so no other page pays for it. Neither chunk pulls in another one.
- **Required evidence when implemented:** route hydration and keyboard tests for both routes, `yarn check:client-boundaries` (with `yarn check:client-boundaries:fail` in CI), and a before/after production bundle comparison for both routes recorded in the implementation PR.

## 📝 Edge Cases & Failure Scenarios

| Scenario | Behavior |
|---|---|
| Two users at once make A parent of B and B parent of A (same type) | The type-row lock serializes them. The second write sees the first and gets `409 cycle`. |
| Two users at once add different parents to the same child | The single-parent partial unique index rejects the second insert, and the DB error maps to `409 parentExists`. |
| Changing the dependency type of a type that's in use | `409 dependencyTypeLocked`; the UI disables the control in advance. |
| Deleting a type that's in use | `409 inUse` with a count. |
| Deleting a company that has relationships | Blocked by the existing dependents error, which now also lists "company relationships (N)". |
| Undo of a relationship delete after the same slot was taken (another parent added, or a cycle formed) | Undo re-runs the invariant checks and fails with the same translated 409. The row stays deleted. |
| Undoing several changes of one relationship or type in a row | Each undo restores the state before its change; the version stamped by the previous undo does not block the next one. |
| Undo or redo after somebody else edited the same row | `409 replayConflict`; the later edit stays. |
| An administrator turns an unused `equal` type into `parent_child` while a user has it selected in the open dialog | `409 typeChanged`; nothing is stored, the dialog reloads the type and asks for the direction. |
| Undo of a type delete when the name is taken again | Fails with `409 duplicateName`. |
| Undo of a relationship update after the old slot was taken | Undo-of-update locks old and new types, re-runs the checks and fails with the matching 409; the row keeps its current state. |
| Changing a relationship from an `equal` to a `parent_child` type without choosing a direction | `400 directionRequired`; the edit dialog always sends the direction, so only raw API callers hit this. |
| A company is deleted while someone adds a relationship to it | Both commands lock the company row, so they serialize: either the delete is blocked by the new relationship, or the create gets `404 companyNotFound`. |
| Undo of an old relationship delete after one of its companies was deleted | Fails with `404 companyNotFound` (the company delete hard-deleted the soft-deleted row). |
| Related company is outside the caller's organization scope | Writes return 404 `companyNotFound`; the read endpoint leaves the row out. |
| Renaming a type or its labels | Every relationship of that type shows the new labels immediately, because labels are resolved at read time. |
| Stale edit | `409` optimistic-lock conflict, shown through the unified conflict bar. |
| A large group (hundreds of subsidiaries) | The tab paginates (`pageSize` ≤ 100), with complete-set search and a type filter. |
| A company reaches the 2,000-relationship cap | The next create or undo-of-delete is rejected with `409 cardinalityLimit`; existing links keep working and the per-company read stays complete and bounded. |
| The company's corporate parent is changed in the hierarchy picker while the tab is open | Typed relationships are unaffected. No relationship write ever changes `parentCompanyId` and the tab does not show the corporate parent, so the two can never disagree about it. |
| A tenant defines its own descriptive `parent_child` type (e.g. "Franchisor" / "Franchisee") | It appears in the table with its own labels and never becomes the company's `parentCompanyId`. |
| The organization has no relationship type (for example an existing organization before the upgrade action ran) | The tab shows no Add button. The empty state explains that a type is needed and links to the settings section for users who can open it; others are told to ask an administrator. |
| The relationship types request fails | The tab shows an error with Retry in place of the "no types" text; the list itself still loads. |
| A user who may open every organization views a company of an organization that is not selected | The rows stay readable; Add and Edit are not offered, and the tab asks to switch to the company's organization. |
| A type is created for an organization that is missing, deleted or of another tenant | `403`; nothing is stored, also for users with unrestricted organization access. |
| Adding a second parent of the same type from either side | The dialog stays open with an inline error that names the company that already has a parent of this type. |

## 📝 Risks & Impact Review

| Risk | Severity | Area | Mitigation | Residual |
|---|---|---|---|---|
| Company deletion is newly blocked by relationships | Medium | `commands/companies.ts`, UX | Uses the existing blocker message pattern, the user sees exactly what to remove, and only data created after this feature is affected | Low |
| Contention from the cycle-check lock | Low | write throughput for one type | The lock is per type, the transaction is short, and relationship writes are rare | Low |
| `dependency_type` copy on relationship rows drifts from the type | Medium | data integrity | The type's `dependencyType` is immutable while `usageCount > 0`; type commands and relationship commands take the same type-row lock, and relationship updates recompute the copy | Low |
| Deadlock between relationship writes | Low | write availability | Every relationship command locks type rows, then company rows, then the relationship row, each in ascending id order; the company lock lets foreign-key checks of company and deal writes through | Low |
| In-memory filtering on the per-company read | Low | performance | Complete-set keyset-batched read, hard-bounded by the 2,000-active-relationships-per-company write cap; search, the type filter and `total` cover the whole set | Low |
| Cross-tenant leak through the related company | High | security | Writes require both companies to match the relationship scope, reads filter by scope, and integration tests cover a cross-org attempt | Low |
| Two sources of truth for corporate parentage | High | data integrity, hierarchy spec | `CustomerCompanyProfile.parentCompanyId` stays the only corporate parent: no corporate `parent_child` seed, no relationship write touches it, and the Relationships tab does not show or edit it; descriptive `parent_child` link types carry their own labels | Low |
| Entity/table identity collision with the classification spec | High | schema, entity discovery | This feature uses `CustomerCompanyLinkType` / `customer_company_link_types` and `CustomerCompanyLink` / `customer_company_links`; `CustomerCompanyRelationshipType` / `customer_company_relationship_types` remains owned by `2026-10-22-crm-company-relationship-types.md` | None |
| Contract surfaces (`BACKWARD_COMPATIBILITY.md`) | Low | API, events, DB, UI | Everything is additive: new tables, routes and events; a new built-in tab id (`CompanyTabId` already accepts `string`); a new optional `relationshipsCount` prop on `CompanyDetailTabs` for the badge; a new optional `labels` prop on `ParentCompanySelectField`; a new upgrade action id (`customers.seed-company-link-types`); no existing route, event or ACL id changes | None |

**Rollback:** revert the code and the migration; the migration drops both new tables and nothing else (`lib/__tests__/companyLinks.pg.test.ts` runs up, down and up again on a database with existing companies and relationships). The tables cannot simply stay behind older code: `customer_company_links` references companies with `on delete restrict`, and only this version removes a company's leftover relationship rows when the company is deleted.

## 📋 Phasing

1. **Phase 1 — Relationship types:** entity, migration, validators, commands, CRUD API, events, seed defaults, settings section, i18n, tests. It ships alone: admins can define types.
2. **Phase 2 — Relationships backend:** entity, migration, invariant library, commands with undo, write API plus the per-company read API, company-delete blocker, events, tests. It ships alone: the API is usable.
3. **Phase 3 — Relationships tab (v2):** tab registration, section, add/edit dialogs, live refresh, integration tests. This completes the feature.

## 📋 Implementation Plan

### Phase 1 — Relationship types
1. Add `CustomerCompanyLinkType` to `data/entities.ts`, generate the migration with `yarn db:generate` (keep only this change) and update the snapshot. **Test:** `yarn db:generate` reports no changes afterwards.
2. Add zod schemas (create/update/delete, with the `parent_child` label refinement) to `data/validators.ts`. **Test:** validator unit tests.
3. Add `commands/companyLinkTypes.ts` (create/update/delete with undo, all under the type-row lock; duplicate-name check now; the `dependencyTypeLocked` and `inUse` checks are written against a usage-count helper that returns 0 until Phase 2) and register the events. **Test:** command unit tests, including undo.
4. Add `api/company-link-types/route.ts` (`makeCrudRoute` + `indexer`, OpenAPI; `usageCount` in `afterList`, always 0 until Phase 2). Run `yarn generate`. **Test:** route unit tests.
5. Seed **"Partner" only** (no corporate `parent_child` default) in `seedDefaults`, skipping an organization that has ever had a relationship type (deleted ones included), and register the upgrade action `customers.seed-company-link-types` that runs the same seeder for existing organizations. **Test:** seeding creates no `parent_child` type and leaves an organization with any type untouched; upgrade action unit test.
6. Add `CompanyLinkTypeSettings` to `CustomersConfigurationSections`, plus i18n keys for all locales. **Test:** component test; `yarn i18n:check-sync`; `yarn check:client-boundaries`.
7. Integration tests TC-CRM-REL-001/002 (below).

### Phase 2 — Relationships backend
1. Add `CustomerCompanyLink` with the check constraint and partial unique indexes, migration and snapshot.
2. Add `lib/companyLinks.ts`: canonical ordering, orientation (`role`/`label`), the `MAX_COMPANY_LINKS` constant and the invariant checks, including the recursive-CTE cycle check and the cardinality cap, all under the type-row and company-row locks. **Test:** unit tests for each invariant, for the cap (including a concurrent-insert race) and for orientation; `lib/__tests__/companyLinks.pg.test.ts` runs the cycle query, the unique indexes, the check constraints and the migration against PostgreSQL as part of `test:pg-integration`.
3. Add `commands/companyLinks.ts` (create/update/delete with undo; update and both undos re-validate; type change recomputes `dependency_type` and the pair order; DB unique violations map to translated 409s) and events with `clientBroadcast` and both company ids in the payload. Wire the real usage count into the type commands and `afterList`. **Test:** command unit tests, including a type change from `equal` to `parent_child` and back, and a cap-rejecting create and undo.
4. Add `api/company-links/route.ts` (writes plus generic GET) and `api/companies/[id]/links/route.ts` (oriented read with the keyset-batched complete-set fetch). **Test:** route unit tests, including a candidate set larger than one read batch.
5. Extend `deleteCompanyCommand` with the relationships blocker and the cleanup of soft-deleted rows. **Test:** extend the existing company-delete tests.
6. Integration tests TC-CRM-REL-003..006, TC-CRM-REL-010 and TC-CRM-REL-011.

### Phase 3 — Relationships tab (v2 company page)
1. Add the `'relationships'` tab plus the optional `relationshipsCount` to `CompanyDetailTabs`. **Test:** update `CompanyDetailTabs.test.tsx`.
2. Add `CompanyLinksSection` (table with company and relationship columns, search, inline type filter, company sort, empty / no-types / types-failed / loading / error states, SSE refetch) and render it in `companies-v2/[id]/page.tsx` when `activeTab === 'relationships'`. **Test:** section component test, including a failed types request and both "no types" variants.
3. Add `CompanyLinkDialog` for add and edit (type, direction without a preselection, one company, read-back sentence, inline error that names the right company for a refused second parent). **Test:** component test.
4. Wire add, edit (optimistic lock, conflict bar) and remove with confirm through `useGuardedMutation`. **Test:** section component test.
5. Integration tests TC-CRM-REL-007..009, TC-CRM-REL-012 and TC-CRM-REL-013, route hydration and keyboard tests for both routes, `yarn check:client-boundaries:fail` plus the before/after production bundle comparison for both routes, then the full validation gate (`.ai/agentic.config.json`).

### Integration coverage (`customers/__integration__/`, self-contained fixtures created via the API, cleaned up in teardown)

| ID | Path | Scenario |
|---|---|---|
| TC-CRM-REL-001 | `/api/customers/company-link-types` | CRUD; label refinement; duplicate name → 409 |
| TC-CRM-REL-002 | `/backend/config/customers` | create/edit/delete a type in the settings table through its row actions; a duplicate name is reported on the Name field |
| TC-CRM-REL-003 | `/api/customers/company-links` | create `parent_child` and `equal`; `equal` stored canonically (B↔A duplicate → 409); self-relation → 409 |
| TC-CRM-REL-004 | same | second parent → 409 `parentExists`; A→B→C then C→A → 409 `cycle`; update swap direction |
| TC-CRM-REL-005 | same + `/api/customers/companies/{id}/links` | orientation (`role`/`label`) from both sides; company in another org → 404 and not listed |
| TC-CRM-REL-006 | `DELETE /api/customers/companies` | delete blocked while relationships exist; allowed after they're removed |
| TC-CRM-REL-007 | `/backend/customers/companies-v2/{id}?tab=relationships` | add a relationship through the dialog (type, direction, one company; the read-back sentence matches); it appears on both companies with the correct labels, and its row actions are on screen at 390 px |
| TC-CRM-REL-008 | same | edit (swap direction), remove with confirm, empty state |
| TC-CRM-REL-009 | same | a user with `customers.companies.view` only sees the list without Add/Edit/Remove |
| TC-CRM-REL-010 | `/api/customers/company-link-types` + `/backend/config/customers` (Phase 2) | type in use: `PUT` changing `dependencyType` → 409, `DELETE` → 409 `inUse`; settings UI disables the dependency type and explains an in-use delete without sending it |
| TC-CRM-REL-011 | `/api/customers/companies/{id}/links` + `/api/customers/company-links` | complete-set read past one batch: with 260 relationships on one company (batch size 250), an exact-name match that sorts beyond the first batch is reachable through `search` and through its own page, and `total` is exact with and without `linkTypeId`; the 2,000-link cap (`409 cardinalityLimit`) is covered by command unit tests and by the PostgreSQL concurrency test (decision D6) |
| TC-CRM-REL-012 | `/backend/customers/companies-v2/{id}?tab=relationships` + `/api/customers/companies` | canonical hierarchy is the only corporate parent: a company with a `parentCompanyId` opens the tab on an empty relationship list that does not repeat the parent, and `parentCompanyId` is unchanged (TC-CRM-REL-007/008 check that a descriptive `parent_child` link leaves `parentCompanyId` and the hierarchy route untouched) |
| TC-CRM-REL-013 | `/backend/customers/companies-v2/{id}?tab=relationships` | a second parent of the same type is refused: the dialog stays open and its inline error names the company that already has a parent |
| TC-CRM-REL-014 | `/backend/customers/companies-v2/{id}?tab=relationships` + `/backend/config/customers` | parent and child organization with equally named types: the link from a child-organization company opens the settings on that organization, the created type belongs to it, and with all organizations shown a type cannot be created before one is chosen; a type for an unknown organization → 403; a company outside the selected organization asks for a switch instead of claiming that no types exist |
| TC-CRM-REL-015 | `/api/customers/company-link-types` + `/api/customers/company-links` | a relationship sent with an outdated type version → 409 `company_link_type_changed` and nothing stored; fractional `pageSize` → 400 |

## 📝 Final Compliance Report

- Inside a single module; no cross-module ORM relations: ✅
- Tenant/org scoping on every read and write; cross-org test included: ✅
- `makeCrudRoute` + `indexer`, undoable commands, `withAtomicFlush`, side effects after commit: ✅
- Optimistic locking (`updated_at`, `updatedAt` in responses, lock headers in custom dialogs): ✅
- Reuses existing ACL features; no new ones: ✅
- i18n for all strings; DS tokens only; dialog keyboard shortcuts: ✅
- Additive contract changes only (`BACKWARD_COMPATIBILITY.md`): ✅
- Distinct entity/table/route identities from the classification spec; no second corporate-parent source of truth: ✅
- Frontend architecture contract (client leaves, server-side data owners, provider/dependency scope, client-root growth): ✅; hydration, client-boundary and bundle evidence: ✅ collected (D10); the on-demand settings chunk is larger than its first budget, see Bundle budgets
- Integration tests listed for every new API and UI path: ✅

## Implementation Status

| Phase | Status | Notes |
|---|---|---|
| Phase 1 — Relationship types | Done | Entity, migration `Migration20261202190419_customers`, validators, undoable commands, CRUD route with `usageCount`, events, "Partner" seed for the initial organization of a new tenant and, through the upgrade action, for any other organization, settings table section, i18n (en/pl/de/es/ko) |
| Phase 2 — Relationships backend | Done | Entity with partial unique indexes and checks, lock-ordered commands with replay checks on undo/redo, CRUD route with `companyId` narrowing, oriented read route, company delete / create-undo blockers |
| Phase 3 — Relationships tab | Done | Tab right after Hierarchy, table with search / inline type filter / company sort / pagination, one add/edit dialog with a read-back sentence, remove with confirm |

Integration specs: `TC-CRM-REL-company-relationships-{api,isolation,batch,ui,organizations}.spec.ts` cover TC-CRM-REL-001 to 015 (TC-CRM-REL-010's UI half is covered by component tests; TC-CRM-REL-011 uses 260 relationships per decision D6).

Known gaps (deliberately not done in this iteration):

- the type dialog has no preview line;
- `CompanyLinksSection` (about 520 LOC) and `CompanyLinkTypeSettings` (about 600 LOC) are above the 300-LOC guidance; neither aborts in-flight loads on unmount (late answers are ignored);
- the settings table searches, sorts and paginates the loaded types in the browser (types are few per organization);
- while a search or type filter is active, the tab count follows only this tab's own add and remove; other changes show once the filter is cleared;
- the count on the Relationships tab comes from the tab's own list, so it appears once the tab has been opened and does not change while another tab is shown (People and Deals take theirs from the company detail payload);
- two simultaneous runs of the seeder in one organization can make the second fail on the unique name index; the type is seeded once either way;
- existing organizations get the "Partner" type only after an administrator runs the upgrade action `customers.seed-company-link-types` there (it needs the optional `upgrade_actions` module); until then the tab points to the settings.

Repo surfaces touched outside the module: the shared table inventory (`packages/shared/src/lib/db/tableInventory.generated.ts`) lists both new tables as `deferred`, and the CLI module-facts fixture counts 30 customers entities and 60 events. Inside the module, `privacy.ts` exempts both tables and `data-exit.ts` declares them for GDPR return.

## Changelog

- 2026-12-22: Addressed the maintainer review (TC-CRM-REL-014 and 015 added). Redo of an update or a delete refuses to run over a later edit, and several undos in a row work (D11). Names hidden by field access are not searched or returned. Relationship writes carry the version of the displayed type and are refused with `company_link_type_changed` when it changed (D12). The type settings name and ask for the organization when the scope holds several, and the tab links to them with the viewed company's organization (D13). All commands lock types, companies and the relationship in one order with one statement per step, and count both companies with one query. Paging parameters must be whole numbers and the type loader has no page limit. Added PostgreSQL tests for the last free slot, a type change during a create, mutual parents, a company delete racing a create, undo and redo, statement counts and a migration rollback with existing data. Creating a type checks that the organization belongs to the tenant; the company lock no longer blocks foreign-key checks; the per-company view reports `organizationInScope`, so the tab asks for an organization switch instead of claiming that no types exist; the type settings load on demand, and the bundle evidence is recorded (D10).
- 2026-12-21: The company picker in the relationship dialog scrolls by wheel and touch and asks the server for the company's own organization (`exactOrganizationId`), and Cmd/Ctrl+Enter inside an open picker only chooses the highlighted option.
- 2026-12-18: The Relationships tab no longer shows the corporate hierarchy (D5) and opens on a table: company first and sortable, one relationship column, the type filter next to the search, row actions pinned from `md` up and repeated next to the company name below it. Adding and editing share one dialog (type, direction without a preselection, one company, read-back sentence, inline error; a refused second parent names the company that has one); adding several companies at once is gone. Rows are ordered by company name, then type name. An organization without types gets a link to the settings or a note to ask an administrator, and a failed types request has its own error with Retry. The upgrade action `customers.seed-company-link-types` seeds "Partner" for existing organizations that have never had a type. The relationship-type settings are a table section with search, sorting and a row actions menu; an in-use delete opens an information dialog and a duplicate name is reported on the Name field. The `parentExists` answer no longer carries `existingParent`. Added TC-CRM-REL-013.
- 2026-12-14: The Relationships tab follows the page's record edit access (`canEditCompany`). Relationship types are loaded page by page (the tab asks for the viewed company's organization through the new `organizationId` filter), and the type list is never cached. Pre-implementation findings are restated as implementation decisions D1–D10; TC-CRM-REL-011 and the read batch constant match the code.
- 2026-12-04: The Relationships tab count resets when the viewed company changes. TC-CRM-REL-005 checks that the companies `exactOrganizationId` filter never widens the caller scope. The relationship OpenAPI descriptions list `company_link_changed`. The settings placeholder shows only while the granted features are loading.
- 2026-12-04: The company picker sends the organization to the server as the `exactOrganizationId` filter of `GET /api/customers/companies` instead of filtering a page in the browser. Locked type rows are re-read from the database. A header-less edit that races a type change answers `company_link_changed` instead of the undo message. The relationship-type settings keep a placeholder while the granted features load, and the delete trigger uses the `destructive-ghost` button.
- 2026-12-04: The add dialog offers only companies from the viewed company's organization. A concurrent edit of a relationship answers the standard optimistic-lock conflict before the replay check. The type settings ignore a late answer from an earlier organization. The settings section is hidden without `customers.companies.view`. The remove row action uses the id `delete`.
- 2026-12-02: Adding several companies reports each result. The add flow writes in the viewed company's organization and lists only that organization's types. Live events refresh the tab only when they involve its company. The hierarchy group is hidden when it is empty. Undo of a relationship delete after a company delete answers `companyNotFound`. Undo of a type create refuses after a later change. Known gaps are listed under Implementation Status.
- 2026-12-02: Implemented all three phases (see Implementation Status). Added `company_link_pair_changed` (a `PUT` that names companies outside the stored pair) and `company_link_replay_conflict` (undo or redo after the row changed since the logged action).
- 2026-11-29: Aligned with the hierarchy spec revision: the Relationships tab sits after the hierarchy capability's `hierarchy` tab (icon `GitBranch`) when both ship; the read-only corporate group consumes only the hierarchy GET contract.
- 2026-11-14: Added the frontend architecture contract for both UI routes (client leaves and their guardrails, server-side data owners, no new provider/dependency, client-root growth limits, 5/10 KiB gzip route budgets, hydration/keyboard tests, `yarn check:client-boundaries` and bundle evidence), wired into the Phase 1 and Phase 3 implementation steps.
- 2026-11-14: Renamed the entities to `CustomerCompanyLinkType` / `customer_company_link_types` and `CustomerCompanyLink` / `customer_company_links` (with matching routes, commands, events, i18n and files), so nothing collides with the classification spec's `CustomerCompanyRelationshipType`; dropped the "Corporate group" seed and made `CustomerCompanyProfile.parentCompanyId` the only corporate parent, shown read-only from the hierarchy route, with descriptive `parent_child` link types kept separate. Added TC-CRM-REL-012 and the matching risk, edge-case and implementation-plan entries.
- 2026-11-14: Complete-set per-company read: the route walks the whole candidate set in bounded keyset batches, so `search`, the type filter, `total` and pagination cover every saved relationship; the read is bounded by an explicit write-side cap of 2,000 active relationships per company (`409 cardinalityLimit`).
- 2026-10-26: Type-change semantics on `PUT` (`directionRequired`, recomputed `dependency_type` and pair order); lock ordering for types and company rows (company-delete race, #7613); type-side lock serialization; undo-of-update re-validation; `excludeIds` instead of `clientFilter`, and a single-parent check in the confirm handler; in-memory search because `display_name` is encrypted; consequences of the company hard delete for undo; DB `CHECK` for canonical order; `usageCount` via `afterList`; both company ids in the event payload; translated seeds; precise ACL wording; in-use integration case moved to Phase 2 (TC-CRM-REL-010).
- 2026-10-26: Initial spec. Open Questions resolved: per-side labels for `parent_child`; dedicated types table; block cycles and allow one parent per type; reject duplicates; no extra relationship fields; block deleting a type in use; v2 company page only; seed default types; flat list (tree view deferred).
