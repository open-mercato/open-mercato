# Execution Plan — record-access-extension-seams

**Source spec:** `.ai/specs/2026-12-10-record-access-extension-seams.md`
**Branch:** `feat/record-access-extension-seams`
**Base:** `main`
**Mode:** Spec-implementation run (one PR, ten ordered commits — decided by the user 2026-12-10)

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Shared access contract, term AST compiler, facade, subject helpers and fixture provider | dispatch:capable | done | 0cf8d59089 |
| 1 | 1.1-review-fix | Top-level access terms are AND-ed so adding a term only narrows | inline | done | cb05517a3e |
| 2 | 2.1 | Route feature context (S4) and explicit effective organization (S3) | dispatch:capable | done | f677611fee |
| 3 | 3.1 | Row access hook in both query engines and both CRUD branches (S1) | dispatch:capable | done | cf1f3a7ba6 |
| 4 | 4.1 | Field access validation and projection (S5) | dispatch:capable | done | 87e8b0b49d |
| 4 | 4.1-review-fix | Staff PUT guard test container tolerates optional access hook keys | inline | done | 17bd793c94 |
| 5 | 5.1 | Search access terms, unsupported strategies and index field exclusion (S2) | dispatch:capable | done | 749a44e049 |
| 5 | 5.1-review-fix | search_tokens writer applies excludedIndexFields | dispatch | done | 6eee51ac5d |
| 6 | 6.1 | Record access facade retrofit in customers (S6) | dispatch | done | e6439be84a |
| 7 | 7.1 | Record access facade retrofit in sales, catalog, dashboards plus coverage test (S6) | dispatch | done | 8a9627dd5d |
| 8 | 8.1 | Request-scope after interceptors (S7) | dispatch | done | e74683a959 |
| 9 | 9.1 | Organization switcher handle and generic _access rendering (S8) | dispatch:capable | done | 6b1ea26b00 |
| 10 | 10.1 | Background job access subject and activation (S9, role feature ledger, required generator plugins) | dispatch:capable | done | 06788cbc39 |
| 10 | 10.1-review-fix | Revert out-of-scope required flag on the enterprise tenant_boundaries generator plugin | inline | done | 0f4b8f270f |
| 10 | 10.1-review-fix-2 | Allowlist the role feature ledger in the feature-policy coverage test (grant computation, not live authorization) | inline | done | 35415a0bf5 |
| 11 | 11.1 | Integration tests with a test-only record access fixture provider | dispatch:capable | done | 9007e8e5f8 |
| 12 | 12.1-review-fix | Merge latest main and resolve conflicts (analytics recordEntityId with split features, deal type field under record access, CrudForm accessLevel with embedded field, feature check method with legacy feature sets) | inline | done | merge commit |
| 12 | 12.2-review-fix | Restore the PgEntityManager import in the deals aggregate route dropped by the main merge | inline | done | b8173dc6a3 |
| 12 | 12.3-review-fix | UI record access fixes: parse non-restricted fields when only restricted ones fail, dot-path restricted issues, masked number display, access-hidden columns out of perspectives, same-origin provider headers, layout-effect header registration, destructive row actions guarded | inline | done | 59b34b708e |
| 12 | 12.4-review-fix | Dashboards skip cache and deny unmapped sources under active access, price history pages readable products only, effective organization never widens, shared AI tool subject and batched stats ids, stricter coverage pattern | inline | done | 98e41c1927 |
| 12 | 12.5-review-fix | Shared access core fails closed: malformed hooks throw, job payloads drop forged subjects, effective organization falls back to the selected one, field access requires a subject for governed entities (basic and hybrid engines) | inline | done | f645e0d216 |
| 12 | 12.6-review-fix | Search presenters never fall back to unprojected stored payloads, vector index honors excluded fields, parallel access planning; ledger per-tenant fork, single RoleAcl query, wildcard-aware held check, telemetry on grant failure; required generator plugin detection scoped to plugin literals | inline | done | 97999785e5 |
| 12 | 12.7-review-fix | Customers: deal aggregate rejects masked value sums, AI tools project governed fields, interaction row decision on activities/todos/tasks/widgets, hierarchy parent not replaced by an ancestor, remaining post-limit filtering recorded in NOTIFY | inline | done | ae03966ee1 |
| 12 | 12.8-review-fix | Re-review fixes: null hook registration stays inert, legacy feature sets forwarded to the effective organization resolver, record access contract detail moved from BACKWARD_COMPATIBILITY.md into an UPGRADE_NOTES record | inline | done | b54a8b8091 |
| 12 | 12.9-review-fix | Regenerate the design-system inventory for the CrudForm record access notice and raise the agent harness context budgets it and BACKWARD_COMPATIBILITY.md grew | inline | done | 553c2659b3 |
| 12 | 12.10-review-fix | Merge newest main (BACKWARD_COMPATIBILITY.md trim) and move record access UI contract rows into the UPGRADE_NOTES record so compatibility context budgets stay at main values | inline | done | this commit |

## Goal

Add inert OSS seams so a module that registers `accessScopeQueryHook` / `accessScopeFieldHook` (and optionally overrides `rbacService.resolveEffectiveOrganization`) enforces row and field access on every platform-owned read path, with no other OSS or app change. Without a provider, behavior is byte-identical.

## Scope

Everything in the spec's § Proposed Solution (S1–S9 and § Activation). The spec is the authority for contracts and file anchors; anchors were verified at `99ce3797ad` and must be re-located on the current base.

## Non-goals

- Any access policy (companies, teams, hierarchy, shares, masking rules) — that is the consumer module's job.
- Changes to `auth` tables, the enterprise package, or the enterprise access-scopes module.
- Filtering outbound webhook or notification payloads.
- Meilisearch / chromadb / qdrant access-term support (they declare no support and drop governed types).

## Risks

- Large PR touching the query engines, the dispatcher and the CRUD factory — mitigated by one commit per step and inert-path tests (snapshot/equality with no provider) in every step.
- Hybrid engine delegation could apply terms twice — only the SQL-building engine applies the term.
- Role feature ledger changes `db migrate` behavior — opt-out flag `OM_AUTO_GRANT_MODULE_ROLE_FEATURES`, `UPGRADE_NOTES.md` entry.

## External References

None.

## Implementation Plan

### Phase 1 — Shared contract

#### Step 1.1 — Shared access contract, term AST compiler, facade, subject helpers and fixture provider
- `packages/shared/src/lib/access/`: `AccessSubject`, `RowAccessDecision`, `RowAccessTerm` AST, `FieldUse`, `AccessScopeQueryHook`, `AccessScopeFieldHook` (spec § Shared contract).
- Parameterised SQL compiler for the AST (Kysely/knex-neutral helper used by both engines and search providers) plus a MikroORM `where` compiler for non-`exists` terms.
- `getRecordAccess(container)` facade with `assertReadable`, `filterReadableIds`, `projectRecord`; per-request decision cache; no-op without providers.
- `buildAccessSubject`, `systemAccessSubject`.
- Test-only fixture provider under `packages/shared/src/lib/access/__fixtures__/`.
- `BACKWARD_COMPATIBILITY.md` entries for the new optional DI keys and types. Unit tests.

### Phase 2 — Request context

#### Step 2.1 — Route feature context (S4) and explicit effective organization (S3)
- Dispatcher binds route metadata to the request; `getRouteFeatureContext(request)`.
- Optional `rbacService.resolveEffectiveOrganization`; `resolveFeatureCheckContext` delegates when present; 409 `ORGANIZATION_SELECTION_ADJUSTED` / header `x-om-organization-adjusted` only when a provider adjusts.
- Backend page renderer passes page `requireFeatures`; request-scope interceptors get the effective organization.
- `apiFetch` module-registrable header provider + `PageAccessContext` in `packages/ui` sending `x-om-effective-organization`.
- App and create-app template edits mirrored (`yarn template:sync:fix`). Unit tests incl. "no provider → unchanged".

### Phase 3 — Rows

#### Step 3.1 — Row access hook in both query engines and both CRUD branches (S1)
- `QueryOptions.accessSubject`; hook resolved via constructor resolver; term applied at every scoping site of both engines (spec § S1); hybrid delegates without double-applying.
- `makeCrudRoute`: subject from `ctx.auth` + method `requireFeatures` + effective org; engine branch, export loop, ORM fallback branch (switch to engine when the term has `exists`); cache fingerprint.
- UMES `reapplyScopeGuards` keeps `accessSubject`.
- Tests: inert SQL equality, fixture hook scoping incl. `$or: []`, joins, export full, fallback branch, governed-without-subject raises; inert-path micro-benchmark.

### Phase 4 — Fields

#### Step 4.1 — Field access validation and projection (S5)
- `validateQuery` before execution (filter/sort/group/aggregate) → 403 `ACCESS_FIELD_QUERY_DENIED`; `projectRows` after `transformItem` in list, detail, export and fallback branch; enrichers before projection; masked value round-trip ignored on write. Tests.

### Phase 5 — Search

#### Step 5.1 — Search access terms, unsupported strategies and index field exclusion (S2)
- `SearchOptions.accessSubject`, `SearchStrategy.supportsAccessTerms`; token provider and pgvector compile the term as `EXISTS` on the base table; service drops governed types for unsupported strategies; presenter payload projected; callers pass subjects (merchandising pack, storefront search as system); indexer excludes `excludedIndexFields`. Tests.

### Phase 6 — Direct reads, customers

#### Step 6.1 — Record access facade retrofit in customers (S6)
- People / companies / deals detail routes, aggregate / counts / stats routes, 4 dashboard widget routes, AI tool packs reading through `em`. Tests per route family.

### Phase 7 — Direct reads, rest

#### Step 7.1 — Record access facade retrofit in sales, catalog, dashboards plus coverage test (S6)
- Sales returns detail, document history, widgets via `makeDashboardWidgetRoute`, public quote (system subject); catalog price history, product media, AI shared loaders, stats pack; `WidgetDataService` compiles terms. OSS coverage test with exemption list.

### Phase 8 — Safety net

#### Step 8.1 — Request-scope after interceptors (S7)
- Dispatcher `after` phase for request-scope interceptors (JSON bodies only; 404 replacement). Tests.

### Phase 9 — UI

#### Step 9.1 — Organization switcher handle and generic _access rendering (S8)
- `section:backend.organization-switcher` handle in `BackendHeaderChrome`; template mirrored.
- `CrudForm` / `DataTable` `_access` rendering per spec; `useRecordAccess(record)` applied to CRM person/company/deal detail pages; i18n keys; DS tokens. Tests.

### Phase 10 — Background and activation

#### Step 10.1 — Background job access subject and activation (S9, role feature ledger, required generator plugins)
- `withAccessSubject` / `readAccessSubject`; reindex, data_sync export, CRUD export, bulk deals retrofit.
- Role feature ledger in `module_configs` on `db migrate` with baseline rule and opt-out flag; `UPGRADE_NOTES.md`.
- Generator plugins with `required: true` fail generation. Tests.
