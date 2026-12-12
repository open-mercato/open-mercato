# Module and Data Contracts

For entities, APIs, commands, scoping, compatibility, migrations, events, workers, search and cache. Resolve installed `customers` source as the CRUD reference.

## Entity and Scope Contract

- Define entity classes together in `src/modules/<id>/data/entities.ts`; import decorators from `@mikro-orm/decorators/legacy` and ORM types from the installed MikroORM package.
- Give organization-owned business rows `tenant_id` and `organization_id` columns plus a composite index suitable for their common filters. Derive scope from authenticated context, never request payloads. Preserve an installed tenant-wide/system contract only when it explicitly authorizes nullable organization scope; such code must not widen into organization-owned data.
- Give new user-editable rows `updated_at` with create/update behavior. Return it as `updatedAt` from list/detail APIs.
- Use UUID primary keys, explicit scalar FK IDs, and module-prefixed plural table names. Do not create cross-module ORM relations.
- Store sensitive/PII fields through `encryption.ts` `defaultEncryptionMaps`; use the framework decryption find helpers with both scope IDs. Add a deterministic hash sibling only when equality lookup requires it.
- Model nullable/optional/clearable fields consistently through validator, command, entity, response, and form. Test create, edit, reload, and clearing to `null`.
- A new monetary value (entity, validator, command, service, or API field) MUST use `Money` + `MoneyColumns`, never a new `number`, decimal-string, or `<field>Exact` field: `om-data-model-design` `references/schema-design.md` Money Contract.

## Migration Workflow

1. Change `data/entities.ts` and any validator/command/response contracts.
2. Run `yarn generate` if discovery or entity registration changed.
3. Run `yarn db:generate` as a schema-diff probe.
4. Review all emitted SQL; keep only the intended module change and update its `.snapshot-open-mercato.json` to the resulting schema.
5. Never edit shipped migrations; add a corrective migration.
6. Ask before `yarn db:migrate`; deliver migrations and snapshots without mutating the user's database.

## CRUD Route Contract

Create handlers under `api/<resource>/route.ts` and build them with the installed `makeCrudRoute` contract:

- import `makeCrudRoute` from `@open-mercato/shared/lib/crud/factory`;

- `metadata`: per-method `requireAuth` and `requireFeatures`;
- `orm`: entity, id field, tenant/org fields, and explicit soft-delete field (including `null` when absent);
- `list`: Zod query schema, stable colon-form `entityId`, fields including `updated_at`, scoped filters, stable response transform, and custom-field decoration when needed;
- `actions.create`, `actions.update`, `actions.delete`: command IDs, raw schemas, scoped input mapping, responses, and statuses;
- `indexer: { entityType }`: query-index coverage;
- `enrichers: { entityId }`: only when this route intentionally exposes the enricher host.

Export factory handlers and a matching `openApi` document separately. `openApi` is not a `makeCrudRoute` option. Build it with `createCrudOpenApiFactory` and `createPagedListResponseSchema` from `@open-mercato/shared/lib/openapi/crud`, or provide a typed `OpenApiRouteDoc` from `@open-mercato/shared/lib/openapi`. Do not use the stale flat `create`/`update`/`del` factory shape, a top-level `requireAuth`, or an API file organized by HTTP-method directory.

Reject malformed ID lists and filters. Preserve response keys; normalize custom fields deliberately and test compatibility for changed prefixes.

## Commands and Custom Writes

- Put domain mutations in commands so audit, undo, events, cache invalidation, and indexing share one path. Routes validate and dispatch without duplicating writes.
- For custom write/action routes, run registered mutation guards before mutation, merge guarded payload changes, and run post-success callbacks after commit while logging callback failures.
- Enforce command-level optimistic locking for action/sub-resource endpoints. Guard the aggregate parent when lines share a parent version.
- Wrap multi-phase scalar/relation work with `withAtomicFlush(..., { transaction: true })`. Keep CRUD side effects and cache invalidation after the transaction commits.
- Emit both forward and undo side effects with the same index/cache aliases when undo exists.
- Make retries and idempotency explicit. Do not advance external cursors, one-time keys, or recovery state until the durable unit of work commits.

## Runtime Logging

- Use `createLogger('<module>')` from `@open-mercato/shared/lib/logger` in runtime/server/module code; use `.child({ component, ...context })` for stable local context.
- Keep messages stable and put dynamic values in structured metadata; pass caught errors under `err`. Omit or redact credentials, tokens, secrets, PII, and payload bodies.
- Do not add raw `console.*` calls to runtime/server/module code. Intentional terminal output in CLI/build scripts and test-local console spies remain valid when that runtime requires them.

## Optimistic-Lock UI Contract

- `CrudForm` derives the update/delete header from `initialValues.updatedAt`; ensure the detail payload supplies it.
- A custom client mutation wraps the call with the framework's scoped request-header helper and `buildOptimisticLockHeader(record.updatedAt)`.
- Surface 409s through the shared record-conflict UI. Do not silently retry over newer data.
- If a parent form mutates children, override the header per child with that child's version; do not reuse the parent version.

## ACL and Setup

- Declare stable `<module>.<capability>` features in `acl.ts` and their dependency relationships when applicable.
- Gate API methods and pages declaratively with `requireFeatures`; never gate by mutable role names.
- Grant new features in `setup.ts` `defaultRoleFeatures` for the intended default roles, then run `yarn mercato auth sync-role-acls` for existing tenants.
- Use the wildcard-aware matcher wherever raw feature arrays are evaluated; `module.*` and `*` must satisfy concrete grants.
- Make `onTenantCreated`, `seedDefaults`, and provider setup idempotent. Keep examples in `seedExamples`.

## Cross-Module Mechanism

| Need | Use |
|---|---|
| Side effect after another module changes | Typed event + subscriber owned by the optional consumer. |
| Display/read another module's data | Widget injection plus response enricher. |
| Durable historical reference | Scalar ID plus snapshot; resolve live data only when available. |
| Add app-owned data linked to installed entity | Separate extension entity in `data/extensions.ts`. |
| Optional service call | Guarded/soft DI resolve in the consumer and a defined degraded result. |

## Events, Notifications, Workers, Search, and Cache

- Declare typed events in `events.ts` with `createModuleEvents(... as const)` before emitting them. Keep IDs past-tense and stable.
- Use persistent idempotent subscribers for retried side effects; use ephemeral subscribers for local reactive work. Verify the host module can be absent when optional.
- Declare notification types/renderers/handlers through their registries; keep notification IDs stable and ACL-aware.
- Give every worker discovered metadata, an idempotent handler, bounded concurrency/retry behavior, scoped serializable payloads, and commands for domain writes. Use `ProgressJob` for user-visible bulk/long work. Exact cache/queue imports, tenant context, worker shape, retry semantics, and operator commands live in `om-module-scaffold` → `references/runtime-cache-and-queues.md`.
- Configure `search.ts`; use deterministic convergence polling or reindex assertions rather than arbitrary sleeps.
- Resolve cache through DI and mirror the host scope in keys/tags: tenant+organization for organization-owned data, or an explicitly authorized tenant-wide key for tenant-wide state. Invalidate every successful write/undo/sub-resource path after commit; non-request runtimes establish the tenant cache context explicitly.
- Add module CLI commands through the discovery contract and test the compiled package path, not only TypeScript source.

## Frozen Surfaces

Treat API routes, public imports/signatures, DB schema, event/entity/ACL/DI/widget/notification/AI IDs, CLI commands/flags, and generated bootstrap exports as compatibility surfaces. Prefer additive fields and aliases. A rename/removal needs an explicit deprecation bridge and migration plan.

## Privacy declarations (`privacy.ts`)

- Every app module that defines database tables MUST ship `src/modules/<id>/privacy.ts` claiming each table in `dataClasses` (with a scoped DI `PrivacyHandler` registered in `di.ts`) or exempting it in `exemptTables` with an explicit reason.
- `src/__tests__/privacy-coverage.test.ts` runs `checkPrivacyCoverage({ moduleRoots: [APP_MODULES_ROOT], maxBaseline: 0 })` and fails on any unclaimed snapshot table.
- Keep handlers tenant/organization-scoped (`findWithDecryption`), dry-run safe (`opts.dryRun`), and free of peer-module ORM imports. Handlers stay inert when Enterprise `data_exit` is absent or disabled. See `src/modules/example/privacy.ts` and `src/modules/example/lib/privacy.ts` for the worked example.
