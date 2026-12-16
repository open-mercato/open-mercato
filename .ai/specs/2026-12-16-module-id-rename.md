# Module ID Rename Mechanism

## TLDR

Add a generic, manifest-driven way to rename a module ID that has already shipped. A shared manifest (`RENAMED_MODULES`) lists `from → to` pairs. The CLI redirects legacy IDs in `src/modules.ts` with a deprecation warning, and `mercato db migrate` moves the stored state keyed by the legacy ID before any module migration runs: the per-module migration table, `module_configs` rows, the default-role-feature ledger and stored ACL feature IDs. The step runs in one locked transaction, never drops anything and is a no-op on the second run. This change ships the mechanism with an empty manifest; the first real renames (`sales_invoices_gl_posting → ledger_invoices`, `journal_entry_line_dimensions → ledger_dimensions`) follow in separate PRs.

## Overview

Module IDs are FROZEN contract prefixes (`BACKWARD_COMPATIBILITY.md` §1, §5, §10) and the core modularization spec (`2026-11-15-modularize-core-business-modules.md`) keeps them unchanged when a module moves package. Moving modules into `@open-mercato/ledger` (#12756) raised a request to give the package's modules a common `ledger_` prefix. Without a mechanism, a rename would orphan stored state: the migrator would treat every migration of the renamed module as pending, settings and role grants would point at an ID nobody declares.

## Problem Statement

`packages/cli/src/lib/db/commands.ts` derives the migration bookkeeping table from the module ID (`mikro_orm_migrations_<id>`). After a rename the new table does not exist, MikroORM creates it empty and re-runs the module's first migration, which fails on `CREATE TABLE`. The same ID is the key of `module_configs.module_id`, of the `auth/default_role_features_applied` ledger (renamed modules would look new and get their default role features granted again) and the prefix of every feature ID stored in `role_acls`, `user_acls`, `customer_role_acls`, `customer_user_acls`, `workflow_definitions.granted_features`, `agent_delegation_grants.scopes` (enterprise), `inbox_proposal_actions.required_feature` and `scheduled_jobs.require_feature`. Apps also activate modules by ID in `src/modules.ts`.

## Proposed Solution

1. `@open-mercato/shared/lib/modules/renamed-modules` exports `RENAMED_MODULES` (`{ from, to, package, since, earliestRemoval }[]`), `validateRenamedModules`, `resolveRenamedModuleId`, `mapRenamedFeatureId` and `mapRenamedFeatureList`. Feature IDs are mapped by module prefix (`from`, `from.*`, `from.<rest>`); lists keep order and drop duplicates.
2. `packages/cli/src/lib/renamed-modules.ts` rewrites activation entries after the moved-core redirect: a legacy ID from the core package, the target package or with no `from` becomes `{ id: to, from: package }` and prints one `[deprecated]` warning. `@app` modules and other packages that reuse the legacy ID are left alone. When both IDs are listed, the legacy entry is dropped with a warning.
3. `packages/cli/src/lib/db/renamed-modules-reconcile.ts` runs from `migrateModules` right after `beforeDatabaseMigrate()` and before the first module migration, only for renames whose new ID is enabled. With an empty manifest it opens no connection.
4. `dbGreenfield` also drops the legacy migration table of an applicable rename.

Runtime bridges for one minor release (legacy API route and backend page aliases with `Deprecation` headers, mapping of code-declared legacy feature IDs, legacy entity IDs) are delivered with the first real rename, where the affected routes exist. Removing a bridge follows `earliestRemoval` or a maintainer decision on Pre-GA status.

## Architecture

Reconcile order, inside `begin … commit` and `pg_advisory_xact_lock(hashtext('open-mercato:module-id-rename'))`:

| Step | Condition | Action |
|---|---|---|
| Migration table | legacy exists, new absent | `ALTER TABLE … RENAME`, plus its `_id_seq` sequence when free |
| Migration table | both exist | copy legacy records missing by `name` into the new table, keep the legacy table, warn |
| Migration table | legacy absent | nothing |
| `module_configs` | row with legacy `module_id` and no row for the new ID with the same `name` and `tenant_id` | `UPDATE … SET module_id = to`; conflicting rows stay and are reported |
| Role feature ledger | `module_configs` row `auth/default_role_features_applied` | move the legacy key under the new ID, map and merge feature lists |
| Stored feature IDs | tables listed in `FEATURE_STORES` that exist | map matching array elements or scalar values; LIKE wildcards in the legacy ID are escaped |

Any error rolls the whole transaction back and `db migrate` fails before migrating a module, so a rerun starts from the original state. `reconcileRenamedModules` also accepts `dryRun`, which reports counts and rolls back.

## Data Models

No entity, table or column changes. Data rows are rewritten as listed above. Migration files, migration class names and data table names of a renamed module are never touched.

## API Contracts

No HTTP API changes. New shared exports: `RenamedModule`, `RenamedModuleManifest`, `RENAMED_MODULES`, `validateRenamedModules`, `findRenamedModule`, `resolveRenamedModuleId`, `mapRenamedFeatureId`, `mapRenamedFeatureList`.

## Migration & Backward Compatibility

- With the empty manifest shipped here, behavior is unchanged: activation, `db migrate` and `db greenfield` do the same work as before.
- A real rename adds one manifest entry plus: the renamed module, an `upgrade-notes/unreleased/` fragment with `earliest-removal`, deprecated re-export shims for the old import paths and runtime aliases for the old routes, pages and feature IDs for at least one minor release.
- Stored state is migrated forward only. Downgrading after `db migrate` requires the reverse SQL listed in the rename's upgrade-notes fragment; operators should take a database backup before upgrading.
- `BACKWARD_COMPATIBILITY.md` surfaces touched by this change: none removed or renamed. The CLI gains an additive pre-migration step; no CLI command or flag changes.

## Integration Coverage

No API or UI path changes. Unit tests: manifest validation and feature mapping (`packages/shared/src/lib/modules/__tests__/renamed-modules.test.ts`), activation redirect (`packages/cli/src/lib/__tests__/renamed-modules.test.ts`), reconcile statement order, idempotence, conflicts, rollback and dry run with a fixture module `rename_fixture_legacy → rename_fixture_items` (`packages/cli/src/lib/db/__tests__/renamed-modules-reconcile.test.ts`). A PostgreSQL test (`renamed-modules-reconcile.db.test.ts`, enabled by `OM_MODULE_RENAME_TEST_DATABASE_URL`) seeds legacy state in an isolated schema and checks the first run, a no-op second run, the both-tables case and a failure half-way.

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
- No generated files, migrations, ACL features, events or routes changed. Shared stays domain-free.
- No new environment variables or CLI commands.

## Changelog

- 2026-12-16: Spec created with the mechanism (shared manifest, activation redirect, pre-migration reconcile, greenfield cleanup) and an empty manifest.
- 2026-12-16: Added `agent_delegation_grants.scopes` to the feature stores, `jsonb` writes for the ACL and config columns, escaped LIKE patterns.
