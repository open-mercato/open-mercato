# Record Access Extension Seams

| Field | Value |
|---|---|
| Status | Draft |
| Created | 2026-12-10 |
| Edition | Open Source (contracts only; no access policy ships in OSS) |
| Verified against | `origin/main` @ `99ce3797ad` |
| Consumer | Any module that registers an access provider. The first planned consumer is an enterprise module; nothing in this spec depends on it. |

## TLDR

Open Mercato decides *which features* a user has and *which organizations* they work in. It has no generic place where a module can say "this user may read only these rows of this entity, and only these fields of them". Today a module that wants that must patch the query engine, every custom route, search, dashboards and AI tools.

This spec adds that place as a set of **inert seams**. Each seam is an optional DI key or an optional field on an existing type. With no provider registered, behavior is byte-identical to today. With a provider registered, the provider's decisions apply on **every read path the platform owns**: the CRUD factory (both branches), both query engines, exports, search, dashboards, AI tools, custom detail routes, background jobs, and backend pages.

Definition of done for the whole spec: a module that registers the providers, enabled through `modules.ts`, followed by `yarn generate` and `yarn db:migrate`, enforces row and field access without any other code change in OSS or in the app.

## Problem Statement

Verified on `origin/main`:

1. **Two engines, many scoping sites.** `BasicQueryEngine` (`packages/shared/src/lib/query/engine.ts:439`) and `HybridQueryEngine` (`packages/core/src/modules/query_index/lib/engine.ts:541`) each apply tenant and organization scope in several places: base query, alias joins, custom-field `EXISTS` subqueries, custom-field value joins, counts. The hybrid engine delegates to the basic one in four places (`:731`, `:738`, `:785`, `:814`). There is no per-entity hook at those sites.
2. **The CRUD factory has two branches.** The query-engine branch (`factory.ts:2453-2701`) and the ORM fallback branch (`factory.ts:2775-2920`). The fallback branch does not call `transformItem`, so any per-row post-processing hook added only to the first branch is skipped there. The list cache key (`buildCrudCacheKey`, `:1273`) has no slot for an access fingerprint.
3. **Existing query extension points do not reach every site.** The UMES query pipeline (`query-extension-runner.ts`) runs only when `opts.extensions` is passed, and `makeCrudRoute` never passes it. API interceptors rewrite the list query only. Neither reaches joins, subqueries or the fallback branch.
4. **Many reads bypass the engine.** In `customers`, about 30 of 38 non-CRUD GET routes read entity data directly (e.g. `customers/api/deals/[id]/route.ts:379-713`, `deals/aggregate/route.ts:385` raw SQL). The same holds for:
   - sales: returns detail, document history, dashboard widgets;
   - catalog: price history, product media;
   - AI tools that read through `findWithDecryption` (`customers/ai-tools/people-pack.ts:116`, `catalog/ai-tools/_shared.ts`);
   - the dashboards `WidgetDataService` (raw SQL at `widgetDataService.ts:398`, `:547`, `:650`, `:878`).
5. **Search already has most of the mechanics, under other names.**
   - `SearchOptions.indexDocFilter` compiles a correlated `EXISTS` before `LIMIT/OFFSET` (token provider `ranked.ts:181-200`, pgvector `:325-352`).
   - `supportsIndexDocFilter` marks capable strategies; `SearchOptions.viewer` with `filterResults` post-filters and fails closed.
   - Fulltext is Meilisearch and drops queries carrying a filter (`fulltext.strategy.ts:38-56`); chromadb and qdrant do not declare support.
   - Three callers pass no viewer: `catalog/ai-tools/merchandising-pack.ts:328`, `ecommerce/lib/storefrontSearch.ts:206`, and an enterprise retrieval source.
   - The indexer has no per-field exclusion hook beyond encryption and the static field policy.
6. **Effective organization is implicit.**
   - The selected organization comes only from the `om_selected_org` cookie (`organizationScope.ts:193-214`).
   - `resolveFeatureCheckContext` (`organizationScope.ts:608`) narrows to the allowed organizations only when nothing is selected. It is a free function, so a DI override of `rbacService` cannot change that decision.
   - Backend pages call it without `requiredFeatures` (`backend/[...slug]/page.tsx:86-106`).
   - Request-scope interceptors receive the token organization, not the effective one (`api/[...slug]/route.ts:697-722`).
7. **Route metadata does not travel.** A handler receives `{ params, auth }` only (`api/[...slug]/route.ts:737`). Code deep in a handler cannot learn the route's `requireFeatures`.
8. **The organization switcher cannot be replaced.**
   - It is an app file (`apps/mercato/src/components/OrganizationSwitcher.tsx`, mirrored in the create-app template), loaded with a direct `dynamic()` import by `BackendHeaderChrome.tsx:26,178`.
   - Component replacement handles exist only for `page:`, `data-table:`, `crud-form:` and `section:` (`component-registry.ts:142-147`).
9. **Background work has no principal.** `JobContext` carries no subject (`queue-provider-kit/src/types.ts:15-36`). Reindex and exports read with tenant and organization only. A trusted system actor with a reason already exists (`buildTrustedCommandContext`, `trusted-context.ts:98`).
10. **Activation is not one step.**
    - Enabling a module that adds role features leaves existing tenants without them until someone runs `yarn mercato auth sync-role-acls` (`auth/cli.ts:961-1019`).
    - Generator plugins that fail to load are silently skipped (`module-registry.ts:3929`, `catch {}`). For an access provider, that would mean enforcement silently missing.

What already works and needs nothing (verified):
- **`rbacService` override.** Module DI registrars run in `modules.ts` order and later modules win (`container.ts:474-479`); `rbacService` is always resolved from DI.
- **Interceptors, enrichers, widgets.** API and command interceptors, response enrichers, injection widgets and component overrides are discovered in every enabled module, including the enterprise package.
- **Injection spots.** User and role edit pages expose `crud-form:auth.user` and `crud-form:auth.role`; the lists expose `data-table:auth.users.list` and `data-table:auth.roles.list`.

## Proposed Solution

### Principles

- **Inert by default.** Every DI key is optional and is resolved with `tryResolve` or the `hasRegistration` pattern of `resolveCrudMutationGuardService` (`mutation-guard-service.ts:28-48`). With no registration, the code path is the current one.
- **One decision source.** All seams call the same two providers (rows and fields). No seam re-implements policy.
- **Fail closed once a provider exists.** When a provider is registered and it declares an entity as governed, any read of that entity without a subject raises `[internal] access subject required`. Any search strategy that cannot apply the provider's terms drops that entity type.
- **No policy semantics in OSS.** OSS defines the subject, the term shape and the call sites. It does not define companies, teams, hierarchies, shares or masking rules.
- **Fixture provider for tests.** OSS ships a test-only provider (`__fixtures__/recordAccessFixture.ts`) so every seam is tested in OSS without the consumer.

### Shared contract (`packages/shared/src/lib/access/`)

```ts
export type AccessSubject =
  | { kind: 'principal'; userId: string; tenantId: string; apiKeyId?: string | null; requiredFeatures: string[]; effectiveOrganizationId: string | null }
  | { kind: 'system'; tenantId: string | null; reason: string }

export type RowAccessDecision =
  | { kind: 'unrestricted' }
  | { kind: 'deny'; reason: string }
  | { kind: 'terms'; terms: RowAccessTerm[]; fingerprint: string }

export type FieldUse = { filter: string[]; sort: string[]; group: string[]; aggregate: string[]; search: string[] }

export interface AccessScopeQueryHook {
  governs(entityId: string): boolean
  decide(entityId: string, subject: AccessSubject): Promise<RowAccessDecision>
  excludedIndexFields?(entityId: string, tenantId: string): Promise<string[]>
}

export interface AccessScopeFieldHook {
  governs?(entityId: string): boolean
  validateQuery(entityId: string, subject: AccessSubject, use: FieldUse): Promise<void>
  projectRows<T extends Record<string, unknown>>(entityId: string, subject: AccessSubject, rows: T[]): Promise<T[]>
  maskValue?(entityId: string, field: string): unknown
  stripUnchangedFields?(entityId: string, subject: AccessSubject, recordId: string | null, body: Record<string, unknown>): Promise<Record<string, unknown>>
}
```

- **Field hook `governs`** (optional) names the entities whose fields the hook restricts. `fieldHookAppliesTo(hook, entityId)` (`types.ts`) is the single check every caller uses:
  - **defined, returns false:** the hook is skipped for that entity. `validateQuery`, `projectRows` and `maskValue` are not called, rows come back unchanged and no access subject is required. This applies to the facade `projectRows`/`projectRecord`, both engines, the CRUD factory list, detail, export, ORM fallback and masked-write paths, search presenter projection and the deals aggregate route.
  - **defined, returns true:** a read without a subject raises `AccessSubjectRequiredError`; otherwise the hook validates and projects as usual.
  - **omitted:** the hook applies to every entity, as before. Projection without a subject raises; an engine query without a subject raises only when `AccessScopeQueryHook.governs` reports the entity.

- **`RowAccessTerm`** is a small, engine-neutral AST: column comparisons (`eq`, `in`, `isNull`), `and`/`or`, correlated `exists` against a named table with a join column, and `not` (SQL negation; `not` of `exists` admits rows without a related row, which expresses a `nullPolicy: 'allow'` restriction through an extension table). The ORM filter compiler emits `$not` for negated comparisons and returns `null` (SQL fallback) for `not` of `exists`. Both engines and both search SQL providers compile it with parameters only.
- **Facade.** `getRecordAccess(container)` returns `{ queryHook, fieldHook }`, either of which may be absent. It also offers `assertReadable(entityId, subject, ids)`, `filterReadableIds(entityId, subject, ids)` and `projectRecord(entityId, subject, record)` for code outside the engine. Without providers these return their input.
- **Subject helper.** `buildAccessSubject({ auth, requiredFeatures, effectiveOrganizationId })` builds a principal from the existing `AuthContext`. `systemAccessSubject(tenantId, reason)` builds a system subject.

DI keys: `accessScopeQueryHook`, `accessScopeFieldHook`. Both are new optional keys and are listed in `BACKWARD_COMPATIBILITY.md`.

**ACL feature catalog providers** (`packages/shared/src/lib/auth/featureCatalog.ts`). Tenant-scoped dynamic features (for example `access_scopes.fields.<entityId>.<field>.reveal`) reach the ACL editors through:

```ts
export const ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY = 'aclFeatureCatalogProviders'
export type AclFeatureCatalogItem = { id: string; title: string; module: string; dependsOn?: string[] }
export type AclFeatureCatalogContext = { tenantId: string | null; container: AwilixContainer }
export interface AclFeatureCatalogProvider {
  listFeatures(context: AclFeatureCatalogContext): Promise<AclFeatureCatalogItem[]>
}
export function resolveAclFeatureCatalogProviders(container): AclFeatureCatalogProvider[]
export function registerAclFeatureCatalogProvider(container, provider): void
```

- The DI key holds an array of providers (a single provider is also accepted), registered with `asValue`. `registerAclFeatureCatalogProvider` appends, so several modules can contribute.
- `GET /api/auth/features` appends every provider's items after the declared module features and the synthesized restricted-entity features, then deduplicates by id, keeping the first. Declared features always win.
- Items without an `id` or `module` are dropped. A provider that throws is reported (`reportError`, code `auth.feature_catalog_provider_failed`) and skipped; the route still answers 200.
- Without providers the response is unchanged.

### S1 Row access in both query engines and the CRUD factory

- **`QueryOptions` field.** Add `accessSubject?: AccessSubject` to `QueryOptions` (`types.ts:111-174`).
- **Basic engine.** Resolve the hook through a constructor resolver, as `query_index/di.ts:405-415` does for other dependencies. Call `decide` once per `queryCore` (after `normalizeFilters`, `:624`) for the root entity and for every aliased or joined entity. Apply the term:
  - in the `buildQuery` closure (`:1204-1213`), which covers the full, sortKeys and count shapes;
  - in `applyAliasScopes` (`:1100-1110`) and the grouped join predicates (`:1112`);
  - in the custom-field `EXISTS` paths (`:1220-1232`, `:1740-1750`).
- **Hybrid engine.** Apply the term in `applyBaseScope` (`:1331-1343`), `applyAliasScopes` (`:1503-1515`), `runBoundedCount` (`:1797`) and custom-entity storage (`:3046-3054`). Pass `accessSubject` through unchanged on every delegation to the basic engine. The basic engine is the only one that applies it on delegated paths, so the term is never applied twice.
- **Decision outcomes.**
  - `deny` returns an empty page with `total: 0` and never raises.
  - A governed entity without a subject raises.
  - So does `omitAutomaticTenantOrgScope` combined with a governed entity and a non-system subject.
- **CRUD factory.**
  - Build the subject from `ctx.auth`, the method's `metadata[method].requireFeatures` (`factory.ts:220-226`) and the S3 effective organization.
  - Pass it on the engine branch (`:2584`) and on the export loop.
  - On the ORM fallback branch (`:2844-2856`), compile the term into the `where` through the same AST. If the term contains `exists`, switch to the engine branch for that call; never drop the term.
  - Append `decision.fingerprint` to `CrudCacheKeyOptions` (`:1263`); `unrestricted` adds nothing, so existing keys do not change.
- **Interceptor-contributed terms.** A route-scope `before` interceptor on a `makeCrudRoute` GET may return `accessTerms?: RowAccessTerm[]` on `InterceptorBeforeResult` (for example a "Mine / My team" list filter that would otherwise write `query.ids`, which `MAX_IDS_PER_REQUEST` caps at 200).
  - The runner concatenates the terms of every interceptor in order. Request-scope interceptors are admission-only: a non-empty `accessTerms` there fails closed like a body/query rewrite.
  - The factory ANDs them into the list decision through `narrowRowAccessDecision(decision, terms)` (`lib/access/terms.ts`) and passes them to the engines as `QueryOptions.accessTerms`; `prepareQueryRowAccess` applies the same helper to the root decision, so both engines, both CRUD branches (including the ORM fallback's compiled `where` and its id-query path for `exists`) and the cache key use one compiler.
  - Rules: they only narrow (`deny` and a match-nothing `terms` decision stay as they are); with no `accessScopeQueryHook` registered, or for an entity the hook does not govern, they apply on their own and need no subject; **an empty array means no change, not "match nothing"**.
  - Cache: the merged decision's fingerprint is `<decision fingerprint>|contributed:<JSON of the terms>` (or only the contributed part without a decision), hashed into the list cache key like any decision fingerprint, so keys vary with the terms and are unchanged without them.
  - Scope: the GET list handler only, which covers list pages, exports (every batch, including `exportScope=full`) and `?id=` reads that go through the list handler; the interceptor sees the query and may omit terms for a by-id read. Write methods, custom routes (`runCustomRouteInterceptors`) and detail routes outside the factory ignore `accessTerms`.
  - `reapplyScopeGuards` keeps `accessTerms` immutable, like `accessSubject`, so a query extension cannot drop them.
  - Why not pass the request query to `AccessScopeQueryHook.decide`: the hook is one provider keyed per `(entityId, subject)` with per-request caching; a per-route list filter is route-owned UI intent that interceptors already own. Feeding the query to `decide` would tie the provider to every route's query shape and break that cache key.
- **UMES query pipeline.** `reapplyScopeGuards` (`query-extension-runner.ts:184`) keeps `accessSubject` immutable, so a query extension cannot remove it.

### S2 Search

Reuse the existing mechanics instead of adding new ones:

- **Option and capability flag.** Add `SearchOptions.accessSubject?` and `SearchStrategy.supportsAccessTerms?` (alongside `supportsIndexDocFilter`).
- **SQL-backed strategies.** The token provider (`ranked.ts`) and the pgvector driver compile the decision's terms into one extra `EXISTS` against the entity's base table, joined on the indexed `entity_id`, next to the existing index-doc predicate (before `LIMIT/OFFSET`). The table and column come from the entity registry, as the indexer's reindex already uses them.
- **Unsupported strategies.** Meilisearch fulltext, chromadb and qdrant do not declare support. `SearchService.search` (`service.ts:178-180`) removes governed entity types from their request when a subject is present and the decision is not `unrestricted`. Results from capable strategies still return.
- **Result hydration.** `filterResultsByVisibility` stays as a second line. The presenter enricher applies `projectRecord` to the presenter payload.
- **Callers.** Every `searchService.search` call passes a subject:
  - the routes and AI tools that already pass `viewer` derive it from the viewer;
  - `merchandising-pack.ts:328` derives it from the tool context;
  - `storefrontSearch.ts:206` passes a system subject with reason `storefront` because it serves public catalog data, and the provider decides what that means.
- **Indexer.** `buildIndexableRecord` (`search-indexer.ts:415-520`) removes `excludedIndexFields(entityId, tenantId)` from `fields` and from the searchable text before writing. Changing that list triggers a reindex of the entity type through the existing reindex job.

### S3 Explicit effective organization

- **Client.** Add a module-registrable request header provider to `apiFetch` (`packages/ui/src/backend/utils/api.ts:213`), composed with the existing scoped header stack. A generic `PageAccessContext` provider in `packages/ui` publishes the page's effective organization. When set, every request carries `x-om-effective-organization`.
- **Server.**
  - Add `resolveEffectiveOrganization(input)` as an optional method on the rbac service.
  - `resolveFeatureCheckContext` (`organizationScope.ts:608`) delegates to it when present. Otherwise it keeps the current cookie-based logic, unchanged.
  - The input carries the cookie selection, the parsed header and `requiredFeatures`. The output is `{ organizationId, allowedOrganizationIds, adjusted }`, or `null` for "no opinion": the caller then runs the built-in cookie logic unchanged, so a provider stays inert for principals it does not govern.
  - An override that returns `adjusted: true` on a write produces 409 `ORGANIZATION_SELECTION_ADJUSTED`. On a read, it produces the response header `x-om-organization-adjusted`.
- **Backend pages.** `backend/[...slug]/page.tsx` passes the page's `requireFeatures` as `requiredFeatures`. Without an override, the decision is unchanged because the existing narrowing applies only when nothing is selected.
- **Request-scope interceptors** receive the effective organization in addition to `auth.orgId`. The existing field keeps its meaning.

### S4 Route feature context

- **API routes.** The dispatcher binds the route's normalized metadata (`extractMethodMetadata`, `route.ts:142-160`) to the request. It reuses the existing `bindFeatureScopeToRequest` WeakMap pattern (`:165-176`). `getRouteFeatureContext(request)` returns `{ requireFeatures, effectiveOrganizationId }`. Request-scope interceptors never see the original `Request`, so the dispatcher also copies both onto `InterceptorContext` (`effectiveOrganizationId?`, `requireFeatures?`).
- **Backend pages** expose the same on the client: the backend catch-all page mounts `PageAccessProvider` with `{ requiredFeatures, effectiveOrganizationId, adjusted?, pageTitle?, pageTitleKey? }` around the page component. `pageTitle` / `pageTitleKey` are the route's page metadata `title` / `titleKey`, present only when the page declares them (for example so header chrome can name the page in an access notice). `requiredFeatures` is the page's `requireFeatures` (empty when none). `effectiveOrganizationId` is published only when an `rbacService.resolveEffectiveOrganization` override is registered (it is the organization the page guard resolved); otherwise it is `null`, so no `x-om-effective-organization` header is sent and API calls are unchanged. `usePageAccessContext()` returns the nearest provider's value and, outside one (for example a `section:backend.organization-switcher` replacement in the header chrome), the value of the most recently mounted page provider.
- **CRUD factory** reads it instead of re-deriving.

### S5 Field access

- **CRUD factory.** Call `fieldHook.validateQuery` before execution with the filter, sort, group and aggregate fields parsed from the request. Call `projectRows` after `transformItem` on:
  - the list and detail paths (`:2592`);
  - the export loop (`:2665`);
  - the ORM fallback branch, which gains a projection call because it has no `transformItem` today.
- **Both engines.** Call `validateQuery` for direct callers that pass `accessSubject`.
- **Errors.** Validation failures surface as 403 with code `ACCESS_FIELD_QUERY_DENIED`. A provider may pass a specific code with `new AccessFieldQueryDeniedError(entityId, fields, { providerCode })`; the CRUD factory then returns `code: providerCode` (resolved by `resolveAccessFieldQueryDeniedCode`). `error.code` stays `ACCESS_FIELD_QUERY_DENIED`, so `isAccessFieldQueryDeniedError` still matches. A masked value posted back unchanged is ignored by the write path. The provider exposes the mask token, so `CrudForm` does not send it.
- **Async mask round-trip.** `maskValue` is synchronous and tenant-less, so it cannot recognise a mask derived from the stored value, and a masked numeric field posted back as its token fails schema validation with 400. `AccessScopeFieldHook.stripUnchangedFields?(entityId, subject, recordId, body)` closes that gap. `makeCrudRoute` calls it on POST and PUT with the raw JSON body, before the action/`create`/`update` schema, interceptors and `mapInput` (on PUT after `dropUnchangedMaskedFields`), and writes the body it returns:
  - `recordId` is the body `id` on PUT and `null` on POST;
  - `subject` is built from the request auth, the method's `requireFeatures` and the route's effective organization (the same inputs as the list subject); without a principal subject the hook is not called;
  - it is skipped when `fieldHookAppliesTo` is false for the entity, when the hook omits it, or when the body is not an object;
  - a non-object return value is ignored (the original body is kept); an exception surfaces through the factory error mapper.
- **Response enrichers** run before projection, so an enricher cannot reintroduce a projected field.
- **Exports never carry `_access`.** `_access` is response metadata for the UI, not record data. The CRUD factory removes `RECORD_ACCESS_META_KEY` from every export row after projection, on both branches, for the view and `exportScope=full` exports and in every format (`csv`, `json`, `xml`, `markdown`). The platform has no XLSX serializer; spreadsheet users open the CSV export. Masked cells stay masked, because the values are projected before the key is removed. This matches the existing rule that `_`-prefixed metadata is stripped from exports. List and detail JSON responses still carry `_access`.

### S6 Reads outside the engine

- **Facade.** `getRecordAccess(container)` from the shared contract above is the only API code outside the engine uses.
- **Retrofit.** Retrofit the platform-owned direct reads in the same PRs that add the facade, module by module:
  - **customers:**
    - the detail routes for people, companies and deals call `assertReadable` (404 when false) and `projectRecord`;
    - aggregate, counts and stats routes pass their id set through `filterReadableIds` or use the S1 term in their SQL;
    - the 4 dashboard widget routes are retrofitted the same way;
    - the AI tool packs call `assertReadable` and `projectRecord` on each `em` read.
  - **sales:** returns detail, document history, the new-orders and new-quotes widgets (through `makeDashboardWidgetRoute.ts:179`), the public quote route (system subject, reason `public-quote-token`).
  - **catalog:** price history, product media, the AI tool shared loaders (`ai-tools/_shared.ts`), and `stats-pack.ts`.
  - **eudr:** `GET /api/eudr/product-mappings/suggestions` reads catalog products through the query engine with `accessSubject` from `resolveRouteAccessSubject` (the route's `requireFeatures` and resolved organization, or the dispatcher-bound route context), so suggestions only list products the principal may read.
  - **dashboards:** `WidgetDataService` compiles the decision's terms into its SQL for the entity behind each `analytics.ts` source. When the decision is `deny`, the widget returns an empty result.
- **Company scope in the read guard (opt-in).** `createRecordReadGuard(container, subject, options?)`, `resolveRouteRecordReadGuard(container, input, options?)` and `resolveAiToolRecordReadGuard(ctx, requiredFeatures?, options?)` accept `RecordReadGuardOptions = { organizationScope?: { allowedOrganizationIds: readonly string[] | null } | null }`.
  - With a non-null list, `canRead(entityId, id, { organizationId })`, `filterRows(..., getOrganizationId?)` and `readRows(..., getId?, getOrganizationId?)` also reject records whose organization is outside the list or null. This applies whether or not a provider is registered. The row getter defaults to `organizationId ?? organization_id`. The organization check runs before the provider decision. With a restricting scope, `canRead` without a `target` returns false (fail closed). Callers answer 404 for a false result, so a record outside scope looks the same as a missing one. `isOrganizationReadable(id)` and `organizationScope` are exposed on the guard.
  - With no options, a null scope or `allowedOrganizationIds: null` (all organizations), the behaviour is unchanged. An empty list reads nothing.
  - `filterIds`, `decision`, `rowPredicate` and `ormScope` see only ids or SQL. They do not apply the scope, so the caller's query must still filter by organization.
  - **Why opt-in rather than default-on.** The guard sees only ids, and the dispatcher-bound route context carries `requireFeatures` and the effective organization, not the allowed-organization list. A default could therefore not be enforced without new data, and an implicit check that silently passes would be worse than none.
  - **Call sites.** All call sites were audited. Every primary record read is already organization-scoped: the where clause carries the allowed organizations, or `denyCustomerDetailReadAsNotFound`/`isOrganizationReadAccessAllowed` runs before `canRead`. The public quote route is token-scoped, and the bulk deals worker writes through organization-scoped commands. Linked rows read through deal↔person/company junctions inherit the deal's organization, because `ensureSameScope` refuses cross-organization links on write. No call site changed. New custom routes should pass `organizationScope` instead of checking organization by hand.
- **Coverage test in OSS.** A test fails when a GET route under `packages/core/src/modules/{customers,sales,catalog}/api` reads a governed fixture entity through `em`/`findWithDecryption` without calling the facade or `makeCrudRoute`. Exemptions are listed in one file with a reason each. Consumer modules add their own coverage tests for further entities.

**Action-log redactors** (`packages/core/src/modules/audit_logs/lib/actionLogRedaction.ts`). Audit-log entries carry field values in their snapshots and change sets, so a field-access provider must be able to mask them on every read path, including the CSV/JSON export:

```ts
export const ACTION_LOG_REDACTORS_DI_KEY = 'actionLogRedactors'
export type ActionLogRedactorContext = {
  container: ActionLogRedactionResolver
  em: EntityManager
  tenantId: string | null
  organizationId: string | null
  viewerUserId: string | null
}
export type ActionLogRedactor = {
  redact(entries: ActionLog[], ctx: ActionLogRedactorContext): Promise<ActionLog[]>
}
export function resolveActionLogRedactors(container): ActionLogRedactor[]
export function registerActionLogRedactor(container: AwilixContainer, redactor: ActionLogRedactor): void
```

- Same DI convention as `aclFeatureCatalogProviders`: the key holds an array (a single redactor is also accepted), registered with `asValue`; `registerActionLogRedactor` appends; entries without `redact` are ignored.
- `redactActionLogEntries` runs every registered redactor, in registration order, after the built-in redaction (address value bags, the `actionLogRedactionProvider` keys). Each redactor receives the previous one's output and may mask values or drop entries. Pages with no entries skip the redactors.
- Every caller of `redactActionLogEntries` is covered: `GET /api/audit_logs/audit-logs/actions` (list), `GET /api/audit_logs/audit-logs/actions/export` and `GET /api/sales/document-history`.
- **Failure policy: fail closed with a 500.** When a redactor throws, returns a non-array, or its registration is present but fails to resolve, the error is reported (`reportError`, code `audit_logs.action_log_redactor_failed`) and `redactActionLogEntries` throws `CrudHttpError(500, { error: <generic translated message>, code: 'ACTION_LOG_REDACTION_FAILED' })`. The list and export routes answer with that body; the sales history route already forwards `CrudHttpError` bodies. Dropping entries was rejected: it would silently shorten an audit trail and desynchronise `total`/pagination, so an operator could not tell a broken provider from an empty history. No unredacted entry is ever returned and the provider's error message never reaches the response.
- Without redactors the response is unchanged.

### S7 Request-scope `after` interceptors

- **Change.** The dispatcher runs request-scope interceptors `before` only (`route.ts:697`). Add an `after` phase for request-scope interceptors with the same matching rules. It can rewrite the JSON body of a successful response, or replace it with 404.
- **Purpose.** This is the safety net for third-party and custom routes that S6 does not retrofit. A consumer can register an interceptor for `/api/<module>/*` that projects or hides records by id.
- **Streaming responses** and non-JSON bodies pass through untouched, and the interceptor is told so.
- **Dynamic matching.** `targetRoute` is static, but a provider's governed routes come from a runtime registry. An interceptor may declare `matches?({ path, method, scope }) => boolean`, evaluated only after `targetRoute`, `methods` and `scope` match. When it returns false the interceptor is not selected for the request: no `before`/`after` runs and a request-scope `after` does not make the dispatcher read or re-serialize the body. This lets a provider target `*` with an `after` that only touches routes it governs.

- **Rejection code.** `InterceptorBeforeResult` takes an optional `code?: string`. When a `before` hook rejects (`ok: false`) with a non-empty `code`, the interceptor runner adds it to the JSON error body as `code`, next to `error` (the existing `{ error, code }` convention of `CrudHttpError` bodies). Every caller that turns a rejection into a response forwards that body unchanged, so both the CRUD factory (route scope) and the catch-all dispatcher (request scope) return it, for example 403 `{ error, code: 'ACCESS_SCOPE_WRITE_DENIED' }`. Without `code` the body is unchanged.

- **Command input key removal.** `CommandInterceptorBeforeResult.modifiedInput` is shallow-merged, so it cannot drop a key. A command `beforeExecute` may return `removeInputKeys?: string[]` (top-level keys). `runCommandInterceptorsBefore` collects them across every matching interceptor (deduplicated, empty strings ignored) and returns them as `removeInputKeys`; interceptors later in the chain still see the key. The command bus builds the executed input with `applyCommandInterceptorInput(input, outcome)`: first every `modifiedInput` is merged, then every collected key is deleted. Removals therefore win over modifications, including a later interceptor's `modifiedInput` that sets the same key. Without `removeInputKeys` the input is built exactly as before.

### S8 UI

- **Switcher handle.** Render the organization switcher through a new component handle `section:backend.organization-switcher` in `BackendHeaderChrome.tsx`. The default component stays the current app file. Mirror the change into the create-app template (`yarn template:sync:fix`).
- **Generic `_access` rendering.**
  - If a record in a CRUD response carries `_access: { canEdit?: boolean; fields?: Record<string, 'editable' | 'read_only' | 'masked' | 'hidden'> }`, `CrudForm` renders the fields accordingly and `DataTable` hides `hidden` columns and shows masked cells as masked.
  - Without `_access`, nothing changes.
  - This is a rendering convention, not a policy. It is useful to any module that already computes per-record permissions.
  - **What `CrudForm` does with it** (decided 2026-12-10):
    - `read_only` renders the field disabled, with a lock icon and a tooltip;
    - `masked` renders the provider's mask value as read-only, and the value is never submitted;
    - `hidden` removes the field and its group when empty;
    - `canEdit: false` disables submit and shows a notice.
  - **What `DataTable` does with it:**
    - a column is hidden when every row on the page marks it `hidden`;
    - single `hidden` or `masked` cells render the mask;
    - row actions for edit and delete are disabled when `canEdit` is false.
  - **Custom detail pages** that do not render `CrudForm` (for example the CRM person, company and deal detail pages) get a small hook, `useRecordAccess(record)`, returning the same states. Step 9 applies it to the CRM detail pages; other custom pages adopt it as needed.
  - Labels come from `ui` locale files; status styling uses DS tokens only.
  - **Replaceable renderers** (added 2026-12-11). The two record-access renderers resolve through the component-replacement registry (`useRegisteredComponent`), so a provider can replace or wrap them, for example to put a "Reveal" action on the masked value itself. Both handles are literal `ComponentReplacementHandles.section(...)` calls, are registered as bound framework hosts in the module-facts extractor, and are FROZEN like other handle ids:

    | Handle | Exported constant | Host | Props |
    |---|---|---|---|
    | `section:record-access.masked-value` | `RECORD_ACCESS_MASKED_VALUE_HANDLE` (`@open-mercato/ui/backend/access/RecordAccessMaskedValue`) | `DataTable`, for every `hidden` or `masked` cell | `RecordAccessMaskedValueProps = { entityId?: string; recordId?: string; field?: string; level?: FieldAccessLevel; value?: unknown }` |
    | `section:record-access.field-lock` | `FIELD_ACCESS_LOCK_HANDLE` (`@open-mercato/ui/backend/access/FieldAccessLockIcon`) | `CrudForm`, beside every `read_only` or `masked` field | `FieldAccessLockIconProps = { entityId?: string; recordId?: string; field?: string; level: FieldAccessLevel }` |

    - `DataTable` passes `entityId` = its first resolved `entityId`/`entityIds` entry (undefined when the host passes none), `recordId` = the row's string `id` (undefined when absent), `field` = the column's `accessorKey` or, failing that, its id, `level` = the cell's `_access` level, and `value` = the raw cell value (the provider's mask token for `masked`).
    - `CrudForm` passes `entityId` = the form's primary entity id, `recordId` = `initialValues.id`, `field` = the field id, and `level`.
    - `field` and `level` are optional on the masked value and `field` on the lock icon only so existing direct callers (`<RecordAccessMaskedValue />`, `<FieldAccessLockIcon level=… />`) keep compiling; both hosts always pass them. Prop types are ADDITIVE-ONLY.
    - The default renderers (`RecordAccessMaskedValueBase`, `FieldAccessLockIconBase`) render exactly the previous markup and ignore the new props; no wrapper element is added around them.

### S9 Background subject

- **Payload convention.** Jobs enqueued from a request carry `accessSubject` in the payload. Add a helper, `withAccessSubject(payload, subject)`, and a reader, `readAccessSubject(payload)`.
- **Workers that read governed data** call `readAccessSubject` and fall back to `systemAccessSubject(tenantId, '<worker-name>')`. Retrofit:
  - search reindex (`search-indexer.ts:600-650`, system);
  - data_sync export (`sync-export.ts`, principal when `scope.userId` is set, otherwise system);
  - the CRUD export path;
  - bulk deal operations (`bulkDeals.ts:141`, principal).
- **`buildTrustedCommandContext`** keeps its `reason`, which becomes the system subject's reason when a command reads data.

### Activation

- **`apps/mercato/src/modules.ts`** gains the entry for the consumer module behind its own flag, like the other enterprise entries (`modules.ts:265-310`). Mirror it into the template.
- **Role features for existing tenants: grant once per module** (decided 2026-12-10).
  - **Problem.** The existing `sync-role-acls` (`ensureDefaultRoleAcls`, `setup-app.ts:640-700`) merges the defaults of **every** enabled module into `admin`, `employee` and custom roles. Run automatically, it would silently restore features an administrator deliberately removed. So it is not run on migrate.
  - **Ledger.** New, narrower behavior keeps a per-tenant ledger in the existing `module_configs` table (`module_id = 'auth'`, `name = 'default_role_features_applied'`, tenant-scoped). The value maps each module id to the role features already granted from that module's defaults.
  - **On `yarn mercato db migrate`** (after migrations), for each tenant and each enabled module:
    - a module absent from the ledger gets its defaults granted, then is recorded;
    - a module present in the ledger gets only the features added to its defaults since the recorded set, then the record is updated;
    - features recorded in the ledger are never granted again, so a deliberate removal stays removed.
  - **Baseline.** The first run on a tenant without a ledger records every enabled module whose default features any role already holds, without granting anything. A module none of whose default features is held by any role counts as newly enabled and is granted. Enabling the consumer module in the same deploy as this change therefore still works.
  - **Invalidation and log.** RBAC caches for the tenant are invalidated as `sync-role-acls` does today. Each grant is logged with module, role and features.
  - **Unchanged and opt-out.** `sync-role-acls` keeps its current full-merge behavior for operators who want it. `OM_AUTO_GRANT_MODULE_ROLE_FEATURES=false` turns the migrate step off.
- **Generator plugins** marked `required: true` fail `yarn generate` with the load error instead of being skipped. A plugin counts as marked when a plugin object literal in `generators.ts` (one that also declares `id`) sets `required: true`, or when a loaded plugin entry that is not a valid `GeneratorPlugin` carries `required: true`. Unmarked plugins are still skipped, but no longer silently: a failed load or an invalid entry prints a `[generate]` warning naming the module and the error (matches `UPGRADE_NOTES.md`). A plugin may declare `validate({ pluginId, entries })`, run after discovery and before plugin outputs are written. Entries carry `moduleId`, `sourceFile`, `importPath`, `importName` and `readSource()`; they are never imported, because convention files have runtime imports (app aliases, DI, ORM) that cannot be resolved at generate time and `generators.ts` itself may use only `import type`. Declared values must therefore be checked from source text. A throw fails `yarn generate` for a `required: true` plugin and prints a `[generate]` warning otherwise (the output is still written).

## Architecture

```mermaid
flowchart LR
  subgraph OSS
    REQ[Request] --> DISP[Dispatcher: S3 effective org, S4 route context]
    DISP --> CRUD[makeCrudRoute]
    DISP --> CUSTOM[Custom routes, AI tools, widgets]
    CRUD --> QE[Query engines: S1]
    CRUD --> FP[S5 projection]
    CUSTOM --> FAC[S6 facade]
    SEARCH[Search: S2] --> QE
    JOBS[Workers: S9] --> QE
    WDS[WidgetDataService: S6] --> QE
  end
  subgraph Provider module
    QH[accessScopeQueryHook]
    FH[accessScopeFieldHook]
    RBAC[rbacService override]
    SW[switcher replacement: S8]
  end
  QE -. decide .-> QH
  FAC -. decide/project .-> QH
  FAC -.-> FH
  FP -.-> FH
  DISP -. resolveEffectiveOrganization .-> RBAC
```

**Caching.** Decisions are cached per request, keyed by `(entityId, subject)`. Cross-request caching belongs to the provider. The CRUD list cache includes the fingerprint (S1).

**Performance budget.** With no provider: no measurable change (benchmark in S1). With a provider: one `decide` per entity per request plus the cost of the provider's terms.

## Data Models

No new tables or columns. The role-feature ledger is one tenant-scoped row in the existing `module_configs` table (see § Activation).

## API Contracts

- **New request header:** `x-om-effective-organization` (optional).
- **New response header:** `x-om-organization-adjusted` (only when a provider adjusts).
- **New error codes:**
  - 409 `ORGANIZATION_SELECTION_ADJUSTED`;
  - 403 `ORGANIZATION_OUTSIDE_SCOPE`;
  - 403 `ACCESS_FIELD_QUERY_DENIED`.
  - 500 `ACTION_LOG_REDACTION_FAILED` (audit-log list/export, sales document history).

  Each is returned only when a provider makes that decision.
- **Optional record key:** `_access` on CRUD records, present only when a module adds it. It is never written to a CRUD export (any format).

## Migration & Backward Compatibility

| Surface | Change | Class |
|---|---|---|
| `QueryOptions`, `SearchOptions` | optional `accessSubject` | additive |
| `QueryOptions`, `InterceptorBeforeResult` | optional `accessTerms` (narrow-only) | additive |
| `SearchStrategy` | optional `supportsAccessTerms` | additive |
| DI keys | `accessScopeQueryHook`, `accessScopeFieldHook` (optional) | additive |
| DI keys | `aclFeatureCatalogProviders` (optional array) | additive |
| rbac service | optional `resolveEffectiveOrganization` | additive |
| Interceptors | request-scope `after` phase | additive |
| Interceptors | optional `InterceptorBeforeResult.code`, returned as `code` in the rejection body | additive |
| `AccessScopeFieldHook` | optional `stripUnchangedFields`, called by the CRUD factory on POST/PUT before validation | additive |
| DI keys | `actionLogRedactors` (optional array of `ActionLogRedactor`) | additive |
| Audit-log list/export | 500 `ACTION_LOG_REDACTION_FAILED` only when a registered redactor fails | additive |
| Command interceptors | optional `CommandInterceptorBeforeResult.removeInputKeys`, applied after all `modifiedInput` merges | additive |
| Component handles | `section:backend.organization-switcher` | additive |
| Component handles | `section:record-access.masked-value`, `section:record-access.field-lock` (handle ids FROZEN; prop types ADDITIVE-ONLY) | additive |
| `createRecordReadGuard` / `resolveRouteRecordReadGuard` / `resolveAiToolRecordReadGuard` | optional trailing `options.organizationScope`; `canRead` optional `target`; `filterRows`/`readRows` optional `getOrganizationId`; guard exposes `organizationScope`, `isOrganizationReadable` | additive (opt-in) |
| Response | optional `_access` | additive |
| CLI | `db migrate` grants default role features of newly enabled modules once per tenant, tracked in a `module_configs` ledger (opt-out flag); `sync-role-acls` unchanged | behavior change; documented in `UPGRADE_NOTES.md` |
| Generator plugins | `required: true` fails generation | additive opt-in |

No removals, renames or signature changes. All entries go into `BACKWARD_COMPATIBILITY.md`.

## Implementation Plan

All seams ship in **one PR** (decided 2026-12-10). Inside it, each step below is one atomic commit, in this order, so review can go commit by commit and a step can be reverted alone. After every commit the tree builds, the inert-path tests pass, and nothing changes without a provider.

| Step | Commit content | Depends on |
|---|---|---|
| 1 | Shared contract: types, term AST and SQL compiler, facade, subject helpers, fixture provider, BC entries | none |
| 2 | S4 route feature context and S3 effective organization (client header provider, `resolveEffectiveOrganization` delegation, page `requiredFeatures`, interceptor effective org) | 1 |
| 3 | S1 in the basic engine, the hybrid engine and both CRUD branches, plus the cache fingerprint and an inert-path benchmark | 1, 2 |
| 4 | S5 field validation and projection, including the fallback branch | 3 |
| 5 | S2 search: token and pgvector terms, dropping unsupported strategies, callers' subjects, indexer exclusion | 3 |
| 6 | S6 facade retrofit in customers (routes, widgets, AI tools) | 3, 4 |
| 7 | S6 retrofit in sales, catalog and `WidgetDataService`, plus the OSS coverage test | 6 |
| 8 | S7 request-scope `after` interceptors | 1 |
| 9 | S8 switcher handle (app and template), generic `_access` rendering in `CrudForm` and `DataTable` | 2 |
| 10 | S9 job subject convention and worker retrofit; activation (grant-once role features ledger on migrate, required generator plugins) | 3 |

PR handling:
- **Gate.** The full validation gate runs before the PR is opened, plus a checkpoint run of the integration tests after steps 3, 7 and 10.
- **PR body.** It lists the steps with their commit hashes and a "reviewing by commit" guide, which marks the review-heavy commits (3, 4, 5) apart from the mechanical retrofits (6, 7).
- **Labels.** `risk-high`, because it touches the query engines, the dispatcher and the CRUD factory, even though every path is inert without a provider.
- **Fallback.** If a reviewer rejects a single seam, that commit is reverted inside the PR. The PR is not split, unless the reviewer asks.

### Testing

Every seam has two test sets with the fixture provider: **absent** (byte-identical SQL or output; snapshot of generated SQL) and **present**.

The "present" set includes:
- **S1:** the term survives `{ $or: [] }`; joins and subqueries are scoped; `exportScope=full` returns the same ids as the list; the fallback branch is scoped; a governed entity without a subject raises.
- **S2:** page 2 has no holes; unsupported strategies drop governed types; excluded fields are absent from the index.
- **S5:** rejected filter, sort and aggregate; masked and dropped fields in list, detail, export and fallback.
- **S6:** each retrofitted route returns 404 or a projected body.
- **S3:** a 409 on an adjusted write.
- **S8:** `_access` renders read-only, masked and hidden states.

Integration tests (Playwright, self-contained, using a test-only module that registers the fixture provider):
- a list, a detail, an export and a search on `customers:customer_deal`;
- a dashboard widget;
- an AI tool read;
- `CrudForm` with a read-only field;
- a page whose selection is adjusted.

## Risks & Impact Review

| # | Risk | Mitigation |
|---|---|---|
| 1 | A future read path bypasses the seams | Coverage test (S6), the S7 safety net, a fail-closed subject requirement for governed entities |
| 2 | The term is applied twice in the hybrid engine | It is applied only by the engine that builds the SQL; snapshot tests on delegated paths |
| 3 | Performance on large lists | Per-request decision cache; the provider owns indexes; benchmark gate in step 3 |
| 4 | Fulltext and vector results shrink for governed types | Documented; capable strategies still return; a provider can add Meilisearch filter support later |
| 5 | The migrate step grants features an operator did not expect | Grants only defaults of newly enabled modules or newly added defaults, never re-grants recorded ones; baseline grants nothing for modules already in use; each grant logged; opt-out flag; `UPGRADE_NOTES.md` |
| 6 | `_access` becomes a de facto policy API | Documented as rendering-only; the server remains authoritative through S1/S5 |
| 7 | One PR is large (~40 retrofitted routes, both engines, search, UI) | One atomic commit per step with a by-commit review guide; retrofits are mechanical (three facade calls) and separated from engine changes; checkpoint integration runs |

## Open Questions

1. ~~**Activation default.**~~ Resolved 2026-12-10: the consumer's `modules.ts` flag defaults to **off**, like the other enterprise modules.
2. ~~**Role features on migrate.**~~ Resolved 2026-12-10: grant once per module through a ledger (option D). A full `sync-role-acls` on migrate was rejected because it restores deliberately removed features.
3. ~~**`_access` rendering.**~~ Resolved 2026-12-10: generic rendering in OSS `CrudForm` and `DataTable` (option A), plus `useRecordAccess` for custom detail pages.

## Changelog

### 2026-12-11
- `createRecordReadGuard`, `resolveRouteRecordReadGuard` and `resolveAiToolRecordReadGuard` take an optional `{ organizationScope: { allowedOrganizationIds } }`; with a non-null list, `canRead` (given the record's `organizationId`), `filterRows` and `readRows` also reject records outside the caller's organizations, provider or not, and the 404 hides their existence. Opt-in; no existing call site changed, after an audit found every primary read already organization-scoped (S6).
- CRUD exports (`csv`, `json`, `xml`, `markdown`; view and `exportScope=full`; engine and ORM fallback branches) drop the `_access` metadata key after field projection, so it no longer leaks as an "Access" column; masked values stay masked (S5).
- `RecordAccessMaskedValue` (`DataTable`) and `FieldAccessLockIcon` (`CrudForm`) resolve through the component-replacement registry under `section:record-access.masked-value` / `section:record-access.field-lock`, receive `{ entityId?, recordId?, field, level }` (plus `value` for the masked value) from their hosts, and are bound framework hosts in the module-facts extractor; default rendering is unchanged (S8).
- `ACTION_LOG_REDACTORS_DI_KEY` / `ActionLogRedactor` / `registerActionLogRedactor` (`audit_logs/lib/actionLogRedaction.ts`) let a provider mask action-log entries after the built-in redaction on the audit-log list, the export and sales document history; a failing redactor fails the page closed with 500 `ACTION_LOG_REDACTION_FAILED` (S6).
- `AccessScopeFieldHook.stripUnchangedFields?` lets a provider drop unchanged masked values from a POST/PUT body asynchronously; `makeCrudRoute` calls it before schema validation and `mapInput`, with the record id on updates and `null` on creates, honouring `fieldHookAppliesTo` (S5).
- `CommandInterceptorBeforeResult.removeInputKeys?` lets a command `beforeExecute` delete top-level input keys; collected across interceptors and applied by the command bus after all `modifiedInput` merges (`applyCommandInterceptorInput`) (S7).
- `ACL_FEATURE_CATALOG_PROVIDERS_DI_KEY` / `AclFeatureCatalogProvider` (`lib/auth/featureCatalog.ts`) let modules add tenant-scoped features to `GET /api/auth/features`; declared features win on id collisions and a failing provider is reported and skipped.
- `AccessFieldQueryDeniedError` accepts an optional third argument `{ providerCode }`; the CRUD factory error mapper returns it as `code`, defaulting to `ACCESS_FIELD_QUERY_DENIED` (S5).
- A field hook whose optional `governs` returns false for an entity is skipped for it on every path (validation, projection, mask checks), and no access subject is required; `fieldHookAppliesTo` is the shared check. Hooks without `governs` behave as before (S5).
- `GET /api/eudr/product-mappings/suggestions` passes the requesting principal as `accessSubject` to its catalog product read (S6).
- `PageAccessContextValue` gains optional `pageTitle` / `pageTitleKey`, filled by the backend catch-all from the route's `title` / `titleKey` (S4).
- `InterceptorBeforeResult.accessTerms?` lets a route-scope CRUD GET `before` interceptor contribute `RowAccessTerm[]`; ANDed with the hook decision via `narrowRowAccessDecision`, passed to both engines as `QueryOptions.accessTerms`, applied on both CRUD branches and exports, fingerprinted into the list cache key; narrow-only, applies without a hook, empty array = no change (S1).
- `InterceptorBeforeResult.code?` carries a stable machine-readable code for a `before` rejection; the runner returns it as `code` in the JSON error body on both the CRUD factory and the catch-all dispatcher paths (S7).
- `GeneratorPlugin.validate?` lets a plugin reject its discovered entries during `yarn generate` (§Activation).
- Backend catch-all page mounts `PageAccessProvider` with the page's `requireFeatures` and, under an `rbacService.resolveEffectiveOrganization` override, the resolved organization; `usePageAccessContext()` also works outside the provider (header chrome) (S4).
- Interceptors may declare an optional `matches({ path, method, scope })` evaluated in addition to `targetRoute` (S7).
- Request-scope `InterceptorContext` carries the route's `requireFeatures` (S4), so interceptors no longer re-read the API route manifest.
- `RowAccessTerm` gains `{ op: 'not', term }` (additive union member), compiled by the SQL compiler, the ORM filter compiler (`$not`) and walked by `rowAccessTermHasExists`.
- `resolveEffectiveOrganization` may return `null` to defer to the built-in organization logic, so an override is inert for principals without enterprise configuration.

### 2026-12-10
- Decisions: consumer flag off by default; role features granted once per module via a `module_configs` ledger; `_access` rendered generically in OSS.
- Delivery changed from ten PRs to one PR with ten ordered commits.
- Initial draft, verified against `origin/main` @ `99ce3797ad`.
