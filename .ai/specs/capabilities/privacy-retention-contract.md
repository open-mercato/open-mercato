# Capability: privacy-retention-contract

Defines module privacy coverage and retention declarations, including how Enterprise retention settings and tenant purge consume them.

## Requirement: Mandatory module privacy declaration coverage
The system SHALL fail `checkPrivacyCoverage` with violation code `missing_privacy_declaration` when `requirePrivacyFile` is `true` and any module directory (exporting module `metadata` in `index.{ts,mts,js,mjs}`, or declaring `data/entities.{ts,js}`, `db/entities.{ts,js}`, or a migration snapshot) lacks a `privacy.{ts,mts,js,mjs}` declaration; when `requirePrivacyFile` is omitted or `false`, existing behavior SHALL remain unchanged.

### Scenario: New tableless module added without privacy.ts
- WHEN a module directory containing `index.ts` exporting `metadata` (and no migration snapshot) has no `privacy.ts` file and `checkPrivacyCoverage({ moduleRoots, requirePrivacyFile: true })` runs
- THEN `report.ok` is `false` and `report.violations` contains a `missing_privacy_declaration` entry naming that `moduleId`

### Scenario: Tableless module declares an explicit empty privacy.ts
- WHEN a module directory with no tables exports `{ dataClasses: [] }` in `privacy.ts` and `checkPrivacyCoverage({ moduleRoots, requirePrivacyFile: true })` runs
- THEN no `missing_privacy_declaration` violation is reported for that module

### Scenario: Default call without requirePrivacyFile preserves backward compatibility
- WHEN `checkPrivacyCoverage({ moduleRoots })` runs without `requirePrivacyFile` on a root containing a tableless module without `privacy.ts`
- THEN `missing_privacy_declaration` is not emitted

Source: .ai/specs/GDPR/2026-12-17-privacy-retention-decentralization.md

## Requirement: Explicit retention posture on every privacy data class
The system SHALL require every `PrivacyDataClass` to declare either `retentionSetting` (with `'retention'` in `capabilities`) or an explicit `retentionPolicy` (`operational`, `controller_managed`, or `derived_cleanup`) when `checkPrivacyCoverage` runs with `requireRetentionPolicy: true`, and SHALL validate that `operationalRetention` schedules reference only tables in the owning module's snapshot with globally unique `${moduleId}:*` keys and that `retentionPolicy.scheduleKeys` reference declared keys in the same module.

### Scenario: Data class omits both retentionSetting and retentionPolicy
- WHEN a module declares a `PrivacyDataClass` with neither `retentionSetting` nor `retentionPolicy` and `checkPrivacyCoverage({ moduleRoots, requireRetentionPolicy: true })` runs
- THEN `report.ok` is `false` and `report.violations` contains `missing_retention_policy` for that `classId`

### Scenario: Data class declares retentionSetting without retention capability
- WHEN a module declares `retentionSetting` on a `PrivacyDataClass` whose `capabilities` omits `'retention'` (or omits `capabilities` altogether)
- THEN `validatePrivacyDeclaration` rejects the declaration and `checkPrivacyCoverage` reports `missing_retention_capability`

### Scenario: Data class declares invalid retentionPolicy combination
- WHEN a module pairs `retentionSetting` with a non-`configurable` `retentionPolicy`, declares `retentionPolicy: { mode: 'configurable' }` without `retentionSetting`, sets `retentionMinDays`/`retentionRecommendedDays` without `retentionSetting`, or omits both `scheduleKeys` and `reason` on `mode: 'operational'`
- THEN `validatePrivacyDeclaration` rejects the declaration and `checkPrivacyCoverage` reports `invalid_retention_policy`

### Scenario: Operational retention schedule references unknown table, unknown key, or duplicate key
- WHEN a module's `operationalRetention` names a table absent from its migration snapshot, a `retentionPolicy.scheduleKeys` entry references an undeclared key, or two schedules share the same `key` (within one module or across modules)
- THEN `checkPrivacyCoverage` fails with `unknown_retention_table`, `unknown_retention_schedule_key`, or `duplicate_retention_schedule_key` respectively

Source: .ai/specs/GDPR/2026-12-17-privacy-retention-decentralization.md

## Requirement: Operational retention schedule registration for existing installations
The system SHALL register operational retention cron schedules for all enabled modules (core, external packages, Enterprise, and app modules) by reading `operationalRetention` declarations via `registerDeclaredRetentionSchedules`, with zero hardcoded cross-module imports in `configs`.

### Scenario: Upgrade action registers core and external package schedules dynamically
- WHEN `configs.register-retention-schedules` (`0.11.0`) executes with `auth`, `webhooks`, and `ai_assistant` enabled and `inbox_ops` disabled
- THEN schedules declared in `auth/privacy.ts`, `webhooks/privacy.ts`, and `ai_assistant/privacy.ts` are registered with `schedulerService` omitting `isEnabled`, and `inbox_ops` is skipped without importing it

### Scenario: Scheduler module is unavailable
- WHEN `registerDeclaredRetentionSchedules` runs without `schedulerService` registered in the DI container
- THEN every declared schedule is reported in `unavailable` with `reason: 'scheduler_unavailable'` and no error is thrown

Frozen by: `packages/core/src/modules/configs/upgrades/__tests__/registerRetentionSchedules.test.ts`

Source: .ai/specs/GDPR/2026-12-17-privacy-retention-decentralization.md

## Requirement: Per-class retention bounds, installation defaults, and UI labels
The system SHALL resolve each configurable retention class's `minDays`, `recommendedDays`, `installationDefaultDays`, and display `labelKey` from the owning module's `PrivacyDataClass` declaration in `<module>/privacy.ts` (`retentionMinDays` defaulting to `1`, `retentionRecommendedDays` defaulting to `null`, `retentionInstallationDefault` resolving via `readRetentionDays(envVar, defaultDays)` or `null` when absent, `labelKey` falling back to humanized `classId`), with zero hardcoded module or class IDs in `retentionSettingsService.ts` or `PrivacyRetentionSettingsClient.tsx`. Per-tenant retention settings SHALL support three states: `null` (inherit installation default when active, otherwise keep indefinitely), `0` (explicit per-tenant opt-off: keep indefinitely in both OSS and Enterprise runners), and a positive integer in `[minDays..36500]` (custom per-tenant window).

### Scenario: Module declares custom minimum and recommended retention days
- WHEN a module declares `retentionSetting`, `retentionMinDays: 183`, `retentionRecommendedDays: 365`, and `labelKey` on a `PrivacyDataClass` in its `privacy.ts`
- THEN `GET /api/privacy/settings` returns `minDays: 183`, `recommendedDays: 365`, `installationDefaultDays: null`, and `labelKey`, and `PUT /api/privacy/settings` rejects positive values below `183` (or negative values) with HTTP 422 while accepting `0` as explicit opt-off without any code changes in `packages/enterprise/src/modules/privacy`

### Scenario: Action log class declares 365-day OSS installation default alongside 90-day Enterprise floor
- WHEN `audit_logs/privacy.ts` declares `retentionMinDays: 90`, `retentionRecommendedDays: 365`, `retentionInstallationDefault: { envVar: 'OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS', defaultDays: 365 }`, and `labelKey: 'audit_logs.privacy.classes.action_logs'` on `audit_logs.action_logs`
- THEN `GET /api/privacy/settings` returns `installationDefaultDays` matching the active env value (`365` by default, `null` when `=0`), `PUT /api/privacy/settings` accepts `null` (inherit), `0` (disable for tenant), or `>= 90`, the OSS `audit_logs:retention-prune` worker prunes inheriting tenants and `tenant_id IS NULL` rows while skipping tenants with `0` or `> 0`, and the Enterprise runner enforces the 90-day floor for positive tenant overrides while skipping `0` and `null`

Frozen by: `packages/enterprise/src/modules/privacy/__tests__/retention-settings.test.ts`, `packages/enterprise/src/modules/privacy/__tests__/retention-settings-ui.test.tsx`, `packages/enterprise/src/modules/privacy/__tests__/retention-runner.test.ts`, and `packages/core/src/modules/audit_logs/lib/__tests__/retention.test.ts`

Source: .ai/specs/GDPR/2026-12-17-privacy-retention-decentralization.md

## Requirement: Tenant purge table exception discovery
The system SHALL resolve non-standard tenant-purge table classifications (`global`, `retained_evidence`, `parent_links`, `nullable_tenant_fallback`, and `discriminator_scope`) from each owning module's `tenantPurge` map in `<module>/privacy.ts` — scoped strictly to tables owned by that same module's snapshot — with zero hardcoded cross-module table maps in `packages/enterprise/src/modules/privacy/lib/tenantPurgeInventory.ts`.

### Scenario: New module declares a global or parent-linked table in its own privacy.ts
- WHEN a module declares `tenantPurge: { my_global_lookup: { kind: 'global', reason: '...' } }` in its `privacy.ts`
- THEN `buildTenantPurgeStaticInventory` classifies `my_global_lookup` as `global` (excluded from `deletionOrder`) without editing `tenantPurgeInventory.ts`

### Scenario: Module attempts to classify a table absent from its own snapshot
- WHEN a module's `tenantPurge` names a table owned by another module or absent from its snapshot
- THEN `checkPrivacyCoverage` fails with `unknown_tenant_purge_table`, and `buildTenantPurgeStaticInventory` rejects/ignores the foreign entry so no module can exempt another module's table from purge

### Scenario: Undeclared table without tenant_id, organization_id, or FK fails closed
- WHEN a module snapshot contains a table without scope columns, FK path, or `tenantPurge` entry in its `privacy.ts`
- THEN `buildTenantPurgeStaticInventory` records it in `unmappedTables` and `tenant-purge-inventory.test.ts` fails

Frozen by: `packages/enterprise/src/modules/privacy/__tests__/tenant-purge-inventory.test.ts`

Source: .ai/specs/GDPR/2026-12-17-privacy-retention-decentralization.md

## Implementation notes

- The `query_index` module owns the shared search token dictionaries `search_token_entity_types` and `search_token_fields`. Its `privacy.ts` declares them global so they survive tenant purge.
- Tenant purge treats PostgreSQL partitioned and inherited relations as unsupported. Live inventory excludes relations that participate in those hierarchies from purge queries and reports them as unresolved, so execution fails closed before deletion. Purge SQL targets validated `public` tables with `ONLY` to prevent implicit descendant scans. The live-inventory safeguard is covered by `packages/enterprise/src/modules/privacy/__tests__/tenant-purge-inventory.test.ts`.
