# Access Scopes Module — Agent Guidelines

Enterprise module (`access_scopes`): per-feature company scope, restriction dimensions, relationship rules with a reporting hierarchy, record assignments, record sharing and field access. It plugs into the inert OSS record-access seams. Enabled with `OM_ENABLE_ENTERPRISE_MODULES=true` + `OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true`, then `yarn generate` and `db migrate`.

- Spec: `.ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md`
- OSS seams: `.ai/specs/2026-12-10-record-access-extension-seams.md` (`@open-mercato/shared/lib/access`)
- Docs: `apps/docs/docs/enterprise/access-scopes/`

## Key files

| Path | Role |
|---|---|
| `lib/declarations.ts` | `data/access-scopes.ts` types and `define*` helpers (public to other modules) |
| `generators.ts` | Required generator plugin `access_scopes.declarations` with source-text validation |
| `lib/registry.ts`, `lib/validation.ts` | Runtime registry; structural checks at registration, metadata checks on first use |
| `data/access-scopes.ts` | Reference bindings: deals (`sales_pipeline` restriction, relationship) and their comment/activity/interaction/deal-line-item parents |
| `lib/resolution.ts` | Pure per-feature company and restriction resolution; exports `compareCodeUnits` |
| `services/enterpriseRbacService.ts` | `rbacService` override: gate, company lists, effective organization |
| `services/accessScopeQueryHook.ts`, `lib/rowAccess.ts` | Row decisions (`RowAccessTerm` AST) for engines, CRUD and search |
| `services/accessScopeFieldHook.ts`, `lib/fieldAccess.ts`, `lib/fieldMasks.ts` | Field projection, query validation, masks |
| `api/interceptors.ts`, `commands/interceptors.ts`, `lib/recordInterceptors.ts` | Declared routes and commands: 404/403, writes, field writes |
| `services/actionLogFieldRedactor.ts` | Audit-log and history masking |
| `lib/effectiveAccess.ts`, `services/*Explainer.ts` | The effective-access checker |
| `lib/recordShareContract.ts` | Client-safe share constants (feature ids, API paths, codes, keep-shares header) |
| `widgets/injection-table.ts`, `widgets/components.ts` | Spot ids and component handles |
| `__tests__/accessScopeCoverage.test.ts` + `access-scopes-coverage.exemptions.json` | Repository coverage check |
| `../access_scope_fixtures/` | Test-only module (`OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1`): product supplier restriction via an extension entity, assignment relationship, deal field binding |

## Always

- Keep every behavior inert by data: with no grant, restriction, non-open policy, share or field policy, responses, SQL and cache keys must equal OSS. Add a test proving it for every new behavior.
- Build only on the public seam contract (`@open-mercato/shared/lib/access`, DI keys `accessScopeQueryHook` / `accessScopeFieldHook`, `_access`, component handles). A missing seam goes to the OSS seam spec as a follow-up; never patch OSS from this module.
- Answer 404 for records outside read scope (never 403, never a code). Use 403 with a code only for readable records.
- Companies and restrictions are AND-ed outside the relationship OR-group. Broad grants and shares only satisfy the OR-group.
- Sort with an explicit comparator: `sort(compareCodeUnits)` from `lib/resolution.ts` (a bare `.sort()` fails `packages/core/src/__tests__/explicit-sort-comparators.test.ts`).
- Client files (`*.client.tsx`, `components/*`, `backend/**/page.tsx`) import only types, pure `lib/*` files and client-safe contracts such as `lib/recordShareContract.ts`. Never import `services/*`, `commands/*`, the registry, ORM entities or `@open-mercato/core` server code from them (`yarn check:client-boundaries`).
- Use literal spot ids and handles in `widgets/injection-table.ts` and `widgets/components.ts`. CrudForm spots use the dot form the form publishes: `crud-form:auth.user`, `crud-form:auth.role`, `crud-form:customers.deal:fields`, never `crud-form:auth:user`. Verify a new spot in the browser; widget unit tests do not prove that it renders.
- Give every table a UUID `id` primary key (the OSS query-index reindexer selects `id`), plus `tenant_id`, timestamps and soft delete; optimistic locking on every editable table.
- For a new table: `yarn db:generate` (keep only this module's migration and snapshot), add a `privacy.ts` exemption or data class, and update `packages/shared/src/lib/db/tableInventory.generated.ts` by running `yarn build:packages && node scripts/generate-rls-table-inventory.mjs`.
- Add every user-facing string to all 5 locales (`en`, `pl`, `de`, `es`, `ko`) in `i18n/`. ACL feature titles also go to core `auth` i18n.
- Writes go through commands (audit, undo where possible, `withAtomicFlush`), invalidate `access_scopes:user:<id>` / `access_scopes:tenant:<id>`, and flush CRUD caches of the record type and its parent-bound children (`invalidateRecordCrudCaches`).
- Document runtime decisions and seam gaps in the run's `NOTIFY.md` or the spec's implementation notes.

## Adding a binding

1. Declare it in the owning module's `data/access-scopes.ts` (or here for Core record types) with `defineRestrictionBinding` / `defineRelationshipBinding` / `defineParentBinding` / `defineFieldBinding`, plus `defineRoute` for custom id-addressed routes and `defineCommandBinding` for every write command.
2. Broad-grant features go into the declaring module's `acl.ts` (Core record types: this module's `acl.ts` and `setup.ts`). A relationship binding with a broad grant needs an `organization_id` column. Set `recordFeatures` so assignments, shares and `canEdit` work.
3. Run `yarn generate` (source-text validation fails generation), then `__tests__/accessScopeCoverage.test.ts`. Declare or exempt, with a reason, every route, command and indexed child it reports.
4. Add unit tests for the decision (`queryHook`, `writeRules`, `fieldAccessHook` suites) and an integration case in `__integration__/`.

## Ask First

- Before adding an ACL feature, event id, notification type, DI key, spot id or `data/access-scopes.ts` property: these are contract surfaces.
- Before changing `lib/declarations.ts` types in a non-additive way.
- Before binding sales documents. One parent binding per entity is supported today; invoice and credit-memo notes need multi-parent bindings.
- Before changing the OSS seam spec or anything under `packages/shared`, `packages/core` or `packages/ui`.

## Never

- Never add an `organization_id` term in the query hook. Company scope reaches the engines through `EnterpriseRbacService` and would double-apply. The one exception is `recordScopeOf`: when a route does not require a record type's own `recordFeatures`, the companies of those features are added for that record type.
- Never let a share, broad grant or quick filter widen companies or restrictions. Quick filters only narrow (`accessTerms`).
- Never return field values from the reveal endpoint without the row check, the read-company check and the audit event. Never put values in events or audit snapshots.
- Never evaluate user-supplied regular expressions without `validateMaskRule`.
- Never edit `*.generated.ts` registries by hand. The RLS inventory is the documented exception above.

## Validation Commands

```bash
yarn generate
yarn workspace @open-mercato/enterprise typecheck
yarn workspace @open-mercato/enterprise test src/modules/access_scopes src/modules/access_scope_fixtures src/modules/sso src/lib/rls
yarn jest --config packages/core/jest.config.cjs packages/core/src/__tests__
yarn i18n:check-sync
yarn check:client-boundaries
```

Integration (ephemeral env). Set the flags for `yarn generate`, the app and Playwright. Always force a rebuild: the runner's build cache key omits these flags and reuses stale enterprise builds.

```bash
OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true \
OM_ENABLE_ENTERPRISE_MODULES_SSO=true OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1 \
yarn test:integration:ephemeral --force-rebuild --no-reuse-env TC-ACCESS-SCOPES
```

Suites: `__integration__/` (001–005 company scope), `restrictions/` (006–007, fixture), `relationships/` (008–011), `sharing/` (012–014), `fields/` (015–017, fixture). The reveal rate-limit case runs only with `OM_TEST_RATE_LIMIT_MODE=enabled`. The SCIM case of 009 needs the SSO flag. Gating details: `.ai/qa/gated-integration-tests.md`.
