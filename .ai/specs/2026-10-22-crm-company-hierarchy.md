# CRM company hierarchy

**Date:** 2026-10-22 · **Status:** Implemented (pending upstream review) · **Issues:** [#8389](https://github.com/open-mercato/open-mercato/issues/8389) (feature request), [#7700](https://github.com/open-mercato/open-mercato/issues/7700) (CRM field model, closed)

## 📝 TLDR

Add an optional parent company to the existing customers company aggregate, with a parent picker and bounded ancestor/child navigation. Parents describe organizational structure; they do not grant permissions, merge contacts, roll up revenue, inherit classifications, or create legal liability. This capability ships independently of classification, identifiers, contact points, and deal line items.

## Resolved assumptions (autonomous defaults)

| ID | Question | Default and rationale |
|---|---|---|
| H1 | Is hierarchy a separate capability? | Yes. A company can choose a parent without any classification or consent migration. |
| H2 | Does parentage imply permissions or shared ownership? | No. Read and mutation access remain scoped to the current organization and tenant; no inheritance. |
| H3 | What happens when a parent with stored child references is deleted? | Extend existing company-dependency rejection for every persisted child profile, including inactive/soft-deleted rows. Require explicit reparent/unlink or the existing child-delete operation first; never silently detach children. |
| H4 | How large can a hierarchy become? | At most 32 ancestors, direct children paginated at 100. A simple tree/list is enough; no graph library or whole-tree download. |
| H5 | Which writes take the topology lock? | Only writes that can change topology: create with a non-null parent, update whose payload carries a `parentCompanyId` that differs from the stored parent (an unlocked pre-read; the comparison is repeated under the lock), every company delete, create-undo (it deletes), and create-redo / delete-undo / update-undo whose snapshot restores a parent. Updates without the key, or re-sending the current parent (the edit form always sends it), keep their existing transaction, so unrelated edits and imports are never serialized. A concurrent reparent between the pre-read and the write bumps `updatedAt`, so the stale edit still hits the optimistic lock. |
| H6 | How are children ordered? | `created_at ASC, id ASC`. `customer_entities.display_name` is encrypted at rest, so a name order would need every child decrypted per page. Creation order is stable, SQL-pageable and index-backed. |
| H7 | What does "at most 32 ancestors" mean for a moved subtree? | No company may have more than 32 ancestors. Attaching company C under P requires `ancestors(P) + 1 + height(subtree of C) ≤ 32`, where height counts levels below C. |
| H8 | Roll-up views (deals/contacts of all descendants, requested in #8389)? | Out of scope. Parentage stays descriptive; roll-ups are a follow-up that can build on the bounded descendant query. |

## Pre-implementation audit — 2026-12-02

Audited against `upstream/main` `8f477e3f83`; no open PR implemented the hierarchy (#8007 was a closed spec PR; #8389 is the open feature request). Findings and resolutions:

| # | Finding | Resolution |
|---|---|---|
| 1 | Detail → `PUT` round-trips send `profile: {...}`; `normalizeCompanyProfilePayload` rejects unknown profile keys, so `profile.parentCompanyId` would turn every round-trip into a 400. | Accept `parentCompanyId` in the profile allow-list (top-level value wins, as for other keys). |
| 2 | An FK written only in migration SQL is not in ORM metadata, so the next `yarn db:generate` would try to drop it. | Declare it as `@ManyToOne(() => CustomerEntity, { mapToPk: true, fieldName: 'parent_company_id', nullable: true, deleteRule: 'restrict' })` (same pattern as ledger lines): the property stays a plain UUID string and the FK lives in metadata and snapshot. |
| 3 | Lock-held "immutable snapshots" had no carrier: `prepare`/`captureAfter` run outside the command transaction, and the result object is the only thing `buildLog` sees. | Topology writes load full before/after snapshots with the lock's `txEm` and pass them to `captureAfter`/`buildLog` through a module-private `WeakMap` keyed by the result object, so they are never serialized into HTTP responses. Non-topology writes keep the existing unlocked snapshots. |
| 4 | Error contract for lock failures was prose only. | Lock `deadline` / `transient_db` → `409 { code: 'company_hierarchy_conflict' }` (retryable; contention and a transient database failure have distinct messages); `commit_unknown` → `503 { code: 'company_hierarchy_commit_unknown' }` (re-read before retry). `transient_db` and `commit_unknown` are reported to telemetry; plain contention is not. |
| 5 | Person target / soft-deleted target status was unspecified. | Missing, soft-deleted, non-company and out-of-scope parents are the same `404` with a `parentCompanyId` field error. |
| 6 | Undo payloads written before this feature have no `parentCompanyId`. | A missing key means "leave the parent unchanged"; only an explicit value (including `null`) is restored. |
| 7 | "Inactive parent is labeled inactive" needs the flag on the wire. | `CompanyRef` gains `isActive: boolean` (additive). |
| 8 | The detail page that owns the form is `companies-v2/[id]` (the list links there); the classic page is legacy. | Picker on the create form and the v2 detail form (new `hierarchy` group, existing group IDs unchanged); the Hierarchy section is a new `hierarchy` tab on the v2 page. |
| 9 | Relationships spec (#9503) consumes `GET /companies/{id}/hierarchy` read-only. | Shape kept exactly (`parent`, `ancestors`, `children`, `page`, `pageSize`, `total`); no write path besides the company form; no second parent column. |
| 10 | Undo of a reparent only re-validated the restored parent, so it could silently overwrite a newer reparent by another user. | Update-undo compares the current parent (read under the lock) with the parent its log recorded as the result; if a different writer moved the company since, the undo fails with `409 company_hierarchy_conflict` (replay) and the company is unchanged. Redo of a reparent applies the same rule in the other direction: under the lock it compares the current parent with the parent its log recorded as the starting point and refuses with the same 409 when another writer moved the company after the undo. Redo of an edit whose log carries no parent (it ran without the lock, so it provably kept the parent) replays without `parentCompanyId`, so the parent the edit form re-sent cannot move the company back. Undo of an edit that did not change the parent never touches the parent: an update that ran without the topology lock provably left the parent alone, so its log omits `parentCompanyId` from both snapshots (its unlocked snapshots could otherwise pick up another writer's reparent). |
| 11 | Custom-field writes require a managed transaction lifetime, which `withAtomicFlush` only registers for a transaction it opens; inside the lock it joins the lock transaction, so a create with a parent or a reparent carrying custom fields failed. | `withCompanyHierarchyLock` registers a managed lifetime for the lock's `txEm` and completes it with the real outcome after the lock transaction commits or rolls back, so custom-field writes stay atomic with the topology write and their update events fire only after commit. |

## 📝 Overview and Problem Statement

At audited HEAD `0c886d0a14c02106ff2abc9728be36c04c5a2ccd`, `CustomerCompanyProfile` has no parent company field. Companies already share the `CustomerEntity` aggregate, while people can relate to multiple companies through separate links. Overloading those person-company links or adding parentage to a custom text field would lose referential validation and make cycles possible.

[Salesforce's account/contact relationship guidance](https://trailhead.salesforce.com/content/learn/modules/accounts_contacts_lightning_experience/understand-account-and-contact-relationships-lightning) demonstrates parent-account hierarchies and multiple account/contact relationships as distinct concepts. Open Mercato adopts that separation, using its existing aggregate and scoping rules rather than introducing a separate account module. A rep can find a branch's parent, and an account manager can navigate its direct subsidiaries without seeing another tenant's records.

## 📝 Proposed Solution

Extend company create/update with `parentCompanyId`, pointing to another live company in the same tenant and organization. Show the parent and direct children in company detail. Reject self-links, cycles, inaccessible targets, and excessive depth in the command layer for every writer, including undo/redo and imports. An empty picker sends `null`; an omitted key leaves the relationship unchanged.

Rejected alternatives: a free-text parent name has no stable target; a separate generic graph service is unnecessary for one-parent trees; automatic rollups would introduce independent accounting and permission semantics. Company group segmentation is also different from hierarchy and is not implemented here.

## 📝 Architecture

Keep code in customers: `data/entities.ts`, company validators and commands, company list/detail projections, and a small `lib/companyHierarchy.ts` query/validation helper. No cross-module ORM relation, new DI service, package, or production dependency is required. The existing customer `updatedAt` is the aggregate version even though the new field lives on its company profile.

All topology writers acquire the same bounded transaction advisory lock for `customers_company_hierarchy:<tenantId>:<organizationId>` using the shared `withAdvisoryXactLock` helper. The underscore-only namespace matches that helper's validated key grammar. Pass the request EM and let this helper own the outer transaction; it deliberately creates an isolated transactional fork, so do not wrap it inside an existing domain transaction and assume the transactions are shared. Inside its callback, perform every topology-dependent mutation using the supplied exact `txEm`: re-read target company, proposed parent and ancestor chain, check scope, check the child's optimistic version, then persist and bump the child's aggregate `updatedAt`. Do not fork, call a command helper that forks, or open nested transactions inside the callback. Flush scalar writes before relation queries; the exact-EM multi-phase flush mechanism may be reused without opening another transaction. Emit side effects only after the helper returns successfully. Company delete and its undo/redo also acquire this lock before the dependency check so a concurrent attach cannot race a parent deletion.

A scope lock deliberately serializes infrequent topology writes rather than trying to lock an ancestor set that can change during discovery. Concurrent `A→B` and `B→A` attempts therefore cannot both commit. Lock timeout is a translated retryable conflict, never an unbounded wait. The helper's `commit_unknown` failure is not reported as a definite rollback: return the standard retryable server error and require a fresh record read before retry, using the expected version to avoid blind replay. Read queries remain unlocked.

The validator follows the proposed parent's chain with tenant/org predicates, a visited-ID set and a maximum of 32 ancestors. A cycle or broken existing chain produces a deterministic conflict and leaves the company unchanged. The query must also check the child's deepest descendant depth when moving a subtree; limiting only the parent's chain would allow a valid 32-deep tree to become 60-deep after reparenting. A recursive parameterized query returns IDs/depth only; names are loaded through decryption helpers after authorization.

## 📝 Data Models

| Owner | Property / column | Definition |
|---|---|---|
| `CustomerCompanyProfile` / `customer_companies` | `parentCompanyId` / `parent_company_id` | Nullable UUID pointing to `customer_entities.id`; target must have `kind='company'` in the same tenant and organization. Default `NULL`. |
| Existing customer/profile | `updatedAt` | Profile updates and customer aggregate version advance on an actual topology change; same-value requests preserve normal existing command behavior. |

Add a nullable FK with `ON DELETE RESTRICT` and an index `(parent_company_id, tenant_id, organization_id)`; the FK column leads so the `ON DELETE RESTRICT` check run on every `customer_entities` delete (people included) can use it, and the scoped child lookups use all three columns. The FK prevents physical orphaning; tenant/kind/live-row/cycle checks remain command-level invariants. A company may be inactive but live and still serve as a parent; soft-deleted companies cannot be selected. No parent field exists on person profiles or the generic customer base.

Parent IDs are internal references, not copied PII. Never copy a parent name into a new unencrypted text column. Return parent labels by `findWithDecryption`/`findOneWithDecryption` under caller scope. Hierarchy itself does not expose a company's private interactions or profile beyond existing `customers.companies.view` access.

### Commands, undo and deletion

`customers.companies.create` and `.update` include parentage in before/after snapshots. Capture both authoritative snapshots and their expected aggregate versions using the exact `txEm` while the topology lock is held, before mutation and after the final flush. Return immutable internal snapshots from execute for the existing command logging hooks; never reload authoritative after-state from an unlocked `captureAfter` fork. The existing company `prepare`/`captureAfter` callbacks currently fork separately and must be changed for this path: outside-transaction snapshots can be hints only, not replay authority. Do not serialize these internal snapshots in HTTP responses. Undo/redo restores the previous parent under the same topology lock, current permissions, optimistic/conflict safeguards, and validation. If restoration would now form a cycle or reference an absent parent, return conflict with the company unchanged; never resurrect the parent or rewrite siblings automatically.

Existing `customers.companies.delete` physically removes the company profile and customer entity at this baseline. Preserve that behavior. Reject every persisted direct-child profile reference with existing `422 COMPANY_HAS_DEPENDENTS`, adding a children blocker to the translated explanation; this includes inactive or soft-deleted entity rows that still retain a profile, matching `ON DELETE RESTRICT`. Existing people/deals/staff blockers remain. Deleting a child through the existing command removes its profile/reference and captures its parent in the immutable delete snapshot, so the parent can then be deleted. Recovery is explicit and already supported: undo the parent's deletion first, then undo the child's deletion. Child restore validates its saved parent and reports conflict if the parent is still absent; it does not promise an undefined update-on-deleted-record or restore-with-override API. If the parent's undo is no longer available, automatic child restoration remains blocked and requires an explicitly authorized repair outside this feature. Capture delete/restore snapshots under the same lock as their mutations. Hard purge cannot bypass the FK or dependency policy.

After commit, existing company CRUD/query-index events and cache invalidation refresh the changed child plus old/new parent detail caches. Publish no recursive cascade of company-updated events for unchanged descendants. Undo invalidates the same affected set. Event consumers receive the existing payload shape; any parent ID addition is optional and additive. Audit/replay tests interleave two valid reparentings between execute and command-log publication and verify that each log retains its own locked before/after pair, never the other writer's state.

## 📝 API Contracts

| Route | Change |
|---|---|
| `POST /api/customers/companies` | Optional `parentCompanyId: UUID|null`, same manage guard and create response. |
| `PUT /api/customers/companies` | Optional `parentCompanyId: UUID|null`, company `updatedAt` lock token, same update response plus existing fresh token. |
| `GET /api/customers/companies` | Add nullable `parent_company_id` and `is_active` (the picker labels inactive companies); optional `parentCompanyId` UUID query filters direct children before pagination, count, and export. |
| `GET /api/customers/companies/[id]` | Add `profile.parentCompanyId`; no replacement of existing `company`, `profile`, people or deals fields. |
| `GET /api/customers/companies/[id]/hierarchy` | New read-only route: `{ parent: CompanyRef|null, ancestors: CompanyRef[], children: CompanyRef[], page, pageSize, total }`, with `CompanyRef={id,displayName,isActive,updatedAt}`. Ancestors root-first, maximum 32; direct children default 20/max 100, ordered `created_at ASC, id ASC` (see H6). |

The hierarchy route requires `customers.companies.view`; writes reuse `customers.companies.manage`. Scope derives from auth/selected organization and is applied to every recursive query and relation lookup. Missing/inaccessible target IDs are indistinguishable 404s. Invalid UUID/self-link/depth errors are translated field errors (400); cycles and competing topology changes produce 409 with stable `company_hierarchy_conflict` code; ordinary stale update remains the platform optimistic-lock 409. Parent deletion retains its established 422 response shape/code. All routes export `metadata`/`openApi`; existing CRUD routes keep `makeCrudRoute` and indexing.

The picker uses the companies list search and excludes the current ID; exclusions are UX hints only. Do not send the whole descendant tree to the browser. The server remains authoritative when the user selects a descendant. The new hierarchy GET has no response cache initially; existing company-detail/list caches are invalidated on relevant writes. No cache key can omit tenant/org.

## 📝 UI/UX and Frontend Architecture Contract

Add Parent company to existing company create/detail forms, with a searchable `LookupSelect` and explicit clear action. Inactive companies are labeled in the result list (`rightLabel`) and in the selected value. The detail page has a Hierarchy section showing breadcrumb-like ancestors, current company, and a paginated `DataTable` of direct children. On narrow screens the same navigation becomes a vertical list; no horizontal canvas. Keep existing company form group IDs and injection spots.

Use `CrudForm`, `apiCall` helpers, `LoadingMessage`, `ErrorMessage`, `EmptyState`, semantic tokens, i18n in all five locales, and labeled icons. Existing versions travel through form updates/deletes; non-form mutation actions use guarded mutation/scoped optimistic headers and conflict surfaces. Escape cancels and Cmd/Ctrl+Enter submits dialogs.

| Client ledger / boundary | Reason and guardrail |
|---|---|
| Existing company create/detail client roots | Legacy client-root exception retained; add no directive, global provider or heavy dependency. Existing form host owns save state. |
| `CompanyParentField` client leaf | Debounced searchable selection and dirty state; abort/ignore stale searches on unmount or scope change. |
| `CompanyHierarchySection` client leaf | Child pagination and navigation state; under 300 LOC, fetch bounded pages. |

All server queries stay in API/lib code; neither client leaf imports ORM or recursive SQL. Zero new global bootstrap imports, zero graph libraries, zero new client page roots. Require route hydration and keyboard tests, client-boundary check, plus a production bundle comparison capped at 10 KiB gzip added route code. Investigate any growth above budget; existing large roots must not gain new orchestration logic.

## 📝 Migration and Backward Compatibility

Add the nullable column, FK and index with matching module migration snapshot. All existing companies start with `NULL`; never infer parents from names, domains, tax IDs, addresses or contacts. Existing API payloads and application code behave unchanged. No deprecated API or schema surface is removed and no automatic data reconciliation is required. Rollback leaves the additive column in place; an older app simply ignores parentage. Do not drop the column on rollback or cascade-delete relationships.

## 📝 Edge Cases & Failure Scenarios

An archived but live parent stays selectable and is labeled inactive. A child being deleted while another user attaches it is serialized by the same scope lock. If historical corruption is discovered, fail the attempted topology write and show a repair-needed error, without rendering cross-scope references or looping. If read data changes between hierarchy pages, navigation remains stable by ID and a refresh resolves it. A deleted proposed parent produces 404 without changing the child.

## 📝 Risks & Impact Review

| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| Concurrent reparenting introduces a cycle | High | Scope transaction advisory lock shared by every topology writer and replay. | Direct SQL is unsupported. |
| Parent deletion strands children | High | Existing dependency blocker plus restrictive FK, same lock. | Deleted-child restoration may need repair. |
| Hierarchy exposes another organization | High | Exact scope at every CTE step; inaccessible IDs omitted/rejected, labels decrypted after scope. | No hierarchy-wide visibility inheritance. |
| Large tree overloads UI or DB | Medium | Max depth 32, direct-child pagination, supporting index and bounded query count. | Scope lock serializes rare edits. |

## 🧪 Integration and Test Coverage

Self-contained fixtures cover company create/update/list/detail and the new hierarchy GET, permissions, tenant/org isolation, nullable/omitted/same-value parent inputs, invalid person target, inactive parent and deleted target. Race tests run reciprocal moves and attach/delete concurrently and assert exactly one valid result. Test subtree depth, self/cycles, preexisting corruption, 409 recovery, undo/redo after reparent/delete, dependency 422, and cache refresh for old/new parents. Browser tests cover company create and detail picker, empty state, 100+ children pagination, narrow viewport, keyboard submit/cancel, hydration and stale-save conflict. Every fixture is cleaned up in finally/teardown in reverse dependency order.

## Final Compliance Report — 2026-12-02 (implementation)

Implementation matches the contract above with the recorded deltas (H5 same-parent short-circuit, H6 creation ordering, `isActive` on `CompanyRef`, `is_active` on the list). Additive only: one nullable column, one FK, one index, one new GET route, optional request/response fields, a new form group and tab; no existing group, tab, spot, event or route was renamed or removed. No cross-module ORM relation, new DI key, ACL feature, package or dependency. Labels are decrypted with `findWithDecryption`; every query carries tenant and organization predicates.

## Final Compliance Report — 2026-10-22

Reviewed root, core/customers, shared, UI/backend, cache/events, QA/specs rules and backward-compatibility contract. Fresh-context review passed cohesion and identified unlocked audit snapshots plus an undefined deleted-record recovery. Both are resolved with lock-held immutable snapshots and the explicit parent-first undo sequence matching current physical deletion. One capability, no cross-module relation, aggregate versioning, scoped recursive reads, encrypted labels, standard UI and full tests are specified. Data/API/UI and replay use the same graph invariant. Runtime validation remains implementation work. Verdict: ready for design review.

## Implementation Status — 2026-12-02

| Phase | Status | Where |
|---|---|---|
| 1. Schema and read seam | Done | `data/entities.ts` (`parentCompanyId`, `@ManyToOne(..., { mapToPk: true, deleteRule: 'restrict' })`), `migrations/Migration20261202152555_customers.ts` + snapshot, `lib/companyHierarchy.ts`, `api/companies/[id]/hierarchy/route.ts` |
| 2. Protect writes and replay | Done | `commands/companies.ts` (topology lock, validation, lock-held snapshots via `WeakMap`, undo/redo, delete blocker `childCompanies`) |
| 3. Existing API flows | Done | `api/companies/route.ts` (`parentCompanyId` filter, `parent_company_id`, `is_active`), `api/companies/payload.ts`, `api/companies/[id]/route.ts`, `data/validators.ts` |
| 4. Navigation UI | Done | `components/CompanyParentField.tsx`, `components/detail/CompanyHierarchySection.tsx`, `components/formConfig.tsx` (new `hierarchy` group), create page, v2 detail page (`hierarchy` tab), i18n in en/pl/de/es/ko |
| 5. Verify release | Partial | See below |

Test coverage shipped:

- Unit: `lib/__tests__/companyHierarchy.test.ts`, `commands/__tests__/companyHierarchy.commands.test.ts`, `api/companies/[id]/hierarchy/__tests__/route.test.ts`, `components/__tests__/{companyHierarchyForm,CompanyParentField}.test.ts(x)`, `components/detail/__tests__/{CompanyHierarchySection,CompanyDetailTabs}.test.tsx`.
- Postgres (opt-in, `OM_CUSTOMERS_HIERARCHY_PG_URL`): `lib/__tests__/companyHierarchy.pg.test.ts` runs the real migration and recursive CTEs in a temporary schema (ancestors, subtree height, cycle detection, FK restrict); `lib/__tests__/companyHierarchy.race.pg.test.ts` runs the real `withCompanyHierarchyLock` and validation on two connections: reciprocal moves commit exactly one (an unlocked control shows the same pair forming a cycle), and an attach racing a parent delete never strands the child.
- Integration: `TC-CRM-8389-company-hierarchy-api.spec.ts` (create/list filter/detail/hierarchy paging, omitted/same/null parent, self-link 400, cycle 409, person and missing target 404, custom fields in the same request as a parent change, delete 422 until the child is gone, undo of a reparent, refused redo of a reparent replaced by a newer one, redo of a parent-preserving edit leaving a newer reparent in place, parent-first undo of a parent and child delete, refused child restore while the parent is deleted, repeated undo/redo of a create keeping the parent, refused create-undo once children exist, the 32-ancestor depth limit, 404/400 on the hierarchy GET) and `TC-CRM-8389-company-hierarchy-ui.spec.ts` (picker on the v2 detail form, breadcrumb navigation, children list) and `TC-CRM-8389-company-hierarchy-isolation.spec.ts` (fresh tenant with two organizations and an actor limited to one: a parent in the other organization is a 404 field error, the other organization's hierarchy GET is a 404, `?parentCompanyId=` lists none of its children, same-organization parenting works).

Product decisions confirmed on 2026-12-02 and 2026-12-03 (kept as implemented):

- The parent picker searches companies by name across every organization the user can see; a parent from another organization is rejected on save (404 field error).
- The delete blocker counts every persisted child profile, including soft-deleted ones the Hierarchy tab hides (H3, matches the `ON DELETE RESTRICT` foreign key).
- One hierarchy lock per organization serializes topology writes and company deletes in that organization.
- A `commit_unknown` lock outcome returns `503 company_hierarchy_commit_unknown` without side effects; the client re-reads before retrying.
- No "add child company" shortcut in the Hierarchy tab and no roll-up views (H8); both are follow-ups.
- The new create/update hierarchy errors are documented in the OpenAPI description text, because the CRUD OpenAPI factory has no structured `errors` field for create/update.
- The native company detail tab id `hierarchy` takes precedence over an injected tab with the same id (see `UPGRADE_NOTES.md`).

Deferred, with reason:

- The race tests drive the lock and validation helpers directly (with the Postgres adapter), not the full command bus; command tests assert each topology path goes through `withCompanyHierarchyLock`.
- Browser coverage beyond the detail-form picker and hierarchy navigation (the create-page picker, keyboard submit/cancel, hydration, the stale-save conflict, 100+ children pagination and narrow viewport), the bundle-size comparison and the client-boundary check were not run. The create-page picker shares `CompanyParentField` with the detail form and is covered by its component tests; stale saves are covered by the command and API tests.

## Changelog

- 2026-10-22 — Initial autonomous specification; split hierarchy, fixed concurrent cycle/delete behavior, and addressed independent review of audit snapshot races and actual physical-delete recovery.
- 2026-12-02 — Pre-implementation audit (findings 1–9, H5–H8) and implementation of all five phases: nullable `parent_company_id` with FK/index, topology lock and validation in company commands, hierarchy GET, list filter, parent picker and Hierarchy tab, i18n in five locales, unit/Postgres/integration tests. `CompanyRef` gained `isActive`; children are ordered by creation; the companies list exposes `is_active`. Redo of a reparent refuses with the replay 409 when another writer moved the company after the undo; product decisions confirmed.
- 2026-12-03 — Rebased onto main after #10591 (create-undo of companies with dependent rows; child companies join `COMPANY_HAS_DEPENDENTS` inside the hierarchy lock). Redo of an edit whose log carries no parent, or the same parent before and after, replays without `parentCompanyId`; the replay 409 message covers undo and redo. Company snapshots load interaction custom fields in one batched query. Hierarchy links keep the Hierarchy tab. OpenAPI documents the delete 409 codes, the hierarchy GET 403/500 and the `parentCompanyId` list filter. `UPGRADE_NOTES.md` entry added; browser coverage gaps listed under Deferred.

## 📋 Phasing and Implementation Plan

1. **Add schema and read seam.** Add nullable profile column/FK/index and module snapshot; preserve all existing behavior. Unit-test scoped ancestor/descendant queries and bounded hierarchy GET.
2. **Protect writes and replay.** Extend company commands with one topology lock, validation, snapshots and aggregate lock-token updates; extend delete blocker. Prove reciprocal-move and attach/delete races before UI exposure.
3. **Expose existing API flows.** Extend create/update/list/detail validators and OpenAPI, direct-child filter/count/export and cache invalidation. Run self-contained API integration suite.
4. **Ship navigation UI.** Add picker and bounded hierarchy section, translations and all browser flows; preserve extension spots and group IDs.
5. **Verify release.** Run scoped validation plus configured gates with selected runner, client-boundary/bundle checks and migration no-op check. No local database migration without explicit authorization.
