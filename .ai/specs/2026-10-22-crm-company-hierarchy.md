# CRM company hierarchy

**Date:** 2026-10-22 · **Revised:** 2026-12-03 · **Status:** Implemented · **Issue:** [#7700](https://github.com/open-mercato/open-mercato/issues/7700)

## 📝 TLDR

Add an optional parent company to the customers company aggregate (`customer_companies.parent_company_id`). Users pick it in the company create form and the v2 detail form, and see ancestors plus direct children in a **Hierarchy** tab on the v2 company page. Parents describe organizational structure only: they do not grant permissions, merge contacts, roll up revenue, inherit classifications or create legal liability. The capability ships independently of classification, identifiers, contact points and deal line items.

> **Simplification (2026-12-01).** Review rounds had hardened the design with edge-transition logging, replay reconciliation, ownership-mismatch handling and corruption diagnostics. On 2026-12-01 the implementation was reduced to the catalog category-tree model (`catalog/lib/categoryHierarchy.ts`): one advisory lock per tenant and organization, validation under that lock, and the parent treated as an ordinary snapshot field for audit and undo. On 2026-12-03 the API contract was realigned with the original 2026-10-22 spec: the lock wait is bounded, delete takes the lock, cycles and replay failures return 409 `company_hierarchy_conflict`, an unknown parent returns 404, the detail `profile` carries `parentCompanyId`, and the picker labels inactive companies.

Deliberate differences from the 2026-10-22 spec:
> - Snapshots are not captured under the lock, so there are no interleaved audit tests; an undo restores the parent from its snapshot and can overwrite another user's later reparent, as it already does for every other company field.
> - Data corrupted by manual SQL (broken hops, stored cycles, cross-scope edges) is not diagnosed with a repair-needed error; reads stop at the first ineligible row and writes reject such a parent as not found.
> - The index is `(parent_company_id, tenant_id, organization_id)`, not `(tenant_id, organization_id, parent_company_id)`: the restrict FK check looks rows up by `parent_company_id` alone, so it must lead.
> - Children are ordered by `created_at, id`, not by name, because names can be encrypted.
> - Browser tests do not cover 100+ children, keyboard cancel or the stale-save conflict; the delete/attach race and the lock timeout are covered at the API level.

## Resolved assumptions

| ID | Question | Decision |
|---|---|---|
| H1 | Separate capability? | Yes. A company can choose a parent without any classification or consent migration. |
| H2 | Does parentage imply permissions? | No. Access stays scoped to the current tenant and organization; nothing is inherited. |
| H3 | Deleting a parent with children? | Delete and create-undo return the existing `422 COMPANY_HAS_DEPENDENTS`, now listing child companies. The `ON DELETE RESTRICT` FK is the database backstop. Children are never detached silently. |
| H4 | Depth and width limits? | Depth = number of ancestors (a root has 0); maximum 32, including the deepest node of a moved subtree. Children are paginated (default 20, max 100). No whole-tree download. |
| H5 | Concurrency primitive? | A transaction-scoped `pg_advisory_xact_lock` per tenant + organization inside the command's transaction, as in the catalog category tree, waiting at most 5 seconds (`lock_timeout`); a timeout is a retryable 409 `company_hierarchy_conflict`. |
| H6 | Child order? | `created_at asc, id asc` on `customer_entities`, paginated in SQL; names are encrypted, so SQL cannot order by them. |

## 📝 Overview and Problem Statement

`CustomerCompanyProfile` had no parent company field. Overloading person-company links, or storing a parent in a custom text field, would lose referential validation and allow cycles. [Salesforce](https://trailhead.salesforce.com/content/learn/modules/accounts_contacts_lightning_experience/understand-account-and-contact-relationships-lightning) treats parent-account hierarchies and account/contact relationships as distinct concepts; Open Mercato adopts the same separation with its existing aggregate and scoping rules.

## 📝 Proposed Solution

Company create/update accept `parentCompanyId`, pointing to another live company (a `customer_entities` row with `deleted_at is null` and a `customer_companies` profile) in the same tenant **and** organization. The command layer enforces the invariants, so every writer (API, AI tools, workflows, undo/redo) is covered:

- **Key omitted:** parent unchanged.
- **`null`:** parent cleared, without lock or validation.
- **A UUID:** if it differs from the stored value, the command takes the lock, validates and writes it; the same value is a no-op for the edge.

Rejected: a free-text parent name (no stable target), a generic graph service (unnecessary for one-parent trees), automatic roll-ups (accounting and permission semantics). Typed company-to-company relationships belong to `2026-10-26-crm-company-relationships.md`, which reads this field through the hierarchy GET.

## 📝 Architecture

All code stays in `packages/core/src/modules/customers`. No cross-module ORM relation, DI service, package or production dependency is added.

### Hierarchy helper (`lib/companyHierarchy.ts`)

- `lockCompanyHierarchy(em, { tenantId, organizationId }, translate)`: sets `lock_timeout` to `COMPANY_HIERARCHY_LOCK_TIMEOUT_MS` (5,000) for the transaction, runs `select pg_advisory_xact_lock(hashtextextended(?, 0))` with key `customers:company-hierarchy:<tenantId>:<organizationId>` (lower-cased), then restores the previous `lock_timeout`. The lock is released at commit or rollback. A timeout (SQLSTATE `55P03`) becomes `409 { error, code: 'company_hierarchy_conflict' }` with `…errors.busy`; other errors are rethrown.
- `assertValidCompanyParent(em, { childId, parentId, tenantId, organizationId, translate, restoring? })`: see Validation.
- `loadCompanyAncestorIds(em, { companyId, tenantId, organizationId })`: ancestor IDs root-first, without the company.
- `listCompanyChildren(em, { companyId, tenantId, organizationId, page, pageSize })`: one page of direct child IDs (`created_at, id`) plus the total.
- `COMPANY_HIERARCHY_MAX_DEPTH = 32`, `COMPANY_HIERARCHY_LOCK_TIMEOUT_MS = 5000`, `COMPANY_HIERARCHY_CONFLICT_CODE = 'company_hierarchy_conflict'`.

Queries are parameterized SQL over a scoped company set (a `customer_companies` row with the given `tenant_id`/`organization_id` joined to a live `customer_entities` row) and return IDs only; callers decrypt names.

### Where the lock is taken

Commands call a private `applyCompanyParent(em, profile, company, parentId, restoring?)` inside their transaction; undo and redo pass `restoring: true`. `undefined` (key omitted or legacy snapshot) or a value equal to the stored one does nothing; `null` clears without a lock; any other value takes the lock, validates and assigns.

| Path | Where it runs | Parent source |
|---|---|---|
| `customers.companies.create` execute | first phase of the existing `withAtomicFlush(..., { transaction: true })` | input |
| `customers.companies.create` redo | first phase of a `withAtomicFlush` transaction after the entity and profile are restored in memory | `snapshotAfter.profile.parentCompanyId` |
| `customers.companies.update` execute | first phase of the existing `withAtomicFlush` transaction, before scalar assignments | input |
| `customers.companies.update` undo | a small `em.transactional` that runs before the rest of the undo | `before.profile.parentCompanyId` |
| `customers.companies.delete` undo | first phase of the restore's `withAtomicFlush` transaction | `before.profile.parentCompanyId` |
| `customers.companies.delete` execute | first statement of its transaction, before the existing `PESSIMISTIC_WRITE` row lock, then the child count | — |
| `customers.companies.create` undo | first phase of its `withAtomicFlush` transaction, before the child count | — |

Delete takes the lock before its row lock so that an attach (lock, then a key-share lock on the parent row through the FK) and a delete (lock, then the row lock) always acquire them in the same order. Edits that omit the key, and clears, never take it.

### Validation (`assertValidCompanyParent`)

Runs under the lock for a non-null `parentId`; IDs are compared lower-cased. Every failure carries `fieldErrors: { parentCompanyId }`.

1. `parentId === childId` → 400 `customers.companies.hierarchy.errors.self`.
2. A recursive query walks from the parent up through `parent_company_id` within the scoped set, with a visited-path array and at most 32 hops. An empty result (missing, soft-deleted, a person, no company profile, other organization or tenant) → 404 `errors.parentNotFound`; these cases are indistinguishable. When `restoring` (undo/redo), the same case is 409 `company_hierarchy_conflict`.
3. `childId` in the parent's chain → 409 `company_hierarchy_conflict` with `errors.cycle`.
4. When `childId` exists, a second recursive query measures the child's subtree height through `customer_companies.parent_company_id` in the same tenant and organization (soft-deleted entities count, which is conservative). `chainLength + subtreeHeight > 32` → 400 `errors.depth` (`{{max}}` = 32), where `chainLength` counts the parent and its ancestors.

Walks stop at the first ineligible row or revisited ID and do not report stored corruption.

## 📝 Data Models

| Owner | Property / column | Definition |
|---|---|---|
| `CustomerCompanyProfile` / `customer_companies` | `parentCompanyId` / `parent_company_id` | `@ManyToOne(() => CustomerEntity, { fieldName: 'parent_company_id', nullable: true, mapToPk: true, deleteRule: 'restrict', updateRule: 'cascade' })`, typed `string \| null`, default `NULL`. A same-module self-relation; the value is the entity UUID. |
| `customer_companies` | index | `customer_companies_parent_company_idx` on `(parent_company_id, tenant_id, organization_id)`, serving the FK check (which filters on `parent_company_id` only) and scoped child lookups. |

`Migration20261129120000_customers` adds the nullable column, FK `customer_companies_parent_company_id_foreign` (`on update cascade on delete restrict`) and the index; `down()` drops the constraint and index (`if exists`) and the column. The module snapshot records the FK with `deleteRule: "restrict"`.

**Identifier rule:** every hierarchy identifier crossing an API, index or UI boundary is a `CustomerEntity.id`, never a `CustomerCompanyProfile.id`. Parent names are never copied into a column.

### Snapshots, undo and deletion

- `CompanySnapshot.profile` gains an optional `parentCompanyId?: string | null`, filled by `loadCompanySnapshot`. The parent is part of the normal before/after snapshots, so audit diffs show it and undo/redo restore it like any other field. Public command results are unchanged.
- **Update undo** restores `before.profile.parentCompanyId` first, in its own transaction. If that parent is no longer valid the undo fails with 409 `company_hierarchy_conflict` (400 for depth) and nothing changes; otherwise the rest of the undo runs as before. **Update redo** re-executes the logged input.
- **Delete undo** and **create redo** restore the parent inside the restore transaction; an invalid parent fails the whole replay with 409 `company_hierarchy_conflict` (400 for depth). Undoing a child's delete while its parent is deleted is refused with `parentNotFound` (409) until the parent's delete is undone.
- **Legacy snapshots** without the key leave the stored parent alone. An update undo whose company was deleted in the meantime recreates it as a root (that path rebuilds the company outside the normal restore); delete undo and create redo restore the parent.
- **Update undo atomicity.** The parent restore commits in its own transaction before the rest of the update undo. The existing update undo already restores the entity, profile, tags, links and custom fields across several flushes without one transaction, so a later failure can already leave a partial undo; the parent adds no new failure class, and the later steps never change hierarchy edges.
- **Delete** (physical) takes the hierarchy lock and then counts, after its existing `PESSIMISTIC_WRITE` row lock, the profiles in the company's tenant and organization whose `parent_company_id` is the company. `CompanyDeleteBlockerCounts` gains `childCompanies`, and `buildCompanyHasDependentsError` adds `customers.companies.delete.blockers.childCompanies` ("child companies ({{count}})"). Status 422 and code `COMPANY_HAS_DEPENDENTS` are unchanged. **Create undo** runs the same count and returns the same 422.
- A delete racing a concurrent attach is serialized by the lock: either the delete wins and the attach gets 404, or the attach wins and the delete gets the 422. A writer bypassing the commands can still reach the FK, which writes no orphan edge.

### Events, index and cache

Existing company CRUD side effects run unchanged for the company whose row changed; no events are published for other companies and payloads are unchanged. The command bus invalidates the companies CRUD cache after every execute and undo, so filtered child lists refresh. The detail cache key gains a `hierarchy:<parentId|root>` segment. The hierarchy GET is not cached and there is no realtime contract.

## 📝 API Contracts

| Route | Change |
|---|---|
| `POST /api/customers/companies` | Optional `parentCompanyId: uuid \| null` (`companyParentIdSchema`, lower-cased). |
| `PUT /api/customers/companies` | Optional `parentCompanyId: uuid \| null`; `null` clears. Also accepted as `profile.parentCompanyId` (a flat key wins). |
| `GET /api/customers/companies` | Optional `parentCompanyId: uuid` filter through a `company_hierarchy` left join (`customer_companies.entity_id = id`) on both the normal list and the advanced-filter query path (a fresh joins array per consumer), applied before pagination, count and CSV export. Items gain `parent_company_id: uuid \| null` and `is_active: boolean`. |
| `GET /api/customers/companies/[id]` | `profile.parentCompanyId: uuid \| null` (stored value), plus top-level `parentCompanyId` (same value) and `parentCompany: CompanyRef \| null` (resolved as a live company in the company's tenant and organization). |
| `GET /api/customers/companies/[id]/hierarchy` | New read-only route (below). |
| `DELETE /api/customers/companies` | The 422 description mentions child companies. |

`CompanyRef = { id, displayName, isActive, updatedAt }` (`updatedAt` is the aggregate version, ISO string).

**Hierarchy GET.** Query `page` (1–1,000,000, default 1) and `pageSize` (1–100, default 20). Response `{ company, parent, ancestors, children, page, pageSize, total }`: `ancestors` are root-first and end with the direct parent (at most 32); `parent` is that last element or `null`; `children` are live direct children in the target's tenant and organization ordered by `created_at, id`, and `total` counts them. The target, ancestors, child page and count are read in one read-only `REPEATABLE READ` transaction, and names are hydrated with one scoped `findWithDecryption` per set, independent of `pageSize`.

**Scope and guards.** The route resolves the target like the detail route (`resolveOrganizationScopeForRequest`, `resolveCustomerDetailTenantScope`, `findOneWithDecryption`, `denyCustomerDetailReadAsNotFound`). Missing companies, other tenants, unreadable organizations, explicitly empty organization scopes and non-company entities all return the same 404. Following queries are pinned to the target's stored tenant and organization. It requires `customers.companies.view`; writes reuse `customers.companies.manage` and use the company's stored scope (or the validated create scope) for the lock key and validation.

### Status and error codes

Translation keys (five locales): `customers.companies.hierarchy.errors.{self,parentNotFound,cycle,depth,busy}`, `customers.companies.delete.blockers.childCompanies`, `customers.companies.detail.tabs.hierarchy`, `customers.companies.form.parentCompany.*` and `customers.companies.hierarchy.*` (empty state, load error, breadcrumb label, columns, open action).

| Condition | Status | Body |
|---|---|---|
| `parentCompanyId` not a UUID | 400 | Zod validation body |
| Hierarchy GET: invalid `page`/`pageSize` | 400 | `{ error, details }` |
| Hierarchy GET: non-UUID `[id]` | 400 | `{ error }` |
| Hierarchy GET: unauthenticated / missing view feature | 401 / 403 | `{ error }` |
| Self-link | 400 | `{ error, fieldErrors: { parentCompanyId } }` (`…errors.self`) |
| Parent missing, soft-deleted, not a company, or in another organization or tenant | 404 | same shape (`…errors.parentNotFound`) |
| Submitted edge would create a cycle | 409 | `{ error, code: 'company_hierarchy_conflict', fieldErrors: { parentCompanyId } }` (`…errors.cycle`) |
| Depth would exceed 32, including the moved subtree | 400 | `{ error, fieldErrors: { parentCompanyId } }` (`…errors.depth`) |
| Update undo, delete undo or create redo whose snapshot parent is gone or now forms a cycle | 409 | `company_hierarchy_conflict` body; nothing restored |
| Create, update, delete, create undo or a replay waits more than 5 s for the organization's hierarchy lock | 409 | `{ error, code: 'company_hierarchy_conflict' }` (`…errors.busy`); retry |
| Stale `updatedAt` on update/delete | 409 | existing optimistic-lock body (a different `code`, so the UI conflict bar does not treat hierarchy conflicts as stale edits) |
| Delete or create-undo of a company with children | 422 | `COMPANY_HAS_DEPENDENTS` with the child-companies blocker |
| Hierarchy GET on a missing or unreadable company | 404 | existing not-found body |

## 📝 UI/UX and Frontend Architecture Contract

- **Picker** (`components/detail/ParentCompanySelectField.tsx`, a first-class form column, never a `cf_*` field): searches `/api/customers/companies?search=…&pageSize=20` (search tokens, so encrypted names work), debounced, aborting the previous page loop on a new query. It drops the current company and candidates from another organization, keeps inactive companies selectable with an "Inactive" badge, pages until it has 20 eligible results (at most 5 pages, then a "refine your search" hint) and sorts by name. The initial label comes from the detail `parentCompany`; an unresolved stored parent shows "Unavailable company". A clear button sends `null`; on the create form, changing the organization clears a chosen parent. A load failure shows an inline error distinct from "no results" and reports a fixed telemetry code without the search text.
- **Placement:** the shared factories (`createCompanyFormFields`, `createCompanyFormGroups`, `createCompanyEditFields`, `createCompanyDaneFiremyGroups`) add the field only with `includeParentCompany: true`: the `profile` group on the create page and `businessProfile` on the v2 page. Other users of the factories (such as the sales quick-create dialog) are unchanged.
- **Payload wiring:** `CompanyOverview` gains `parentCompanyId` and `parentCompany`. `buildCompanyPayload` sends the lower-cased id when set. `buildCompanyEditPayload` gains an optional `options?: { initialParentCompanyId?: string | null }` and sends `parentCompanyId` (id or `null`) only when it differs from that value; without `options` the key is never sent. Server field errors render inline through `CrudForm`.
- **Hierarchy tab:** `'hierarchy'` joins `COMPANY_DETAIL_TAB_IDS` (so `?tab=hierarchy` deep-links) and the tab list right after People, icon `GitBranch`. The v2 page renders `CompanyHierarchySection` (`{ companyId; refreshKey?; onSetParent?; isSaving? }`) and bumps `refreshKey` after its own save. It shows a breadcrumb (ancestors root-first, linked, then the current company; stacked on narrow screens), a `DataTable` of children (page size 20, name, status, `open` action; a page past the end moves back to the last page), `LoadingMessage`, inline `ErrorMessage`, and `TabEmptyState` when there is no parent and no children. The empty state explains where the relationship is managed. Eligible editors can open the existing Parent company picker directly, even when the form or Business profile section is collapsed. To add a child, edit that child’s parent. Only the company form saves changes.
- The legacy `companies/[id]` page is unchanged and never sends `parentCompanyId`. The relationships spec depends only on the hierarchy GET and the v2 `businessProfile` group.
- Strings live in all five customers locales; semantic tokens only; `readApiResultOrThrow`, no raw `fetch`; no new providers or dependencies; both leaves stay under 300 LOC.

## 📝 Migration and Backward Compatibility

- **Additive DB change:** nullable column, FK and index. Existing rows stay `NULL`; parents are never inferred.
- **Additive API change:** a new optional request key, new response fields (`parent_company_id` and `is_active` on list items; `profile.parentCompanyId`, `parentCompanyId` and `parentCompany` on detail), a list query parameter and a new route. Nothing removed or renamed.
- **Behavior change:** `422 COMPANY_HAS_DEPENDENTS` can also be caused by child companies (same status, code and body shape). Company delete can return 409 `company_hierarchy_conflict` when the organization's hierarchy lock is busy for more than 5 s. Event IDs and payloads are unchanged.
- **Rollout and rollback:** old binaries ignore the column, so a rolling deploy is safe. To roll back, redeploy the previous version and keep the migration; an old instance ignores `parentCompanyId` writes and the list filter, returns 404 for the hierarchy GET, and fails a parent delete on the FK instead of the 422. `UPGRADE_NOTES.md` ("CRM company hierarchy (#7700)") documents the migration, API additions, the 422 and rollback.

## 📝 Risks & Impact Review

| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| Concurrent reparents create a cycle | High | Every write setting a new non-null parent takes the per-organization advisory lock and validates under it. | Direct SQL writes are unsupported and not diagnosed. |
| Parent deletion strands children | High | Delete and create undo take the hierarchy lock before the child count; restrict FK as the backstop. | Writers bypassing the commands reach the FK error. |
| Hierarchy exposes another organization | High | Detail-route scope sequence; every walk and lookup pinned to the target's tenant and organization. | List/detail return the stored parent UUID as-is; only an out-of-band write could expose an opaque foreign UUID, never its data. |
| Undo overwrites a later reparent | Medium | Undo validates the snapshot value; same semantics as every other company field. | Accepted trade-off. |
| Lock waits hold pooled connections | Medium | Only writes setting a new non-null parent, replays restoring one, and company deletes take the lock, for one transaction; waits stop after 5 s with a retryable 409. | Deletes in one organization now serialize with each other and with reparents. |
| Wide subtrees slow the depth check | Low | One recursive statement bounded to 33 levels, indexed on `(parent_company_id, tenant_id, organization_id)`. | Row count grows with subtree width while the lock is held. |
| Every company list query joins `customer_companies` (alias `company_hierarchy`), also without `?parentCompanyId=` | Low | 1:1 join on the unique `entity_id`, same pattern as the existing tag join. | Totals unaffected. |
| Detail route bundle grows | Low | Picker and Hierarchy tab are small. | About 7.5 KiB gzip on the backend route chunk, measured against the base build. |
| Large trees overload the UI | Low | SQL pagination, page-only decryption, no whole-tree download. | None known. |

## 🧪 Integration and Test Coverage

Integration tests create fixtures through the API and clean them up: `__integration__/TC-CRM-7700-company-hierarchy.spec.ts` (API) and `TC-CRM-7700-company-hierarchy-ui.spec.ts` (UI; fails on hydration errors).

| ID | Scenario and assertion |
|---|---|
| HIER-001 | Create with a parent; detail `parentCompanyId`, `profile.parentCompanyId` and `parentCompany` use the entity id; a parent soft-deleted out of band → id kept, `parentCompany: null`. |
| HIER-002 | Set, change and clear advance `updatedAt`; re-sending the same parent (also upper-cased) leaves it; a stale version → 409; a name-only PUT keeps the parent. |
| HIER-003 | PUT back the detail fields and `profile` keeps the parent; `profile.parentCompanyId` replaces it. |
| HIER-004 | Self-link (also upper-cased) → `self`; a person, unknown id, sibling-organization or foreign-tenant company → 404 `parentNotFound` on create and update. |
| HIER-005 | A→B then B→A → 409 `company_hierarchy_conflict` (`cycle`); neither company changes. |
| HIER-006 | Child under depth 31 → 201, under depth 32 → `depth`; a two-level subtree moves under depth 29 but not 30. |
| HIER-007 | `?parentCompanyId=` with advanced filters, `?ids=`, pagination totals and CSV; another organization's parent → empty; both parents' lists track a move and its undo. |
| HIER-008 | Ancestors root-first ending at `parent`, inactive parent flagged, children paged by `created_at, id` with `total`. |
| HIER-009 | Sibling-organization and foreign-tenant companies → same 404 as an unknown id; no view feature → 403; `pageSize=101` → 400. |
| HIER-010 | Delete of a parent → 422 naming child companies; succeeds after the child's parent is cleared. |
| HIER-011 | With the advisory key held, A→B and B→A both block (`pg_blocking_pids`); after release one 200 and one 409 `cycle`. |
| HIER-012 | With the advisory key held, a parent delete and a child create under it both block; after release either the delete wins (create → 404) or the create wins (delete → 422). |
| HIER-013 | With the advisory key held elsewhere, a reparent returns 409 `company_hierarchy_conflict` (`busy`) after 5 s and changes nothing; it succeeds after release. |
| HIER-014 | Update undo restores the previous parent and redo reapplies it; an undo that would now form a cycle → 409, nothing restored. |
| HIER-015 | Undo parent delete then child delete restores the edge; undoing the child first → 409 `parentNotFound`, child stays deleted; create undo of a parent that gained a child → 422. |
| HIER-017 | A view-only user reads the hierarchy and gets 403 on POST/PUT with `parentCompanyId`. |
| HIER-UI-001 | Create page: search beyond the first 20 suggestions, pick, create; parent shown in the v2 form and the breadcrumb. |
| HIER-UI-002 | A name-only save omits `parentCompanyId`. Change and clear with Cmd/Ctrl+Enter. Open the parent picker from the empty state, then press Escape to return focus without writing. Check the inline cycle error from the 409. |
| HIER-UI-003 | `?tab=hierarchy` deep link, child pagination past 20, stacked breadcrumb at 390 px, `open` navigates to a child. |

Unit tests (jest): `lib/__tests__/companyHierarchy.test.ts` (bounded lock and restored `lock_timeout`, timeout → 409, other errors rethrown, lock key, null clear, self, not found, cycle, scoped queries, ancestor order, child paging); `commands/__tests__/companies.hierarchy.test.ts` (lock only for a new non-null parent, delete and create undo locking before the child count and the row lock, 404 and replay 409 statuses, version bump, no writes on an unknown parent, audit snapshots, child blockers, update undo/redo, legacy snapshots, failed undo changes nothing, delete undo and create redo restore the parent); `api/companies/__tests__/` (`hierarchy.route`, `listJoin.parentCompanyId`, `detail.parentCompany`, `payload.parentCompanyId`); `components/detail/__tests__/` (`ParentCompanySelectField` including the inactive badge, `CompanyHierarchySection`), plus `formConfig`, `CompanyDetailTabs` and v2 `page` tests; `migrations/__tests__/Migration20261129120000_customers.test.ts` and `.integration.test.ts` (up → down → up, gated by `OM_PG_INTEGRATION=1`).

## Final Compliance Report — 2026-12-01

Nine spec council rounds (2026-11-29) and thirteen implementation review rounds (2026-11-29 to 2026-12-01) preceded the simplification, which removed most of the hardening they added. On 2026-12-03 the API contract was realigned with the original 2026-10-22 spec; the remaining differences are listed in the TLDR. The contract above matches the code. No cross-module ORM relation, new dependency or contract break; changes are additive except the extended 422 blocker list and the busy 409 on delete.

## Changelog

- 2026-10-22 — Initial autonomous specification.
- 2026-11-29 — Spec council rounds 1–9: in-transaction advisory lock, restrict FK, child blockers, top-level detail fields, child order, send-when-changed edit payload, status table and tests; later rounds added bounded lock waits, edge-transition logging and replay reconciliation. Approved for implementation.
- 2026-11-29 — Phases 1–5 implemented; implementation review rounds 1–3 (scoped child counts, opt-in picker in shared form factories, translated errors).
- 2026-12-01 — Implementation review rounds 4–13: ownership-mismatch handling, profile and parent row locks, `truncated` hierarchy responses, a PostgreSQL helper suite and an operator repair runbook.
- 2026-12-01 — Simplification to the catalog category-tree model: unbounded advisory lock only when setting a new non-null parent; all validation failures are 400 field errors; the parent is an ordinary snapshot field restored by undo/redo. Removed the busy/conflict/changed 409s, `lock_timeout`, caller-transaction refusal, row and key-share locks, edge-transition logging and warnings, ownership-mismatch handling, `truncated`, the PostgreSQL helper suite and the repair runbook. Spec rewritten to match the code; status Implemented.
- 2026-12-03 — Realigned the API contract with the 2026-10-22 spec: 5 s bounded lock wait with a retryable 409 `company_hierarchy_conflict`; delete and create undo take the lock (delete before its row lock); cycles and failed replays return 409 `company_hierarchy_conflict`, an unknown parent 404; `profile.parentCompanyId` on detail; `is_active` on list items and an inactive badge in the picker; index on `(parent_company_id, tenant_id, organization_id)`. Added HIER-012 (delete/attach race) and HIER-013 (lock timeout). Remaining deliberate differences are listed in the TLDR.
- 2026-12-01 — Review round 15 on the simplified design: a reparent applies the parent and the version bump in one flush, so it locks the company row before the profile row, like delete; list items without a profile return `parent_company_id: null`; tests for create-redo locking and rejection and for the status column; upgrade note for the new `hierarchy` tab id. Declined: a fully transactional update undo (the undo was already non-atomic), ownership-mismatch filtering and two-writer version races (removed by design; the same as every other entity), an end-to-end create-redo-after-parent-delete test (unit and delete-undo integration tests cover it), and lazy-loading the tab (about 7.5 KiB).

- 2026-12-22 — Documented the permission-aware shortcut from an empty Hierarchy tab to the existing parent picker (#13834).

## 📋 Phasing and Implementation Plan

1. **Schema and helper.** Entity property and index, migration and snapshot, `lib/companyHierarchy.ts` with unit tests.
2. **Commands.** `applyCompanyParent` in create, update, update undo, delete undo and create redo; child blocker on delete and create undo; snapshot field; translations; command tests.
3. **API.** Validators, PUT normalizer key, list join on both query paths, list and detail fields, hierarchy route, OpenAPI; API integration tests.
4. **UI.** Picker and opt-in form wiring, Hierarchy tab and section, five locales; render and UI integration tests.
5. **Release.** `UPGRADE_NOTES.md` entry and the configured validation commands. No local `db:migrate` without explicit authorization.
