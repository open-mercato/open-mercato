# Code Review Checklist — Full Reference

Apply every applicable section based on which files changed. Skip sections that don't apply to the diff.

## 1. Architecture & Module Independence

- [ ] No direct ORM relationships between modules (use FK IDs, fetch separately)
- [ ] No direct module-to-module function calls for side effects (use events)
- [ ] No direct imports from other modules' business logic
- [ ] Cross-module data uses extension entities declared in `data/extensions.ts`
- [ ] Entity access: optional chaining for cross-module IDs — `(E as any).catalog?.catalog_product`
- [ ] Optional integration is soft-optional: a module that only sometimes runs alongside a peer resolves the peer's service inside `try/catch` (a `tryResolve` helper) and degrades gracefully when absent — never an unconditional `container.resolve('<peerService>')` or a hard `requires` on an optional peer; the optional consumer owns the glue (subscriber / enricher / widget), not the upstream module
- [ ] Entity IDs resolved at runtime via `getEntityIds()`, not at import time
- [ ] All queries on tenant-scoped entities filter by `organization_id` AND `tenant_id`
- [ ] No cross-tenant data leaks in API responses
- [ ] Cross-module customer/host references are resolved under trusted tenant + organization scope and persist only scalar IDs plus intentional snapshots — no duplicate local identity and no cross-module ORM relation
- [ ] Services resolved via DI (Awilix) — never `new` directly
- [ ] No hardcoded module-specific logic in `setup-app.ts`
- [ ] Code placed in correct location (core features in `packages/`, app-specific in `apps/mercato/src/modules/`)
- [ ] No code added directly in `apps/mercato/src/` outside of `modules/`
- [ ] `@open-mercato/shared` has zero domain dependencies — no imports from `@open-mercato/core`

## 2. Security & Authentication

- [ ] All inputs validated with zod schemas in `data/validators.ts`
- [ ] TypeScript types derived from zod via `z.infer<typeof schema>` (no manual interface duplication)
- [ ] No `any` types — use zod + `z.infer`, narrow with runtime checks
- [ ] Every API endpoint declares auth guards (`requireAuth`, `requireRoles`, `requireFeatures`)
- [ ] Passwords hashed with bcryptjs (cost >= 10)
- [ ] No credentials logged or included in error responses
- [ ] Auth endpoints return minimal error messages (no "email not found" vs "wrong password" distinction)
- [ ] `findWithDecryption`/`findOneWithDecryption` used instead of raw `em.find`/`em.findOne`
- [ ] `tenantId` and `organizationId` supplied to decryption helpers
- [ ] No hand-rolled AES/KMS — use `TenantDataEncryptionService`
- [ ] GDPR-relevant fields update encryption defaults in `src/modules/entities/lib/encryptionDefaults.ts`
- [ ] Every new database table is registered in the owning module's `privacy.ts` (`dataClasses` or `exemptTables` with a reason), and `privacy-coverage-baseline.json` did not grow
- [ ] No sensitive fields (passwords, tokens, SSNs, bank accounts) exposed in search indexes
- [ ] `fieldPolicy.excluded` defined for sensitive fields in search config
- [ ] `fieldPolicy.hashOnly` used for PII needing exact-match but not fuzzy search
- [ ] No sensitive data cached without encryption

## 3. Data Integrity & ORM

- [ ] `yarn db:generate` is the default for entity schema changes; targeted scoped SQL migrations (e.g., data migrations or avoiding unrelated generator churn) are permitted; schema changes must come with an updated `migrations/.snapshot-open-mercato.json` (per `packages/core/AGENTS.md`)
- [ ] When entities changed, the corresponding migration file and updated `.snapshot-open-mercato.json` are included in the diff
- [ ] UUID primary keys with `defaultRaw: 'gen_random_uuid()'`
- [ ] Standard columns present: `id`, `created_at`, `updated_at`, `organization_id`, `tenant_id`
- [ ] Soft delete via `deleted_at` (not hard delete for historical records)
- [ ] Table names: plural snake_case
- [ ] Column names: snake_case
- [ ] Junction tables for many-to-many relationships
- [ ] Explicit foreign keys (no implicit ORM resolution across modules)
- [ ] `withAtomicFlush` used when mutating entities across phases that include queries
- [ ] Scalar changes flushed BEFORE relation syncs that query on same `EntityManager`
- [ ] No `em.find`/`em.findOne` between scalar mutations and `em.flush()` without `withAtomicFlush`
- [ ] Transactions are atomic — all-or-nothing semantics
- [ ] **New monetary values use the Money shapes** (`@open-mercato/shared/lib/money`): `Money` in domain code (service signatures, command internals, calculations), `MoneyInput` (`moneyInputSchema`, resolved with `resolveMoney`) in validated request and response payloads, `MoneySnapshot` (`snapshotMoney`/`restoreMoney`) in trusted messages (queues, caches, events, JSON state), and `MoneyColumns` for persisted fields (`@open-mercato/shared/lib/db/moneyColumns`) — no new `number` or bare decimal-string money fields and no new `<field>Exact` pairs. Code that only touches existing money fields is exempt. `yarn money:check-new-code` lists likely misses (advisory; exceptions in `.ai/money-allowlist.json`)
- [ ] A `Currency` comes only from `resolveCurrency(container, { code, tenantId, organizationId })` — never built by hand or from the ISO table; `restoreMoney` / `moneyFromColumns` read only snapshots the system wrote itself (request input goes through `moneyInputSchema` + `resolveMoney`, and a field that must be in minor units rejects `!fitsCurrencyPrecision(money)` with a 400)
- [ ] Every `divideMoney`, `convertMoney`, `rescaleMoney`, `roundMoney` and `allocateMoney` call passes an explicit rounding / `decimalPlaces`; a `CurrencyMismatchError` is not swallowed by a `try`/`catch`

## 4. API Routes

- [ ] `openApi` exported for documentation generation
- [ ] `metadata` exported with auth guard declarations
- [ ] `makeCrudRoute` used with `indexer: { entityType }` for query index coverage
- [ ] Zod validation on all request inputs
- [ ] Tenant scoping applied in all queries, in the organization the user selected: custom handlers use `resolveAuthorizedOrganizationIdForRequest` / `resolveOrganizationScopeForRequest`, never raw `auth.orgId` or `resolveActiveOrganizationId(auth)` (both give a non-superadmin the home organization); a superadmin branch that drops scope filters states why
- [ ] Public request/OpenAPI schemas do not accept or require runtime `tenantId` / `organizationId`; handlers derive scope from trusted context and ignore same-named payload fields
- [ ] `apiCall`/`apiCallOrThrow` used — no raw `fetch`
- [ ] `readJsonSafe(response, fallback)` for JSON parsing — no `.json().catch()`
- [ ] CRUD operations use `createCrud`/`updateCrud`/`deleteCrud`
- [ ] Local validation errors thrown via `createCrudFormError(message, fieldErrors?)`
- [ ] `pageSize` <= 100 for list endpoints
- [ ] Export handler functions (`GET`, `POST`, `PUT`, `DELETE`) matching HTTP method

## 5. Events

- [ ] Events declared in the emitting module's `events.ts`
- [ ] `createModuleEvents()` used with `as const` for type safety
- [ ] Event fields include `id` (required), `label` (required), `category`
- [ ] `yarn generate` run after creating/modifying `events.ts`
- [ ] No undeclared events emitted
- [ ] Subscribers export `metadata` with `{ event, persistent?, id? }`
- [ ] One side effect per subscriber file
- [ ] Persistent subscribers are idempotent (may be retried)
- [ ] Ephemeral subscribers used only for real-time UI updates and cache invalidation

## 6. Commands & Undo/Redo

- [ ] All write operations implemented as commands via `registerCommand`
- [ ] Multi-step operations use compound commands
- [ ] Every command is undoable with before/after snapshots
- [ ] Each declared create/update/delete/action command independently reaches its required lock/transaction and undo seams; helper names elsewhere in the module are not evidence for that command
- [ ] Create undo removes or soft-deletes the created record, while delete undo restores it; event/audit side effects match the resulting lifecycle state
- [ ] `extractUndoPayload()` used from `@open-mercato/shared/lib/commands/undo.ts`
- [ ] Custom field snapshots captured in `snapshot.custom`
- [ ] Undo restores via `buildCustomFieldResetMap(before.custom, after.custom)`
- [ ] `buildLog()` loads snapshots via forked `EntityManager` or `refresh: true`
- [ ] Side effects (`emitCrudSideEffects`) called OUTSIDE `withAtomicFlush`
- [ ] Both `emitCrudSideEffects` and `emitCrudUndoSideEffects` include `indexer: { entityType, cacheAliases }`
- [ ] Availability/uniqueness decisions that race use a database constraint, lock, compare-and-swap, or one atomic claim seam; no read/check followed by an unguarded create
- [ ] Upsert/settings pages (row created by the first save) send `buildUpsertOptimisticLockHeader(updatedAt)` (or `optimisticLockUpdatedAt={updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION}`); the server checks before create and maps a unique violation to the standard 409 (`optimisticLockConflictFromUniqueViolation`)
- [ ] Idempotency retries return the original outcome and concurrent contenders have a deterministic single winner

## 7. Search Configuration

- [ ] `search.ts` created for every module with searchable entities
- [ ] Exports `searchConfig: SearchModuleConfig`
- [ ] `checksumSource` included in every `buildSource` return
- [ ] `fieldPolicy.excluded` defined for sensitive fields
- [ ] `fieldPolicy.hashOnly` defined for PII fields (email, phone, tax_id)
- [ ] `formatResult` defined for every entity using tokens strategy
- [ ] No encrypted/sensitive fields in `buildSource` text output
- [ ] Entity ID format matches `module:entity_name` exactly
- [ ] `SearchService` used for direct search, `SearchIndexer` for config-aware indexing

## 8. Cache

- [ ] Resolved via DI: `container.resolve('cache')` — never raw Redis/SQLite
- [ ] Scoped to tenant: `tenantId` in keys or `runWithCacheTenant()`
- [ ] Tag-based invalidation for CRUD side effects via `cache.deleteByTags([...])`
- [ ] Every write operation lists which cache tags it invalidates
- [ ] Nested data declares invalidation chains (child change invalidates parent cache)
- [ ] No stale cross-tenant data possible
- [ ] No sensitive data cached without encryption

## 9. Queue & Workers

- [ ] Workers are idempotent — duplicate execution MUST NOT corrupt data
- [ ] `metadata` exported with `{ queue, id?, concurrency? }`
- [ ] Concurrency <= 20
- [ ] I/O-bound: concurrency 5-10; CPU-bound: 1-2; database-heavy: 3-5
- [ ] Works with both `local` and `async` strategies
- [ ] Tenant-wide or organization-optional jobs use an explicitly installed system-scope contract; ordinary jobs carry trusted tenant + organization and never infer scope from payload records

## 10. Module Setup

- [ ] `defaultRoleFeatures` in `setup.ts` mirrors features from `acl.ts`
- [ ] Lifecycle hooks: `onTenantCreated`, `seedDefaults`, `seedExamples` as needed
- [ ] All hooks are idempotent — re-running MUST NOT create duplicates
- [ ] No hardcoded module-specific logic in `setup-app.ts`
- [ ] No direct imports of another module's seed functions
- [ ] `getEntityIds()` used at runtime for cross-module lookups

## 11. Custom Fields & Entities

- [ ] Custom entities declared in `ce.ts` under `entities[].fields`
- [ ] Generated IDs referenced via `E.<module>.<entity>`
- [ ] `collectCustomFieldValues()` used in form submission
- [ ] `splitCustomFieldPayload`, `normalizeCustomFieldValues`, `normalizeCustomFieldResponse` from `@open-mercato/shared`
- [ ] DSL helpers used: `defineLink`, `entityId`, `cf.*` from `@open-mercato/shared/modules/dsl`

## 12. UI & Backend Pages

### Forms
- [ ] `CrudForm` used for all create/edit flows — never custom forms
- [ ] Dialog forms use `embedded={true}`
- [ ] Zod schema drives validation, field errors via `createCrudFormError`
- [ ] `fields` and `groups` in memoized helpers
- [ ] `entityIds` passed when custom fields involved
- [ ] `FormHeader` and `FormFooter` from `@open-mercato/ui/backend/forms`

### Tables
- [ ] `DataTable` used for all list views — never manual tables
- [ ] Column truncation: `meta.truncate` and `meta.maxWidth` set where needed
- [ ] `RowActions` with stable `id` values (`edit`, `open`, `delete`)
- [ ] `rowClickActionIds` configured if needed
- [ ] `pageSize` <= 100
- [ ] Exports: `buildCrudExportUrl` + `exportOptions` on `DataTable`

### Data loading
- [ ] No org data in module-level caches, globals or a private `QueryClient` unless keyed by `useOrganizationScopeVersion()`; shell chrome outside page content has the hook in its deps (page content remounts on an organization switch)
- [ ] Browser-side bulk loops use `runBulkDelete` / `runClientBulkOperation`, not a page-local loop

### Feedback & States
- [ ] `flash()` for all user feedback — never `alert()` or custom toast
- [ ] `LoadingMessage` and `ErrorMessage` from `@open-mercato/ui/backend/detail`
- [ ] `TabEmptyState` for empty but healthy sections
- [ ] `Notice` (compact/variant) for inline hints and warnings

### Keyboard & UX
- [ ] Every dialog: `Cmd/Ctrl+Enter` submit, `Escape` cancel
- [ ] `FormHeader mode="detail"` for view pages, `mode="edit"` for CrudForm pages

## 13. i18n & Translations

- [ ] No hardcoded user-facing strings
- [ ] Client-side: `useT()` from `@open-mercato/shared/lib/i18n/context`
- [ ] Server-side: `resolveTranslations()` from `@open-mercato/shared/lib/i18n/server`
- [ ] Translation keys in module locale files
- [ ] Notification strings use `<module>.notifications.*` keys

## 14. Naming Conventions

- [ ] Module folders: plural, snake_case (exceptions: `auth`, `example`)
- [ ] Module `id`: matches folder name (plural, snake_case)
- [ ] JS/TS identifiers: camelCase
- [ ] Database tables: plural snake_case
- [ ] Database columns: snake_case
- [ ] ACL features: `<module>.<entity>.<action>`
- [ ] Event IDs: `<module>.<entity>.<past_tense_verb>`
- [ ] No one-letter variable names

## 15. Code Quality

- [ ] No `any` types introduced
- [ ] No `unknown` or `any` exported from shared packages
- [ ] Narrow, typed interfaces exported from shared packages
- [ ] Functional, data-first utilities preferred over classes
- [ ] Boolean parsing: `parseBooleanToken`/`parseBooleanWithDefault`
- [ ] No added docstrings/comments/annotations on unchanged code
- [ ] Self-documenting code — no inline comments needed
- [ ] Imports use correct package paths (see AGENTS.md import table)

## 16. Notifications

- [ ] Types declared in `notifications.ts` with `notificationTypes: NotificationTypeDefinition[]`
- [ ] Event subscribers emit notifications on domain events
- [ ] Client renderers in `notifications.client.ts`
- [ ] Components in `widgets/notifications/`
- [ ] Translation keys: `<module>.notifications.*`
- [ ] `expiresAfterHours` set appropriately

## 17. Widget Injection

- [ ] Widgets declared in `widgets/injection/`
- [ ] Mapped via `widgets/injection-table.ts`
- [ ] Metadata in colocated `*.meta.ts` files
- [ ] Spot IDs follow convention: `crud-form:<entityId>`, `data-table:<tableId>`, `admin.page:<path>`

## 18. AI Tools (MCP)

- [ ] `requiredFeatures` set for RBAC enforcement — never empty
- [ ] Zod schemas for `inputSchema` — never raw JSON Schema
- [ ] Handler returns serializable objects
- [ ] `moduleId` matches module's `id` field
- [ ] `_sessionToken` deleted from args before passing to handler
- [ ] `null` return from token lookup handled — return SESSION_EXPIRED

## 19. Generated Files & Build

- [ ] Files in `apps/mercato/.mercato/generated/` never edited manually
- [ ] `yarn generate` run after adding/modifying module files
- [ ] No imports from generated files in packages (only app bootstrap imports)
- [ ] Project still builds after changes (`yarn build`)
- [ ] Template parity check passes: `yarn template:sync` (for `apps/mercato/src/{app,modules}` vs `packages/create-app/template/src/{app,modules}`)
- [ ] If template drift exists (especially app layout/routes), reviewer asked whether to sync and, if approved, applied `yarn template:sync:fix`

## 20. Testing Coverage

- [ ] Changed behavior is covered by unit tests and/or integration tests
- [ ] High-risk changes (auth, tenant isolation, payments, workflows, undo/redo, eventing) include integration tests
- [ ] Tests validate both happy path and key failure/edge cases
- [ ] Standalone Jest files import `describe` / `it` or `test` / `expect` / `jest` from `@jest/globals` when the app `tsconfig` does not provide Jest globals, and the focused test command discovers and executes them
- [ ] Concurrency-sensitive commands have an executable two-contender test plus deterministic-retry assertion; lifecycle tests distinguish create-undo from delete-undo
- [ ] New API behavior is covered by route-level integration tests
- [ ] Tests of selected-organization-dependent behavior include a non-superadmin case where selected organization ≠ home organization (`createMultiOrgAdmin`); tests of code with a superadmin-specific branch also keep a superadmin case (missing either is a finding)
- [ ] Missing test coverage is explicitly called out in review findings with proposed test files/cases

## 21. Backward Compatibility (Critical)

Every item below refers to `BACKWARD_COMPATIBILITY.md` (linked from root `AGENTS.md`). A violation is **Critical** unless the deprecation protocol is fully followed.

Modules listed under "Pre-GA Modules Exemption" in `BACKWARD_COMPATIBILITY.md` are exempt from this section for their own surfaces, except the `upgrade-notes/unreleased/` fragment, which is still required; shared/core contracts they touch are not exempt.

### Convention Files & Auto-Discovery
- [ ] No convention file renamed or removed (`index.ts`, `acl.ts`, `setup.ts`, `ce.ts`, `search.ts`, `events.ts`, `translations.ts`, `notifications.ts`, `di.ts`, `cli.ts`, etc.)
- [ ] No convention file export name renamed (e.g., `features`, `setup`, `searchConfig`, `eventsConfig`, `translatableFields`)
- [ ] No auto-discovery directory convention changed (routing algorithm for `frontend/`, `backend/`, `api/`, `subscribers/`, `workers/`)

### Type Interfaces
- [ ] No required fields removed from public types (`Module`, `ModuleSetupConfig`, `EventDefinition`, `EntityExtension`, `CustomFieldDefinition`, `InjectionWidgetMetadata`, `InjectionWidgetComponentProps`, `WidgetInjectionEventHandlers`, `SearchModuleConfig`, `NotificationTypeDefinition`, `DashboardWidgetMetadata`, `DashboardWidgetComponentProps`, `OpenApiRouteDoc`, `McpToolDefinition`, `WorkerMeta`, `PageMetadata`)
- [ ] No required field types narrowed (e.g., `string | null` changed to `string`)
- [ ] No existing optional fields removed from public types

### Function Signatures
- [ ] No required parameters removed or reordered on public functions (`createModuleEvents`, `makeCrudRoute`, `findWithDecryption`, `findOneWithDecryption`, `entityId`, `defineLink`, `defineFields`, `cf.*`, `lazyDashboardWidget`, `registerMcpTool`, `apiCall`, `apiCallOrThrow`, `useT`, `resolveTranslations`, `collectCustomFieldValues`, `flash`, `parseBooleanToken`, `parseBooleanWithDefault`, `createCrudOpenApiFactory`)
- [ ] No return type changed in a breaking way
- [ ] New parameters added as optional only (no required params added to existing functions)

### Event IDs
- [ ] No existing event ID renamed (IDs in any module's `events.ts`)
- [ ] No existing event ID removed
- [ ] No existing event payload fields removed (may add optional fields)
- [ ] Deprecated events still emitted during bridge period alongside replacement

## 22. Specs Filename Hygiene

- [ ] New or renamed spec files use `{YYYY-MM-DD}-{slug}.md`
- [ ] Legacy numbered spec files are normalized instead of copied forward into new work
- [ ] No two spec files in `.ai/specs` or `.ai/specs/enterprise` resolve to the same normalized `{YYYY-MM-DD}-{slug}.md` target
- [ ] Filename references/links updated after any normalization

### Widget Injection Spot IDs
- [ ] No existing spot ID renamed or removed
- [ ] No spot ID context/data type changed in a breaking way (may add optional fields)
- [ ] Wildcard spots (`crud-form:*`, `data-table:*`) still match as documented

### API Routes
- [ ] No existing API route URL removed or renamed
- [ ] No HTTP method changed for existing operations
- [ ] No fields removed from existing response schemas (may add new fields)
- [ ] Deprecated routes marked `deprecated: true` in `openApi` and kept functional

### Database Schema
- [ ] No existing table or column renamed
- [ ] No existing column removed (soft-deprecate: stop writing, keep column)
- [ ] No column type narrowed (e.g., `text` → `varchar(50)`)
- [ ] Standard columns preserved (`id`, `created_at`, `updated_at`, `deleted_at`, `is_active`, `organization_id`, `tenant_id`)
- [ ] New columns have defaults (non-breaking addition)

### DI Service Names
- [ ] No existing DI registration key renamed
- [ ] No existing service interface changed in a breaking way

### ACL Feature IDs
- [ ] No existing feature ID renamed (stored in DB role configs)
- [ ] No feature ID removed without data migration for existing role configs

### Notification Type IDs
- [ ] No existing `type` string renamed on `NotificationTypeDefinition`
- [ ] No existing notification type removed

### Import Paths
- [ ] No documented public import path removed without re-export bridge + `@deprecated`
- [ ] Moved modules re-exported from old path

### CLI Commands
- [ ] No existing CLI command or required flag renamed/removed

### Generated Files
- [ ] No generated file export names changed
- [ ] No required fields removed from `BootstrapData`

### Deprecation Protocol (when changing any of the above)
- [ ] `@deprecated` JSDoc added with migration guidance and `earliest-removal=X.Y.Z`
- [ ] Bridge provided (re-export, alias, or dual-emit) for at least one minor version
- [ ] Documented in `upgrade-notes/unreleased/` (plus `upgrade-notes/compatibility-records/` for contract-surface records or `upgrade-notes/security-exceptions/` for Emergency Security Exceptions; never edit `UPGRADE_NOTES.md` directly or append dated entries / manual index links to `BACKWARD_COMPATIBILITY.md` in feature/fix PRs)
- [ ] Spec in `.ai/specs/` with "Migration & Backward Compatibility" section

## 23. Observability & Error Reporting

- [ ] Every new `catch` that does anything other than rethrow — persists a row, sets a `failed` status, dead-letters an item, returns a fallback — also reaches `reportError`, directly or through a chokepoint that does (`integrationLogService.write` at `level: 'error'`, the queue failure paths). `logger.error` alone is NOT reporting: no span exception, no `om.errors` sample, no fingerprint
- [ ] Every `reportError` call passes a `code`: a stable, enumerated `module.reason` token, never an interpolated string (it is a metric label and the backend's grouping key — ids belong in `attributes`). A `code` reaching a chokepoint from outside the framework is narrowed with `groupableCode(value, fallback)`, never trusted
- [ ] Reporting is wrapped where it sits on a durable write path, so a telemetry fault degrades to a warning instead of failing the caller
- [ ] No PII, credentials or record payloads in the reported message or attributes (`integration_logs.payload` never leaves the database)
- [ ] `packages/core` and other non-telemetry packages reach the funnel via `getTelemetryRuntime()?.reportError(...)`, never by importing `@open-mercato/telemetry`
- [ ] No sampling, throttling or suppression added inside `reportError` — volume control belongs to the collector and the backend

## 24. Anti-Pattern Checklist

Flag any of these patterns as violations:

| Anti-Pattern | Severity | Fix |
|---|---|---|
| Removed/renamed event ID without deprecation bridge | Critical | Keep old ID, emit both, deprecate after one minor version |
| New money field as `number`, bare decimal string or `<field>Exact` pair | High | Use the Money shapes from `@open-mercato/shared/lib/money`: `Money` in domain code, `MoneyInput` in payloads, `MoneySnapshot` in messages, `MoneyColumns` in entities |
| Removed/renamed widget spot ID | Critical | Keep old spot ID, add new one additively |
| Removed field from API response schema | Critical | Keep field (set to null/default if no longer meaningful), deprecate |
| Renamed/removed DB column or table | Critical | Keep old column, add new one, backfill, deprecate old |
| Removed/renamed public type field or function param | Critical | Add `@deprecated` alias, keep old signature |
| Removed public import path without re-export | Critical | Re-export from old path with `@deprecated` |
| Contract surface change without spec + migration section | Critical | Create spec with "Migration & Backward Compatibility" section |
| Direct ORM relationships between modules | Critical | Use FK IDs, fetch separately |
| Missing `organization_id` filter on tenant queries | Critical | Add tenant scoping |
| Custom route scoped to raw `auth.orgId` / `resolveActiveOrganizationId(auth)` (home organization) | High | `resolveAuthorizedOrganizationIdForRequest` (single organization) or `resolveOrganizationScopeForRequest` (lists) |
| Raw `em.find`/`em.findOne` without decryption | High | Use `findWithDecryption` |
| Missing `openApi` export on API route | High | Add OpenAPI spec export |
| Missing `metadata` export on subscriber/worker | High | Add metadata with required fields |
| Raw `fetch` in UI code | High | Use `apiCall`/`apiCallOrThrow` |
| Custom form instead of `CrudForm` | Medium | Refactor to use `CrudForm` |
| Custom table instead of `DataTable` | Medium | Refactor to use `DataTable` |
| `any` type | Medium | Use zod + `z.infer` |
| Hardcoded user-facing string | Medium | Use i18n translation key |
| Unsynced or unscoped hand-written migration (schema change without a `.snapshot-open-mercato.json` update) | Medium | Run `yarn db:generate` or update the module's `.snapshot-open-mercato.json` to match the scoped SQL migration |
| Behavior change without unit/integration test coverage | High | Add focused unit/integration tests for changed paths |
| `alert()` or custom toast | Medium | Use `flash()` |
| One-letter variable name | Low | Use descriptive name |
| Inline comment on self-explanatory code | Low | Remove comment |
| Added docstring on unchanged function | Low | Remove docstring |
| `getAuthFromRequest` / `getAuthFromCookies` in a handler that receives `ctx.auth` | High | Use `ctx.auth` from the dispatcher |
| `createRequestContainer()` in a `lib/` helper, a loop or a per-item callback | High | Create it once per handler and pass the container or services down |
| Query awaited per item inside a loop | High | One `$in` query or the ORM dataloader |
| `pbkdf2Sync` / `scryptSync` / `readFileSync` on a request path | High | Async API; memoize deterministic results |
| Database query, timer or `bus.on` inside a DI registrar | High | Do it once per process, where the service is created |
| Runtime `information_schema` probe | Medium | ORM metadata (`em.getMetadata()`) or a process memo keyed by schema version |
| `em.getKysely<any>()` or `'column' as any` | Medium | A typed table interface for the tables the module touches |

## 25. Request-Path Performance

- [ ] Handlers use `ctx.auth`; auth is resolved once per request
- [ ] At most one `createRequestContainer()` per handler; none in `lib/` helpers, loops or callbacks
- [ ] The request `em` is reused; every `em.fork()` states why
- [ ] No query per item in a loop; related records load in one batched query
- [ ] No database query, timer or event subscription inside a DI registrar
- [ ] No `*Sync` crypto or filesystem calls on request paths
- [ ] New or changed list, detail and write routes state their statement count
