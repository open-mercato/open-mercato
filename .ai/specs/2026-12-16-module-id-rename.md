# Module ID Rename Mechanism

## TLDR

Add a generic, manifest-driven way to rename a module ID that has already shipped. A shared manifest (`RENAMED_MODULES`) lists `from → to` pairs. The CLI redirects legacy IDs in `src/modules.ts` with a deprecation warning, and `mercato db migrate` moves the stored state keyed by the legacy ID before any module migration runs: the per-module migration table, `module_configs` rows, the default-role-feature ledger and stored ACL feature IDs. The step runs in one locked transaction, never drops anything and is a no-op on the second run. The same change applies it to `sales_invoices_gl_posting → ledger_invoices` and `journal_entry_line_dimensions → ledger_dimensions`, with runtime bridges for one minor release.

## Overview

Module IDs are FROZEN contract prefixes (`BACKWARD_COMPATIBILITY.md` §1, §5, §10) and the core modularization spec (`2026-11-15-modularize-core-business-modules.md`) keeps them unchanged when a module moves package. Moving modules into `@open-mercato/ledger` (#12756) raised a request to give the package's modules a common `ledger_` prefix. Without a mechanism, a rename would orphan stored state: the migrator would treat every migration of the renamed module as pending, settings and role grants would point at an ID nobody declares.

## Problem Statement

`packages/cli/src/lib/db/commands.ts` derives the migration bookkeeping table from the module ID (`mikro_orm_migrations_<id>`). After a rename the new table does not exist, MikroORM creates it empty and re-runs the module's first migration, which fails on `CREATE TABLE`. The same ID is the key of `module_configs.module_id`, of the `auth/default_role_features_applied` ledger (renamed modules would look new and get their default role features granted again) and the prefix of every feature ID stored in `role_acls`, `user_acls`, `customer_role_acls`, `customer_user_acls`, `workflow_definitions.granted_features`, `agent_delegation_grants.scopes` (enterprise), `inbox_proposal_actions.required_feature` and `scheduled_jobs.require_feature`. Enterprise Data Exit runs store plain module IDs in `data_exit_runs.module_ids`. Apps also activate modules by ID in `src/modules.ts`.

## Proposed Solution

1. `@open-mercato/shared/lib/modules/renamed-modules` exports `RENAMED_MODULES` (`{ from, to, package, since, earliestRemoval }[]`), `validateRenamedModules`, `resolveRenamedModuleId`, `mapRenamedFeatureId` and `mapRenamedFeatureList`. Feature IDs are mapped by module prefix (`from`, `from.*`, `from.<rest>`); lists keep order and drop duplicates.
2. `packages/cli/src/lib/renamed-modules.ts` rewrites activation entries after the moved-core redirect: a legacy ID from the core package, the target package or with no `from` becomes `{ id: to, from: package }` and prints one `[deprecated]` warning. `@app` modules and other packages that reuse the legacy ID are left alone. When both IDs are listed, the legacy entry is dropped with a warning.
3. `packages/cli/src/lib/db/renamed-modules-reconcile.ts` runs from `migrateModules` right after `beforeDatabaseMigrate()` and before the first module migration, only for renames whose new ID is enabled. With an empty manifest it opens no connection.
4. `dbGreenfield` needs no rename-specific step: it drops every table of the target schema, legacy migration tables included.

5. Runtime bridges, removed at `earliestRemoval` (0.13.0) or earlier only after a maintainer decision on Pre-GA status:
   - `authorizeFeatures`, `resolveEffectiveFeatures` (`@open-mercato/shared/security/featurePolicy`) and `matchFeature` (`@open-mercato/shared/lib/auth/featureMatch`) map legacy feature IDs on the requirement and the grant side, so code that still declares `sales_invoices_gl_posting.*` (guards, `defaultRoleFeatures`, API key feature lists) keeps working;
   - legacy API routes in the renamed module (`api/legacy/**`, `metadata.path` with the old prefix) delegate to the current handlers and add `Deprecation: true` and `Link: <successor>; rel="successor-version"`;
   - the legacy backend page (`backend/sales_invoices_gl_posting/settings`) redirects to the new one;
   - `commandRegistry.get`, `has` and `load` (`@open-mercato/shared/lib/commands/registry`) resolve a command id with a legacy module prefix to the renamed handler, so callers and undo/redo of `action_logs` rows stored as `journal_entry_line_dimensions.dimensions.set` keep working; stored audit rows are not rewritten;
   - `@open-mercato/core/modules/sales_invoices_gl_posting/*` shims retarget the new folder (`targetModuleId` in `moved-modules.manifest.json`); `salesInvoicesGlPostingMetadata` stays as a deprecated alias.

For `ledger_dimensions` the data table keeps its name `journal_entry_line_dimensions`, which equals the legacy module ID; table, index, constraint and advisory lock names are not module IDs and stay unchanged. Entity IDs (`sales_invoices_gl_posting:*`, `journal_entry_line_dimensions:*`) are not bridged: neither module declares custom fields, search, encryption map or query index entries, so no stored row carries them. Their `data-exit.ts` declarations use the new IDs, so GDPR return archives list both modules under the new IDs. The reconcile rewrites legacy IDs in the `module_ids` filter of stored Data Exit runs, so a run queued or paused before the upgrade still exports both modules; `data_exit_run_items.module_id` of past runs keeps the ID the run used. An archive produced before the upgrade keeps the legacy IDs in its manifest and `modules/<id>/` folders. Data Exit is export-only (GDPR Art. 20 portability and return of data): the platform has no import or restore path for these archives, so nothing reads them back and they stay valid as delivered; a consumer that maps archive folders to module IDs must accept both IDs for archives from either side of the upgrade.

## Architecture

Reconcile order, inside `begin … commit` and `pg_advisory_xact_lock(hashtext('open-mercato:module-id-rename'))`:

| Step | Condition | Action |
|---|---|---|
| Migration table | legacy exists, new absent | `ALTER TABLE … RENAME`, plus its `_id_seq` sequence when free |
| Migration table | both exist | copy legacy records missing by `name` into the new table, keep the legacy table, warn |
| Migration table | legacy absent | nothing |
| `module_configs` | row with legacy `module_id` and no row for the new ID with the same `name` and `tenant_id` | `UPDATE … SET module_id = to`; conflicting rows stay and are reported |
| Role feature ledger | `module_configs` row `auth/default_role_features_applied` | move the legacy key under the new ID, map and merge feature lists |
| Stored feature IDs and module ID lists | tables listed in `FEATURE_STORES` that exist (`data_exit_runs.module_ids` holds plain module IDs, which the same prefix mapping covers) | map matching array elements or scalar values; LIKE wildcards in the legacy ID are escaped |

Any error rolls the whole transaction back and `db migrate` fails before migrating a module, so a rerun starts from the original state.

## Data Models

No entity, table or column changes. Data rows are rewritten as listed above. Migration files, migration class names and data table names of a renamed module are never touched.

## API Contracts

New paths `/api/ledger_invoices/settings` and `/api/ledger_invoices/settings/accounts`; the `sales_invoices_gl_posting` paths stay as deprecated aliases with identical request and response bodies. New shared exports: `RenamedModule`, `RenamedModuleManifest`, `RENAMED_MODULES`, `validateRenamedModules`, `findRenamedModule`, `resolveRenamedModuleId`, `mapRenamedFeatureId`, `mapRenamedFeatureList`.

## Migration & Backward Compatibility

- Apps that enable neither ID see no change. Apps that enable `ledger_invoices` or `ledger_dimensions` (directly or through the redirected legacy entry) get the reconcile step on the next `db migrate`; details and reverse SQL are in `upgrade-notes/unreleased/2026-12-16-ledger-invoices-module-id.md`, `upgrade-notes/unreleased/2026-12-16-ledger-dimensions-module-id.md`, contract changes in `upgrade-notes/compatibility-records/2026-12-16-ledger-module-ids.md`.
- A real rename adds one manifest entry plus: the renamed module, an `upgrade-notes/unreleased/` fragment with `earliest-removal`, deprecated re-export shims for the old import paths and runtime aliases for the old routes, pages and feature IDs for at least one minor release.
- Stored state is migrated forward only. Downgrading after `db migrate` requires the reverse SQL listed in the rename's upgrade-notes fragment; operators should take a database backup before upgrading.
- `BACKWARD_COMPATIBILITY.md` surfaces: module ID, import paths (§4), API routes (§7) and ACL feature IDs (§10) of `sales_invoices_gl_posting` are renamed with bridges until 0.13.0; nothing is removed. The CLI gains an additive pre-migration step; no CLI command or flag changes.

## Integration Coverage

Renamed paths are covered by the existing integration tests moved to the new IDs (`TC-SIGP-001..003`, `TC-GL-017`, `TC-JELD-001`); `TC-SIGP-002` also checks the legacy API path and its `Deprecation` header. Unit tests: legacy route delegation and headers (`packages/ledger/src/modules/ledger_invoices/api/legacy/__tests__/route.test.ts`), legacy feature mapping (`featurePolicy.test.ts`, `featureMatch.test.ts`), legacy command ids (`packages/shared/src/lib/commands/__tests__/registry.test.ts`), manifest validation and feature mapping (`packages/shared/src/lib/modules/__tests__/renamed-modules.test.ts`), activation redirect (`packages/cli/src/lib/__tests__/renamed-modules.test.ts`), reconcile statement order, idempotence, conflicts and rollback with a fixture module `rename_fixture_legacy → rename_fixture_items` (`packages/cli/src/lib/db/__tests__/renamed-modules-reconcile.test.ts`). A PostgreSQL test (`renamed-modules-reconcile.db.test.ts`, enabled by `OM_MODULE_RENAME_TEST_DATABASE_URL`) seeds legacy state in an isolated schema and checks the first run, a no-op second run, the both-tables case and a failure half-way.

## Risks & Impact Review

| Risk | Severity | Area | Mitigation | Residual |
|---|---|---|---|---|
| Two `db migrate` processes reconcile at once | Medium | migration bookkeeping | transaction-scoped advisory lock | none known |
| Legacy and new migration tables both exist (partial manual fix, restored backup) | Medium | migrations | copy missing records, keep legacy table, warn | operator removes the legacy table after checking |
| A setting exists under both IDs | Low | module settings | new-ID row wins, legacy row kept and reported | manual cleanup |
| A feature store not listed in `FEATURE_STORES` (new module, app table) | Medium | RBAC | list reviewed with every rename; runtime alias for code-declared IDs during the bridge window | app-owned tables need their own migration |
| Entity IDs (`<module>:<entity>`) stored in custom fields, indexes, encryption maps | Medium | data | out of scope for the mechanism; each rename inventories them and adds read aliases | rename-specific |
| Downgrade after reconcile | Medium | operations | upgrade-notes fragment ships reverse SQL | manual |

## Final Compliance Report

- Tenant scoping: the step runs as database maintenance and rewrites rows of every tenant by design; it reads and writes no tenant business data.
- No migrations or events changed. `tableInventory.generated.ts` is regenerated for the new owner. `RENAMED_MODULES` in shared holds module IDs as data only; shared imports nothing from domain packages.
- No new environment variables or CLI commands.

## Changelog

- 2026-12-16: Spec created with the mechanism (shared manifest, activation redirect, pre-migration reconcile, greenfield cleanup) and an empty manifest.
- 2026-12-16: Added `agent_delegation_grants.scopes` to the feature stores, `jsonb` writes for the ACL and config columns, escaped LIKE patterns.
- 2026-12-16: Removed the unused `dryRun` option; `db migrate` is the only caller.
- 2026-12-16: First rename `sales_invoices_gl_posting → ledger_invoices` with runtime bridges (feature ID mapping, legacy API routes, backend redirect, core import shims) in the same change.
- 2026-12-16: Second rename `journal_entry_line_dimensions → ledger_dimensions` with a command-ID bridge in the command registry.
- 2026-12-17: Added `data_exit_runs.module_ids` to the reconciled stores.
- 2026-12-17: Merged `main`: dropped the greenfield legacy-table step (greenfield now drops the whole schema); the renamed modules' `data-exit.ts` declarations use the new module and entity ids.
