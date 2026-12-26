# SPEC: Auth Reserved Module-Declared Role Names and Seeded-Role Sync Binding

## TL;DR

Close the privilege-escalation boundary in [#13885](https://github.com/open-mercato/open-mercato/issues/13885) by reserving every enabled-module `defaultRoleFeatures` role name on role CRUD/replay and binding automatic role-ACL synchronization (`syncDefaultRoleAcls`, `syncCustomRoleAcls`, `moduleRoleFeatureLedger`) exclusively to server-owned `roles.seeded_key` identity instead of mutable `roles.name`.

## Overview

1. **Reserved Role Names**: Refuse creating, renaming, or replaying unseeded custom roles into any role name declared by enabled modules' `setup.defaultRoleFeatures` plus built-in `superadmin`, `admin`, and `employee` (case- and whitespace-insensitively).
2. **Persisted Seeded Identity (`Role.seededKey`)**: Add nullable `roles.seeded_key` with partial unique index `roles_tenant_seeded_key_unique` on `(tenant_id, seeded_key) WHERE seeded_key IS NOT NULL AND deleted_at IS NULL`.
3. **Provenance-Safe Upgrade Backfill**: Backfill `seeded_key` ONLY for `superadmin` and `admin` (names that were already reserved prior to this change). Leave legacy `employee` and module-declared role names (`owner`, `manager`, `operator`, `supervisor`, `engineer`, etc.) unbound (`seeded_key IS NULL`) so a pre-existing custom role can never be adopted by display name on upgrade.
4. **Seeded-Only Sync & Replay Identity**: Automatic role sync resolves target roles strictly by `seeded_key`, `ensureRoles` refuses to adopt existing unseeded rows by name, seeded roles cannot move across tenants, and role undo/redo preserves `seededKey` safely with conflict mapping.

## Problem Statement

Prior to this fix:
- `packages/core/src/modules/auth/commands/roles.ts` reserved only `superadmin` and `admin`.
- Modules declare `setup.defaultRoleFeatures` for additional role names (for example `employee`, `owner`, `manager`, `operator`, `supervisor`, `engineer`).
- `syncDefaultRoleAcls`, `syncCustomRoleAcls` (`mercato auth sync-role-acls`), and post-migration `applyNewModuleDefaultRoleFeatures` (`moduleRoleFeatureLedger`) resolved target roles by mutable `roles.name`.
- A user holding role-management permissions (`auth.roles.manage`, `auth.users.edit`) without `auth.acl.manage` could create a custom role matching a module-declared role name (or rename an unassigned `employee` role and create a replacement custom `employee` role), assign it to themselves (passing `grantChecks` because it had no ACL), and receive that module's default features on the next sync.

## Proposed Solution

- Introduce `packages/core/src/modules/auth/lib/reservedRoles.ts` (`BASELINE_RESERVED_ROLE_NAMES`, `normalizeSeededRoleKey`, `collectReservedRoleNames`, `isReservedRoleName`) reading enabled modules from the runtime module registry (`tryGetModules`).
- Enforce `assertRoleNameAllowed` across `auth.roles.create` (execute and redo), `auth.roles.update` (execute rename and undo), and `auth.roles.delete` undo for unseeded roles, returning `400` (`auth.roles.errors.nameReserved`).
- Add nullable `Role.seededKey` (`roles.seeded_key`, `text null`) and partial unique index `roles_tenant_seeded_key_unique` (`(tenant_id, seeded_key) WHERE seeded_key IS NOT NULL AND deleted_at IS NULL`).
- Stamp `seededKey` only in `ensureRoles` (server-side bootstrap/module seeding) and migration backfill; never expose `seededKey` as a writable field on role CRUD schemas.
- Bind `findSeededRole`, `syncDefaultRoleAcls`, `syncCustomRoleAcls`, and `applyNewModuleDefaultRoleFeatures` strictly to `seeded_key`.

## Architecture

### Reserved Role Name Resolution (`reservedRoles.ts`)
- `BASELINE_RESERVED_ROLE_NAMES` always reserves `superadmin`, `admin`, and `employee`, even when the runtime module registry is unpopulated in isolated unit tests.
- `collectReservedRoleNames(modules?)` merges `BASELINE_RESERVED_ROLE_NAMES` with every key declared in `setup.defaultRoleFeatures` across enabled modules, normalized via `trim().toLowerCase()`.
- `isReservedRoleName(name, modules?)` performs case- and whitespace-insensitive checks.

### Seeded Role Identity & Non-Adoption (`setup-app.ts`, `moduleRoleFeatureLedger.ts`)
- `ensureRolesInContext(em, roleNames, tenantId)` normalizes each requested name to `seededKey = normalizeSeededRoleKey(name)` and trims the display name:
  - If an active role with `{ seededKey, tenantId, deletedAt: null }` already exists, skip (idempotent).
  - If an existing row with `{ name: trimmedName, tenantId }` exists without that `seededKey`, log a warning and skip — **never adopt** a pre-existing unseeded or soft-deleted role row by display name.
  - Otherwise create `Role` with `{ name: trimmedName, tenantId, seededKey, minActiveHolders: seededKey === 'admin' ? 1 : 0 }`.
- `findSeededRole(em, roleName, tenantId)` short-circuits on blank tenant or key and queries `{ seededKey, tenantId, deletedAt: null }` with a post-read verification `normalizeSeededRoleKey(role.seededKey) === seededKey`.
- `applyNewModuleDefaultRoleFeatures` queries `Role` exclusively by `{ tenantId, seededKey: { $in: declaredKeys }, deletedAt: null }`. Unseeded roles (`seeded_key IS NULL`) are invisible to both sync paths.

### Backfill Provenance (`Migration20261223163000_auth_role_seeded_key.ts`)
- `superadmin` and `admin` were already enforced in `RESERVED_ROLE_NAMES` on role create and update commands prior to this migration, so active rows with those names have established bootstrap provenance and are backfilled (`seeded_key = name`).
- `employee` and all module-declared custom role names (`owner`, `manager`, `operator`, `supervisor`, `engineer`, etc.) were **not** reserved prior to this migration. An unprivileged role manager could have renamed an unused `employee` role and created a replacement custom `employee` role (or created a custom `owner`/`manager` role). Therefore, the migration **never** infers `seeded_key` from `roles.name` for `employee` or any custom module role.
- Existing `role_acls` rows on unbound legacy roles are left untouched (zero permission loss on upgrade). Operators audit unbound rows (`seeded_key IS NULL`) and explicitly bind verified legitimate role UUIDs by primary key (advancing `updated_at = now()` so `mercato auth sync-role-acls --if-changed` observes the change), then run `yarn mercato auth sync-role-acls --tenant <tenant-id>`.

### Legacy Module-Role Binding
- Modules declaring custom default roles in `setup.defaultRoleFeatures` must provision them via `ensureRoles(em, { tenantId, roleNames })` (as `wms` does for `operator` / `supervisor`), which stamps `seeded_key` on creation.
- Existing pre-upgrade tenants that previously provisioned legitimate custom module roles (or legacy `employee` roles) opt those verified role IDs into automatic sync explicitly by primary key per the upgrade notes.

### Role CRUD & Replay Identity (`commands/roles.ts`)
- `RoleUndoSnapshot` carries additive optional `seededKey?: string | null` for replay fidelity.
- `auth.roles.create`:
  - `execute` enforces `assertRoleNameAllowed(parsed.name)` and never sets `seededKey`.
  - `redo` runs `authorizeRoleReplayAtMutation('create', ...)` inside `withAtomicFlush` **before** `assertRoleNameAllowed(after.name)` (preventing unauthorized/cross-tenant probes from leaking reserved-name validation), explicitly resets `role.seededKey = null` when reviving a soft-deleted row, and maps `roles_tenant_id_name_unique` violations to `409 auth.roles.errors.nameExists`.
- `auth.roles.update`:
  - `execute` allows renaming a seeded role back to its own `seededKey`, refuses renaming any role to another reserved name, and blocks cross-tenant moves for any role with a non-null `seededKey` (`400 auth.roles.errors.seededRoleTenantMoveBlocked`).
  - `undo` enforces the same reserved-name and seeded-role tenant-move guards after `authorizeRoleReplayAtMutation('update', ...)`, and maps unique-constraint conflicts via `rethrowRoleReplayConflict`.
- `auth.roles.delete`:
  - `undo` verifies reserved-name rules for unseeded roles (and renamed seeded roles), checks for an active holder of the same `(tenantId, seededKey)` slot before restore, restores `seededKey` only when present in the snapshot, and catches PostgreSQL `23505` races on `roles_tenant_seeded_key_unique` (`409 auth.roles.errors.seededRoleSlotOccupied`) and `roles_tenant_id_name_unique` (`409 auth.roles.errors.nameExists`).

## Data Model

- `roles` table (`packages/core/src/modules/auth/data/entities.ts`):
  - Column `seeded_key` (`text null`, entity property `Role.seededKey?: string | null`).
  - Partial unique index `roles_tenant_seeded_key_unique` on `("tenant_id", "seeded_key") WHERE "seeded_key" IS NOT NULL AND "deleted_at" IS NULL`.
- Migration: `packages/core/src/modules/auth/migrations/Migration20261223163000_auth_role_seeded_key.ts`.
- Snapshot: `packages/core/src/modules/auth/migrations/.snapshot-open-mercato.json`.

## API Contracts

- Existing endpoints (`POST/PUT/DELETE /api/auth/roles`) keep their URLs, HTTP methods, and response schemas.
- `seededKey` is server-only and NOT accepted on role create/update payloads.
- Localized error messages added to `packages/core/src/modules/auth/i18n/{en,pl,es,de,ko}.json`:
  - `auth.roles.errors.nameReserved` (`400`)
  - `auth.roles.errors.seededRoleTenantMoveBlocked` (`400`)
  - `auth.roles.errors.seededRoleSlotOccupied` (`409`)

## Risks & Mitigations

- **Legacy `employee` or custom module roles stop receiving automatic future module-default additions until bound** — *Severity: medium, area: auth upgrade operations.* Existing `role_acls` remain completely intact on upgrade, so active users lose no permissions. Mitigated by clear operator audit and primary-key binding SQL in `upgrade-notes/unreleased/2026-12-23-auth-reserved-role-sync.md`, including `updated_at = now()` for `--if-changed` watermark alignment. Residual risk: low.
- **Unseeded role occupies a reserved name before `ensureRoles` runs** — *Severity: medium, area: tenant seeding.* `ensureRoles` logs a warning and skips rather than adopting the unseeded row or crashing tenant sync. Operators resolve collisions via the audit query. Residual risk: low.
- **Concurrent `deleteRoleCommand.undo` racing with `ensureRoles` for the same seeded slot** — *Severity: low, area: auth command replay.* Enforced at the database layer by `roles_tenant_seeded_key_unique` and mapped cleanly to `409 auth.roles.errors.seededRoleSlotOccupied`. Residual risk: low.

## Integration Coverage

- `packages/core/src/modules/auth/__integration__/TC-AUTH-RESERVED-ROLE-SYNC-13885.spec.ts` — exercises HTTP role create/rename rejection for enabled-module reserved names, controls for non-reserved custom roles and `403` direct ACL edit, and both `mercato auth sync-role-acls` and `applyNewModuleDefaultRoleFeatures` against seeded vs unseeded roles.
- `packages/core/src/modules/auth/__integration__/TC-AUTH-033.spec.ts` — updated to provision `employee` via `mercato auth seed-roles` rather than `POST /api/auth/roles`.
- `packages/core/src/modules/api_docs/__integration__/TC-API-DOCS-001.spec.ts` — stamps `seeded_key` on raw SQL bootstrap role fixtures.
- `packages/core/src/modules/auth/migrations/__tests__/Migration20261223163000_auth_role_seeded_key.integration.test.ts` — real PostgreSQL upgrade regression proving a renamed original `employee` plus replacement custom `employee` (with active holder) and custom `owner` receive zero automatic grants from both `syncDefaultRoleAcls`/`syncCustomRoleAcls` and `applyNewModuleDefaultRoleFeatures`, while backfilled `superadmin`/`admin` and explicitly operator-bound role IDs sync normally.
- Unit coverage:
  - `packages/core/src/modules/auth/lib/__tests__/reservedRoles.test.ts`
  - `packages/core/src/modules/auth/commands/__tests__/roles.reserved-names.test.ts`
  - `packages/core/src/modules/auth/lib/__tests__/setup-app.seeded-roles.test.ts`
  - `packages/core/src/modules/auth/lib/__tests__/moduleRoleFeatureLedger.test.ts`
  - `packages/core/src/modules/auth/migrations/__tests__/Migration20261223163000_auth_role_seeded_key.test.ts`
  - `packages/core/src/modules/auth/__tests__/cli-sync-role-acls.test.ts`

## Migration & Backward Compatibility

- **Database Schema (§8, ADDITIVE-ONLY)**: `roles.seeded_key` (`text null`) and partial unique index `roles_tenant_seeded_key_unique` are strictly additive. No existing table, column, or index is removed, renamed, or narrowed. Rollback (`down()`) drops the index and column without deleting role rows.
- **Data Backfill**: Backfills `seeded_key = name` exclusively for active rows where `name IN ('superadmin', 'admin')` and `seeded_key IS NULL`. Legacy `employee` and module-declared role rows remain `seeded_key IS NULL` until audited and bound explicitly by primary key.
- **Type Definitions & Signatures (§2, §3)**: `Role.seededKey` is optional/nullable; `RoleUndoSnapshot.seededKey` is optional/nullable; all existing `setup-app.ts` and `moduleRoleFeatureLedger.ts` exports and signatures remain unchanged (`setupAppExports.backwardCompat.test.ts` passes).
- **Behavioral Security Change**: Creating or renaming custom roles to enabled-module `defaultRoleFeatures` keys is now rejected with `400`, and automatic syncs no longer match unseeded roles by `roles.name`. Retaining name-based automatic sync or writable module role names would keep the #13885 privilege escalation exploitable. Operator audit and opt-in binding guidance is published in `upgrade-notes/unreleased/2026-12-23-auth-reserved-role-sync.md` and recorded in `upgrade-notes/compatibility-records/2026-12-23-auth-role-seeded-key.md`.

## Changelog

- **2026-12-23**: Initial specification documenting reserved module role names, `Role.seededKey` identity and partial uniqueness invariant, provenance-safe `superadmin`/`admin`-only upgrade backfill, legacy module-role binding, replay identity/conflict mapping, and PostgreSQL upgrade regression coverage for #13885 (PR #14187).
