# Decentralized Privacy, Retention & Purge Contract (Option B)

Extends: .ai/specs/GDPR/2026-11-16-privacy-data-class-contract.md
Supersedes: .ai/specs/GDPR/2026-11-16-operational-retention-pruners.md — sections: Scheduling and existing installations
Extends: .ai/specs/enterprise/GDPR/2026-11-16-privacy-dsr-engine.md

## 📝 TLDR

Follow-up refactor targeting PR #12643 (`feat/gdpr-11961-implementation`) that eliminates the remaining cross-module centralizations in operational retention scheduling, Enterprise retention metadata, and tenant-purge table classification — without introducing a new root module convention file (**Option B**: extend existing `<module>/privacy.ts`). It also tightens `checkPrivacyCoverage` and `yarn generate` so every new module must ship a `privacy.ts` and declare an explicit retention posture for every data class, preventing silent GDPR Art. 5(1)(e) / Art. 17 drift as new modules are added.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|----------|-----------------|-----|----------|
| Q1 | Should `checkPrivacyCoverage` enforce mandatory `privacy.ts` (including tableless modules) and mandatory retention policy on every `PrivacyDataClass` by default or via options? | Add opt-in options (`requirePrivacyFile`, `requireRetentionPolicy`, default `false`) on `checkPrivacyCoverage` and enable both (`true`) in monorepo (`packages/core`, `apps/mercato`) and `create-app` template tests. | Preserves backward compatibility for existing standalone apps calling `checkPrivacyCoverage` without options while enforcing zero-gap coverage in the monorepo and all newly scaffolded apps. | reversible |
| Q2 | Should `configs.register-retention-schedules` (`0.11.0`) register declared operational schedules for all enabled modules (including external packages) or only `core` modules? | Register for **all** enabled modules declaring `operationalRetention` in `privacy.ts` (core, external packages such as `webhooks`/`onboarding`/`ai_assistant`, Enterprise, and app modules), keeping `registerCoreRetentionSchedules` as a compatible wrapper delegating to `registerDeclaredRetentionSchedules`. | Removes the manual 16-module list in `configs`, removes the split operator workflow for external packages, and keeps all registrations idempotent while omitting `isEnabled`. | reversible |
| Q3 | Should `tenantPurgeInventory.ts` hardcoded table maps also be decentralized into `<module>/privacy.ts` in this spec? | Yes — include `tenantPurge` table rules (schema, coverage, facts, and inventory refactor together) as a self-contained, independently shippable Phase 4. | Completes the Option B decentralization of every remaining cross-module GDPR list without polluting Phase 1 if Phase 4 is deferred. | reversible |
| Q4 | Should per-module `workers/retention-prune.ts` files be collapsed into a single shared dispatcher? | No — keep per-module `workers/retention-prune.ts` and `lib/retention.ts` implementations intact. | Preserves module runtime isolation, existing worker IDs and tests, and keeps `<module>/privacy.ts` pure, import-light declarative metadata. | reversible |

## 📝 Problem Statement

PR #12643 decentralized most GDPR data-exit, erasure, and operational retention execution to owning modules, but four architectural centralizations and one CI coverage gap remain on `feat/gdpr-11961-implementation`:

1. **Centralized schedule registry in `configs` (`packages/core/src/modules/configs/lib/retention-schedules.ts`):**
   - `CORE_RETENTION_SCHEDULE_REGISTRARS` hardcodes 16 core modules with dynamic imports (`@open-mercato/core/modules/<mod>/lib/retention`).
   - Supporting that list forced `packages/core/src/modules/configs/index.ts` to add 13 unrelated modules to `optionalRequires` (plus 5 locale files in `configs/i18n/*.json`) purely for retention schedule registration.
   - External packages (`webhooks`, `onboarding`, `ai_assistant`) are excluded from the list, forcing operators on existing installations to run both the `0.11.0` upgrade action and separate `yarn mercato seed:defaults --module <id>` commands.
   - As documented in `packages/core/src/modules/configs/README.md:42-50`, every future core module with operational retention currently requires a 5-step manual edit in `configs`.
   - Audit of all 19 operational retention modules on `feat/gdpr-11961-implementation` (16 core = 17 schedules + 3 external = 3 schedules = 20 schedules) confirms every single one calls `registerRetentionSchedule` with pure static metadata (`moduleId`, `queue`, `key`, `name`, `description`, optional `targetPayload`, default `0 3 * * *` UTC cron) and prunes SQL tables owned in that module's migration snapshot.

2. **Hardcoded per-module retention bounds and labels in Enterprise `privacy`:**
   - `packages/enterprise/src/modules/privacy/lib/retentionSettingsService.ts:35-39,143-159` hardcodes `ACTION_LOG_CLASS_IDS`, `ACTION_LOG_SETTING_KEYS`, `resolveMinRetentionDays` (`90` days for `audit_logs.action_logs`), and `resolveRecommendedRetentionDays` (`365` for `audit_logs.action_logs`, `90` for `ai_assistant.conversations`).
   - `packages/enterprise/src/modules/privacy/backend/components/PrivacyRetentionSettingsClient.tsx:38-43,145,212` hardcodes `DEFAULT_CLASS_LABELS` for 4 specific classes and branches on `PRIVACY_ACTION_LOG_MIN_RETENTION_DAYS`.
   - Future modules with statutory floors (for example, EU AI Act 183-day log minimums or national accounting minimums) cannot declare their own bounds or i18n labels without patching `packages/enterprise/src/modules/privacy`.

3. **Hardcoded cross-module table exception maps in `tenantPurgeInventory.ts`:**
   - `packages/enterprise/src/modules/privacy/lib/tenantPurgeInventory.ts:86-162,406-430,804-823` maintains centralized maps naming tables owned by other modules: `GLOBAL_PURGE_TABLES` (11 tables across 9 modules), `EXPLICIT_PARENT_TABLE_MAP` (`messages`, `data_exit`), `NULLABLE_TENANT_PARENT_FALLBACKS` (`sso`), `RETAINED_EVIDENCE_TABLES` (`privacy`), and inline `enterprise_kms_scopes` / `enterprise_kms_dek_envelopes` checks (`encryption_keys`).
   - Any new module adding a global table or non-FK parent link must edit `enterprise/privacy` instead of declaring that fact next to its own tables.

4. **Missing CI enforcement for mandatory `privacy.ts` and retention classification:**
   - `packages/shared/src/modules/privacy-coverage.ts:106` silently skips modules with `tables.length === 0 && !privacyFile`, so a newly added module without a migration snapshot (including modules with `data/entities.ts` before migrations or tableless adapter/derived-store modules) is never flagged for missing `privacy.ts`.
   - `packages/cli/src/lib/generators/module-registry.ts:1984-2002` warns only for `@app` modules that already define snapshot tables or ORM entities.
   - Neither `checkPrivacyCoverage` nor `validatePrivacyDeclaration` checks whether a `PrivacyDataClass` declares a retention posture, whether `retentionSetting` matches `capabilities: ['retention']`, or whether operational retention rules reference real snapshot tables. A future module can register personal-data tables in `privacy.ts` and permanently omit retention without any CI failure.

## 📝 Prior spec drift

- `.ai/specs/GDPR/2026-11-16-operational-retention-pruners.md` (§ *Scheduling and existing installations*, lines 108–109): states that the `0.11.0` upgrade action lives in `configs/lib/upgrade-actions.ts` and covers only core modules while external packages use `mercato seed:defaults --module <id>`. On `feat/gdpr-11961-implementation`, the action actually lives in `packages/core/src/modules/configs/upgrades/0.11.0-register-retention-schedules.ts` calling `packages/core/src/modules/configs/lib/retention-schedules.ts` (`CORE_RETENTION_SCHEDULE_REGISTRARS`). This spec supersedes that scheduling section so discovery covers all enabled modules via `privacy.ts`.
- `.ai/specs/GDPR/2026-11-16-privacy-data-class-contract.md` (§ *Declaration and discovery*, line 56): states that no module-fact kind is added for `privacy.ts`. On `feat/gdpr-11961-implementation`, `packages/cli/src/lib/generators/module-facts.ts:1928-1960` already extracts privacy data classes (including `retentionSetting`) and exempt tables into module facts. This spec extends that existing extractor with the new additive retention and purge metadata fields.

## 📝 Proposed Solution

**Option B — extend the existing auto-discovered `<module>/privacy.ts` contract without adding a new root module file.**

`privacy.ts` remains pure declarative metadata (no ORM entities, queue clients, or runtime side effects), while `lib/retention.ts`, `lib/privacy.ts`, and `workers/retention-prune.ts` remain each owning module's implementation layer:

1. **Extend `PrivacyDataClass` (Phases 1–3, additive optional fields):**
   - `labelKey?: string` — owning module's i18n key for UI/CLI display.
   - `retentionMinDays?: number` — integer `1..36500` floor enforced by settings validation and runner (defaults to `1`; only valid when `retentionSetting` is declared).
   - `retentionRecommendedDays?: number | null` — optional recommended period (`>= retentionMinDays`, `<= 36500`; only valid when `retentionSetting` is declared).
   - `retentionPolicy?: PrivacyClassRetentionPolicy` — explicit retention posture (`configurable`, `operational`, `controller_managed`, or `derived_cleanup`) validated by `checkPrivacyCoverage`.

2. **Extend `PrivacyModuleDeclaration` (Phase 1 for `operationalRetention`; Phase 4 for `tenantPurge`):**
   - `operationalRetention?: PrivacyOperationalRetentionScheduleDeclaration[]` (Phase 1) — declarative description of the module's operational retention schedules (`key`, `queue?`, `name`, `description?`, `cron?`, `timezone?`, `targetPayload?`, `tables`, `envVars?`).
   - `tenantPurge?: Record<string, PrivacyTableTenantPurgeDeclaration>` (Phase 4, cleanly isolated in Phase 4) — declarative per-table tenant-purge exceptions (`global`, `retained_evidence`, `parent_links`, `nullable_tenant_fallback`, `discriminator_scope`) owned strictly by the module that defines each table.

3. **Upgrade `checkPrivacyCoverage` and `yarn generate` (Phase 1 & Phase 2):**
   - Enforce `missing_privacy_declaration` for every module directory (`index.{ts,mts,js,mjs}` exporting module `metadata`, `data/entities.{ts,js}`, `db/entities.{ts,js}`, or migration snapshot) when `requirePrivacyFile: true` (preserving exact existing behavior when `false`).
   - Enforce `missing_retention_policy` when `requireRetentionPolicy: true`, and enforce structural/consistency violations (`missing_retention_capability`, `invalid_retention_policy`, `unknown_retention_table`, `unknown_retention_schedule_key`, `duplicate_retention_schedule_key`; plus `unknown_tenant_purge_table` in Phase 4).
   - Monorepo audit confirms all 153 modules across `packages/*` (excluding non-module helper folders under `packages/shared/src/modules/*`, `packages/core/src/modules/{__tests__,core,widgets}`), `apps/mercato/src/modules/*`, and `packages/create-app/template/src/modules/*` already have a `privacy.ts` file (including all 33 tableless modules), so enabling `requirePrivacyFile: true` requires zero new stub files.
   - Update `warnIfAppModuleMissingPrivacyDeclaration` to warn whenever an `@app` module lacks `privacy.ts` (even before tables exist).

4. **Eliminate centralized registries in `configs` and `enterprise/privacy` (Phases 2–4):**
   - Add `registerDeclaredRetentionSchedules` and `registerModuleRetentionSchedules` to `packages/shared/src/lib/retention/schedule.ts`, driven purely by `getPrivacyDeclarations(...)`.
   - Refactor `packages/core/src/modules/configs/lib/retention-schedules.ts` to delegate to `registerDeclaredRetentionSchedules`, remove `CORE_RETENTION_SCHEDULE_REGISTRARS` dynamic cross-module imports, and revert the 13 retention-only entries added to `packages/core/src/modules/configs/index.ts` `optionalRequires` (and their `configs.optionalRequires.*` i18n keys).
   - Refactor `retentionSettingsService.ts` and `PrivacyRetentionSettingsClient.tsx` to read `minDays`, `recommendedDays`, and `labelKey` directly from `PrivacyDataClass` (`retentionRunnerService.ts` already reads `RegisteredRetentionClass.minDays` at lines 367, 614, 951).
   - In Phase 4, refactor `tenantPurgeInventory.ts` to read `tenantPurge` rules from module `privacy.ts` declarations (with strict per-module table ownership isolation and per-module disk fallback), deleting the centralized cross-module table maps.

### Alternatives considered

- **Option A — dedicated `<module>/retention.ts` root convention file:** Rejected to avoid multiplying auto-discovered root files on every module (`privacy.ts` and `data-exit.ts` already exist; GDPR data inventory, retention, and purge rules belong to the same governance contract).
- **Collapsing all 19 `workers/retention-prune.ts` into one central worker:** Rejected to preserve module isolation, existing worker IDs (`<module>:retention-prune`), and pure-data `privacy.ts` declarations without runtime ORM imports.
- **Keeping `CORE_RETENTION_SCHEDULE_REGISTRARS` and adding a CI sync test:** Rejected because it still centralizes cross-module knowledge in `configs`, keeps 13 artificial `optionalRequires` edges, and still leaves external packages out of the upgrade action.

## 📝 Delta

> Phase 5 archived these requirements in the [living capability](../capabilities/privacy-retention-contract.md). The Delta retains its original requirement classifications and characterization test traces.

### Capability: privacy-retention-contract

#### ADDED Requirement: Mandatory module privacy declaration coverage
The system SHALL fail `checkPrivacyCoverage` with violation code `missing_privacy_declaration` when `requirePrivacyFile` is `true` and any module directory (exporting module `metadata` in `index.{ts,mts,js,mjs}`, or declaring `data/entities.{ts,js}`, `db/entities.{ts,js}`, or a migration snapshot) lacks a `privacy.{ts,mts,js,mjs}` declaration; when `requirePrivacyFile` is omitted or `false`, existing behavior SHALL remain unchanged.

##### Scenario: New tableless module added without privacy.ts
- WHEN a module directory containing `index.ts` exporting `metadata` (and no migration snapshot) has no `privacy.ts` file and `checkPrivacyCoverage({ moduleRoots, requirePrivacyFile: true })` runs
- THEN `report.ok` is `false` and `report.violations` contains a `missing_privacy_declaration` entry naming that `moduleId`

##### Scenario: Tableless module declares an explicit empty privacy.ts
- WHEN a module directory with no tables exports `{ dataClasses: [] }` in `privacy.ts` and `checkPrivacyCoverage({ moduleRoots, requirePrivacyFile: true })` runs
- THEN no `missing_privacy_declaration` violation is reported for that module

##### Scenario: Default call without requirePrivacyFile preserves backward compatibility
- WHEN `checkPrivacyCoverage({ moduleRoots })` runs without `requirePrivacyFile` on a root containing a tableless module without `privacy.ts`
- THEN `missing_privacy_declaration` is not emitted

#### ADDED Requirement: Explicit retention posture on every privacy data class
The system SHALL require every `PrivacyDataClass` to declare either `retentionSetting` (with `'retention'` in `capabilities`) or an explicit `retentionPolicy` (`operational`, `controller_managed`, or `derived_cleanup`) when `checkPrivacyCoverage` runs with `requireRetentionPolicy: true`, and SHALL validate that `operationalRetention` schedules reference only tables in the owning module's snapshot with globally unique `${moduleId}:*` keys and that `retentionPolicy.scheduleKeys` reference declared keys in the same module.

##### Scenario: Data class omits both retentionSetting and retentionPolicy
- WHEN a module declares a `PrivacyDataClass` with neither `retentionSetting` nor `retentionPolicy` and `checkPrivacyCoverage({ moduleRoots, requireRetentionPolicy: true })` runs
- THEN `report.ok` is `false` and `report.violations` contains `missing_retention_policy` for that `classId`

##### Scenario: Data class declares retentionSetting without retention capability
- WHEN a module declares `retentionSetting` on a `PrivacyDataClass` whose `capabilities` omits `'retention'` (or omits `capabilities` altogether)
- THEN `validatePrivacyDeclaration` rejects the declaration and `checkPrivacyCoverage` reports `missing_retention_capability`

##### Scenario: Data class declares invalid retentionPolicy combination
- WHEN a module pairs `retentionSetting` with a non-`configurable` `retentionPolicy`, declares `retentionPolicy: { mode: 'configurable' }` without `retentionSetting`, sets `retentionMinDays`/`retentionRecommendedDays` without `retentionSetting`, or omits both `scheduleKeys` and `reason` on `mode: 'operational'`
- THEN `validatePrivacyDeclaration` rejects the declaration and `checkPrivacyCoverage` reports `invalid_retention_policy`

##### Scenario: Operational retention schedule references unknown table, unknown key, or duplicate key
- WHEN a module's `operationalRetention` names a table absent from its migration snapshot, a `retentionPolicy.scheduleKeys` entry references an undeclared key, or two schedules share the same `key` (within one module or across modules)
- THEN `checkPrivacyCoverage` fails with `unknown_retention_table`, `unknown_retention_schedule_key`, or `duplicate_retention_schedule_key` respectively

#### MODIFIED Requirement: Operational retention schedule registration for existing installations
The system SHALL register operational retention cron schedules for all enabled modules (core, external packages, Enterprise, and app modules) by reading `operationalRetention` declarations via `registerDeclaredRetentionSchedules`, with zero hardcoded cross-module imports in `configs`.

##### Scenario: Upgrade action registers core and external package schedules dynamically
- WHEN `configs.register-retention-schedules` (`0.11.0`) executes with `auth`, `webhooks`, and `ai_assistant` enabled and `inbox_ops` disabled
- THEN schedules declared in `auth/privacy.ts`, `webhooks/privacy.ts`, and `ai_assistant/privacy.ts` are registered with `schedulerService` omitting `isEnabled`, and `inbox_ops` is skipped without importing it

##### Scenario: Scheduler module is unavailable
- WHEN `registerDeclaredRetentionSchedules` runs without `schedulerService` registered in the DI container
- THEN every declared schedule is reported in `unavailable` with `reason: 'scheduler_unavailable'` and no error is thrown

Frozen by: `packages/core/src/modules/configs/upgrades/__tests__/registerRetentionSchedules.test.ts`

#### MODIFIED Requirement: Per-class retention bounds and UI labels
The system SHALL resolve each configurable retention class's `minDays`, `recommendedDays`, and display `labelKey` from the owning module's `PrivacyDataClass` declaration in `<module>/privacy.ts` (`retentionMinDays` defaulting to `1`, `retentionRecommendedDays` defaulting to `null`, `labelKey` falling back to humanized `classId`), with zero hardcoded module or class IDs in `retentionSettingsService.ts` or `PrivacyRetentionSettingsClient.tsx`.

##### Scenario: Module declares custom minimum and recommended retention days
- WHEN a module declares `retentionSetting`, `retentionMinDays: 183`, `retentionRecommendedDays: 365`, and `labelKey` on a `PrivacyDataClass` in its `privacy.ts`
- THEN `GET /api/privacy/settings` returns `minDays: 183`, `recommendedDays: 365`, and `labelKey`, and `PUT /api/privacy/settings` rejects values below `183` with HTTP 422 without any code changes in `packages/enterprise/src/modules/privacy`

##### Scenario: Action log class keeps 90-day minimum and 365-day recommendation via audit_logs/privacy.ts
- WHEN `audit_logs/privacy.ts` declares `retentionMinDays: 90`, `retentionRecommendedDays: 365`, and `labelKey: 'audit_logs.privacy.classes.action_logs'` on `audit_logs.action_logs`
- THEN `retentionSettingsService` enforces the 90-day minimum, the retention runner uses `minDays = 90`, and the settings UI displays the localized label and 365-day recommendation identically to prior behavior

Frozen by: `packages/enterprise/src/modules/privacy/__tests__/retention-settings.test.ts` and `packages/enterprise/src/modules/privacy/__tests__/retention-settings-ui.test.tsx`

#### MODIFIED Requirement: Tenant purge table exception discovery
The system SHALL resolve non-standard tenant-purge table classifications (`global`, `retained_evidence`, `parent_links`, `nullable_tenant_fallback`, and `discriminator_scope`) from each owning module's `tenantPurge` map in `<module>/privacy.ts` — scoped strictly to tables owned by that same module's snapshot — with zero hardcoded cross-module table maps in `packages/enterprise/src/modules/privacy/lib/tenantPurgeInventory.ts`.

##### Scenario: New module declares a global or parent-linked table in its own privacy.ts
- WHEN a module declares `tenantPurge: { my_global_lookup: { kind: 'global', reason: '...' } }` in its `privacy.ts`
- THEN `buildTenantPurgeStaticInventory` classifies `my_global_lookup` as `global` (excluded from `deletionOrder`) without editing `tenantPurgeInventory.ts`

##### Scenario: Module attempts to classify a table absent from its own snapshot
- WHEN a module's `tenantPurge` names a table owned by another module or absent from its snapshot
- THEN `checkPrivacyCoverage` fails with `unknown_tenant_purge_table`, and `buildTenantPurgeStaticInventory` rejects/ignores the foreign entry so no module can exempt another module's table from purge

##### Scenario: Undeclared table without tenant_id, organization_id, or FK fails closed
- WHEN a module snapshot contains a table without scope columns, FK path, or `tenantPurge` entry in its `privacy.ts`
- THEN `buildTenantPurgeStaticInventory` records it in `unmappedTables` and `tenant-purge-inventory.test.ts` fails

Frozen by: `packages/enterprise/src/modules/privacy/__tests__/tenant-purge-inventory.test.ts`

## 📝 Architecture

### Contract surface (`packages/shared/src/modules/privacy.ts`)

**Phase 1 additions (OSS retention contract):**

```ts
export type PrivacyClassRetentionPolicy =
  | { mode: 'configurable' }
  | { mode: 'operational'; scheduleKeys: [string, ...string[]]; reason?: string }
  | { mode: 'operational'; scheduleKeys?: undefined; reason: string }
  | { mode: 'controller_managed'; reason: string }
  | { mode: 'derived_cleanup'; reason: string }

export type PrivacyOperationalRetentionScheduleDeclaration = {
  /** Stable schedule key prefixed with `${moduleId}:`, globally unique across modules. */
  key: string
  /** Target queue name; defaults to `RETENTION_PRUNE_QUEUE` (`'retention-prune'`). */
  queue?: string
  /** Human-readable schedule name shown in scheduler UI. */
  name: string
  /** Short description of what the schedule prunes. */
  description?: string
  /** Cron expression; defaults to `'0 3 * * *'`. */
  cron?: string
  /** IANA timezone; defaults to `'UTC'`. */
  timezone?: string
  /**
   * Queue job payload. Defaults to `{ module: moduleId }` when
   * `(queue ?? RETENTION_PRUNE_QUEUE) === RETENTION_PRUNE_QUEUE && targetPayload === undefined`,
   * and `{}` for module-dedicated queues.
   */
  targetPayload?: Record<string, unknown>
  /** Non-empty list of tables bounded by this schedule (validated against module snapshot). */
  tables: string[]
  /** Documented environment variable names controlling the windows (e.g. `OM_AUTH_SESSIONS_RETENTION_DAYS`). */
  envVars?: string[]
}
```

Added optional fields on `PrivacyDataClass` (Phase 1 + installation default follow-up):
- `labelKey?: string`
- `retentionMinDays?: number` (integer `1..36500`)
- `retentionRecommendedDays?: number | null` (integer `>= (retentionMinDays ?? 1)`, `<= 36500`, or `null`)
- `retentionInstallationDefault?: { envVar: string; defaultDays: number }` (only valid when `retentionSetting` is set; surfaces active installation-wide operational retention default `installationDefaultDays` in `GET /api/privacy/settings` and `/backend/privacy` UI so tenants can inherit (`null`), explicitly opt off (`0`), or set a custom period (`>= minDays`))
- `retentionPolicy?: PrivacyClassRetentionPolicy`

Added optional field on `PrivacyModuleDeclaration` (Phase 1):
- `operationalRetention?: PrivacyOperationalRetentionScheduleDeclaration[]`

**Validation invariants enforced in `validatePrivacyDeclaration` / `collectPrivacyDeclarations` (Phase 1):**
- If `retentionSetting` is set: `capabilities` MUST be present and include `'retention'`; if `retentionPolicy` is also present, its `mode` MUST be `'configurable'`.
- If `retentionPolicy?.mode === 'configurable'`: `retentionSetting` MUST be set.
- If `retentionMinDays !== undefined`, `retentionRecommendedDays !== undefined`, or `retentionInstallationDefault !== undefined`: `retentionSetting` MUST be set; `retentionMinDays` must be integer `1..36500`; if `retentionRecommendedDays` is numeric, it must be integer `>= (retentionMinDays ?? 1)` and `<= 36500`; `retentionInstallationDefault.envVar` must be non-empty and `defaultDays` an integer `>= 1`.
- If `retentionPolicy?.mode === 'operational'`: at least one of non-empty `scheduleKeys` or non-empty `reason` MUST be provided.
- Every `operationalRetention` entry MUST have `tables.length >= 1` and `key` prefixed with `${moduleId}:`; duplicate `key` values are rejected both within a module (`validatePrivacyDeclaration`) and across modules (`collectPrivacyDeclarations`).

**Phase 4 additions (self-contained in Phase 4 so Phases 1–3 stay pure retention):**

```ts
export type PrivacyTenantPurgeParentLink = {
  column: string
  parentTable: string
  parentColumn: string
}

export type PrivacyTableTenantPurgeDeclaration =
  | { kind: 'global'; reason: string }
  | { kind: 'retained_evidence'; reason: string }
  | { kind: 'parent_links'; links: [PrivacyTenantPurgeParentLink, ...PrivacyTenantPurgeParentLink[]] }
  | { kind: 'nullable_tenant_fallback'; links: [PrivacyTenantPurgeParentLink, ...PrivacyTenantPurgeParentLink[]] }
  | {
      kind: 'discriminator_scope'
      discriminatorColumn: string   // SQL_IDENT_RE: /^[a-z][a-z0-9_]*$/
      discriminatorValue: string    // non-empty scalar literal (e.g. 'tenant')
      tenantColumn: string          // SQL_IDENT_RE
      extraParentLinks?: PrivacyTenantPurgeParentLink[]
    }
```

Added optional field on `PrivacyModuleDeclaration` (Phase 4):
- `tenantPurge?: Record<string, PrivacyTableTenantPurgeDeclaration>`

### Data & dependency flow

```mermaid
flowchart LR
  M["Owning module\nprivacy.ts (extended)"] -->|"yarn generate"| REG["Module registry\nModule.privacy (existing)"]
  M -->|"checkPrivacyCoverage"| CI["CI coverage gates\n(monorepo + create-app) (modified)"]
  M -->|"extractPrivacyFacts"| FACTS["module-facts.ts (modified)"]
  REG -->|"getPrivacyDeclarations"| SCHED["shared/lib/retention/schedule.ts\nregisterDeclaredRetentionSchedules (new)"]
  SCHED -->|"delegates"| CFG["configs upgrade action 0.11.0\n(modified — zero module imports)"]
  REG -->|"getPrivacyDeclarations"| ENT_RET["enterprise/privacy\nretentionSettingsService & UI (modified)"]
  M -->|"registry + per-module disk fallback"| ENT_PURGE["enterprise/privacy\ntenantPurgeInventory (modified, Phase 4)"]
```

Every consumer — OSS schedule registration, CI coverage checks, CLI facts extraction, Enterprise retention settings/UI, and Enterprise tenant purge — reads the owning module's `privacy.ts` directly. No central module maintains a list of other modules or tables.

### Schedule registration (`packages/shared/src/lib/retention/schedule.ts`)

```ts
export type RetentionScheduleModuleSource = {
  id: string
  privacy?: PrivacyModuleDeclaration
}

export interface RegisterDeclaredRetentionSchedulesOptions
  extends RetentionScheduleTransactionOptions {
  /** Module list to inspect; defaults to `getModules()`. */
  modules?: ReadonlyArray<RetentionScheduleModuleSource>
  /**
   * Optional enabled-module filter. When supplied (or when `hasEnabledModulesRegistry()` is true),
   * modules in `modules` whose id is absent from the enabled set are skipped and recorded in
   * `skippedModules`. Note: modules already filtered out before `getModules()` are never imported
   * and therefore not listed in `skippedModules`.
   */
  enabledModuleIds?: Iterable<string>
}

export interface RegisterDeclaredRetentionSchedulesResult {
  registered: RegisterRetentionScheduleResult[]
  skippedModules: string[]
  unavailable: RegisterRetentionScheduleResult[]
}

export async function registerModuleRetentionSchedules(
  container: RetentionScheduleContainer | null | undefined,
  moduleId: string,
  declaration: Pick<PrivacyModuleDeclaration, 'operationalRetention'>,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult[]>

export async function registerDeclaredRetentionSchedules(
  container: RetentionScheduleContainer | null | undefined,
  options?: RegisterDeclaredRetentionSchedulesOptions,
): Promise<RegisterDeclaredRetentionSchedulesResult>
```

- Each of the 19 owning modules' `register<Module>RetentionSchedule` helpers calls `registerModuleRetentionSchedules(container, MODULE_ID, privacy, options)` so `setup.ts` (`seedDefaults`) and the upgrade action share the exact same schedule definitions from `<module>/privacy.ts`.
- `packages/core/src/modules/configs/lib/retention-schedules.ts` keeps `registerCoreRetentionSchedules` as a thin wrapper calling `registerDeclaredRetentionSchedules(container, options)` and removes `CORE_RETENTION_SCHEDULE_REGISTRARS` (never shipped to `main`, zero external callers).
- `packages/core/src/modules/configs/index.ts` removes the 13 retention-only `optionalRequires` entries (`business_rules`, `communication_channels`, `customer_accounts`, `data_sync`, `forms`, `inbox_ops`, `integrations`, `messages`, `notifications`, `progress`, `push_notifications`, `query_index`, `sync_excel`) and their unused `configs.optionalRequires.*` entries across `configs/i18n/{en,de,es,ko,pl}.json`.

### Enterprise retention metadata (`packages/enterprise/src/modules/privacy`)

- `RegisteredRetentionClass` and `PrivacyRetentionSettingItem` add `labelKey: string | null`.
- `listRegisteredRetentionClasses` reads `minDays = dataClass.retentionMinDays ?? 1`, `recommendedDays = dataClass.retentionRecommendedDays ?? null`, and `labelKey = dataClass.labelKey ?? null`.
- `retentionRunnerService.ts` already consumes `RegisteredRetentionClass.minDays` (`lines 367, 614, 951`) — no runner code changes needed.
- Remove `ACTION_LOG_CLASS_IDS`, `ACTION_LOG_SETTING_KEYS`, `resolveMinRetentionDays`, `resolveRecommendedRetentionDays` hardcoded branches from `retentionSettingsService.ts`, and remove the 3 unused constants (`PRIVACY_ACTION_LOG_MIN_RETENTION_DAYS`, `PRIVACY_ACTION_LOG_RECOMMENDED_RETENTION_DAYS`, `PRIVACY_AI_CONVERSATIONS_RECOMMENDED_RETENTION_DAYS`) from `packages/enterprise/src/modules/privacy/lib/constants.ts`.
- `updateSettings` formats floor validation errors generically with `cls.minDays` (`privacy.retention.errors.minDaysWithFloor`: `"Retention period must be at least {minDays} days or left unset."`).
- `PrivacyRetentionSettingsClient.tsx` translates `item.labelKey` via `useT()` with `formatFallbackClassLabel(item)` fallback and interpolates `item.minDays`/`item.recommendedDays` per field — removing `DEFAULT_CLASS_LABELS` and hardcoded action-log copy.
- Label key convention for owning modules: `<moduleId>.privacy.classes.<classSuffix>`:
  - `audit_logs/privacy.ts`: `labelKey: 'audit_logs.privacy.classes.action_logs'`, `retentionMinDays: 90`, `retentionRecommendedDays: 365`
  - `ai_assistant/privacy.ts`: `labelKey: 'ai_assistant.privacy.classes.conversations'`, `retentionRecommendedDays: 90` (default `minDays: 1`)
  - `sales/privacy.ts`: `labelKey: 'sales.privacy.classes.documents'` (default `minDays: 1`, `recommendedDays: null`)
  - `checkout/privacy.ts`: `labelKey: 'checkout.privacy.classes.transactions'` (default `minDays: 1`, `recommendedDays: null`)

### Tenant purge inventory (`packages/enterprise/src/modules/privacy/lib/tenantPurgeInventory.ts`, Phase 4)

- **Discovery with per-module fallback:** For each module directory discovered in `snapshotRoots`, resolve its `PrivacyModuleDeclaration` from `options.privacyDeclarations` or `getPrivacyDeclarations(getModules())` when registered; if that specific `moduleId` is absent from the registry (for example, a disabled module whose snapshot still sits on disk, or a static Jest test without a booted registry), load and validate its sibling `privacy.{js,mjs,ts,mts}` directly from that module directory. A malformed `privacy.ts` fails closed by marking the module's affected tables as `unmapped` with the validation error reason.
- **Strict ownership isolation (security invariant):** `buildTenantPurgeStaticInventory` applies a `tenantPurge` entry **only** when the named table belongs to that same module's snapshot (`def.moduleId === decl.moduleId`). A module can never classify another module's table as `global` or `retained_evidence` to bypass purge.
- **Validation of every rule kind:**
  - `parent_links` and `nullable_tenant_fallback`: every `column` must exist on the table, every `parentTable` must exist in the static graph, every `parentColumn` must exist on `parentTable`, and `parent_links` cycles fail closed (`unmapped`) unless broken by a nullable FK cycle breaker.
  - `discriminator_scope`: `discriminatorColumn` and `tenantColumn` must match `SQL_IDENT_RE` and exist on the table; `extraParentLinks` (if present) must validate identically to `parent_links`. Generates `("discriminatorColumn" = ? and "tenantColumn" = ?)` OR'd with any live `extraParentLinks` subquery (matching the exact current predicates for `enterprise_kms_scopes` and `enterprise_kms_dek_envelopes`).
- `INFRASTRUCTURE_NON_TENANT_TABLES` (`mikro_orm_migrations`, `vector_search_migrations`, PostGIS system tables) stays in `tenantPurgeInventory.ts` because those tables are PostgreSQL/framework infrastructure owned by no Mercato module.

### Module discovery & CI coverage (`packages/shared/src/modules/privacy-coverage.ts`)

- **Module directory detection:** When `requirePrivacyFile: true`, a subdirectory under `moduleRoots` counts as a module if it contains:
  - `migrations/.snapshot-open-mercato.json`, OR
  - `data/entities.{ts,js}` / `db/entities.{ts,js}`, OR
  - `index.{ts,mts,js,mjs}` containing an exported `metadata` declaration (`/\bexport\s+(?:const|let|var)\s+metadata\b/` or `export default` module metadata).
  Non-module directories (`__tests__`, `__integration__`, `core`, `widgets`, or plain helper folders with no `metadata` export and no entities/snapshots) are excluded.
- **Backward compatibility when `requirePrivacyFile` is `false` (default):** Existing discovery behavior is preserved verbatim — modules with neither snapshot tables nor `privacy.ts` are skipped.
- **Violation codes (additive on `PrivacyCoverageViolationCode`):**
  - Phase 1: `missing_privacy_declaration`, `missing_retention_policy`, `missing_retention_capability`, `invalid_retention_policy`, `unknown_retention_table`, `unknown_retention_schedule_key`, `duplicate_retention_schedule_key`.
  - Phase 4: `unknown_tenant_purge_table`.

## 📝 Data Model

No database tables, columns, or migrations are added or modified. All changes are strictly to TypeScript/Zod module declaration contracts (`privacy.ts`), static coverage checks, schedule registration discovery, and in-memory inventory resolution.

## 📝 API Contracts

### `GET /api/privacy/settings` & `PUT /api/privacy/settings` (Enterprise `privacy`)

- **Additive response field** on each entry in `classes[]` (`PrivacyRetentionSettingItem`):
  - `labelKey: string | null` (existing fields `classId`, `settingKey`, `days`, `moduleId`, `minDays`, `recommendedDays` unchanged).
- **Validation behavior:** `PUT /api/privacy/settings` returns HTTP `422` with `fieldErrors[settingKey]` whenever `days < cls.minDays` or `days > 36500`, driven purely by each class's declared `retentionMinDays`.

### OSS `packages/shared` exports (additive)

- `@open-mercato/shared/modules/privacy`: optional fields on `PrivacyDataClass` and `PrivacyModuleDeclaration`, plus Zod schemas (`privacyClassRetentionPolicySchema`, `privacyOperationalRetentionScheduleSchema`, and in Phase 4 `privacyTableTenantPurgeSchema`).
- `@open-mercato/shared/modules/privacy-coverage`: optional `requirePrivacyFile?: boolean` and `requireRetentionPolicy?: boolean` on `PrivacyCoverageOptions`, and additive `PrivacyCoverageViolationCode` union members.
- `@open-mercato/shared/lib/retention/schedule`: `registerModuleRetentionSchedules` and `registerDeclaredRetentionSchedules`.

## 📝 UI/UX

No layout or workflow changes on `/backend/privacy` (`PrivacyRetentionSettingsClient.tsx`). The form continues rendering one numeric input per registered retention class, grouped by module. Instead of looking up hardcoded `DEFAULT_CLASS_LABELS` or branching on `PRIVACY_ACTION_LOG_MIN_RETENTION_DAYS`, the client renders `item.labelKey ? t(item.labelKey, fallback) : fallback` and interpolates `item.minDays` / `item.recommendedDays` dynamically per class.

## 📝 Edge Cases & Failure Scenarios

| Scenario | Failure Mode | Expected Handling |
|---|---|---|
| Upgraded standalone app calls `checkPrivacyCoverage({ moduleRoots })` without new flags | Unexpected CI failure on tableless modules or classes lacking `retentionPolicy` | Both `requirePrivacyFile` and `requireRetentionPolicy` default to `false` with exact prior discovery rules. Monorepo and new `create-app` templates pass `true`. |
| Module declares `operationalRetention` with duplicate `key` (intra-module or cross-module) or missing `${moduleId}:` prefix | Deterministic `stableScheduleUuid(key)` collision overwrites another module's job | `validatePrivacyDeclaration` rejects missing prefix and intra-module duplicates; `collectPrivacyDeclarations` rejects cross-module duplicates; `checkPrivacyCoverage` emits `duplicate_retention_schedule_key`. |
| Module declares `retentionMinDays > retentionRecommendedDays` or sets `retentionMinDays` without `retentionSetting` | Contradictory validation vs recommendation | `privacyDataClassSchema.superRefine` rejects invalid bounds; `checkPrivacyCoverage` emits `invalid_retention_policy`. |
| `registerDeclaredRetentionSchedules` runs without `scheduler` installed | Missing DI service `schedulerService` | `registerRetentionSchedule` checks `container.hasRegistration('schedulerService')` and reports `{ registered: false, reason: 'scheduler_unavailable' }` in `unavailable`. |
| Disabled module passed in `modules` alongside narrower `enabledModuleIds` | Registering schedule for a disabled module whose worker never runs | `registerDeclaredRetentionSchedules` skips the module without calling `schedulerService.register` and records it in `skippedModules`. |
| Module disabled in `modules.ts` still has a migration snapshot on disk during tenant purge (Phase 4) | Disabled module absent from `getModules()` fails closed as `unmappedTables` | `buildTenantPurgeStaticInventory` falls back **per missing module** to loading its sibling `privacy.{js,mjs,ts,mts}` from `snapshotRoots`. |
| Rogue or misconfigured module puts another module's table in its own `tenantPurge` (Phase 4) | Foreign table silently exempted from tenant purge | `buildTenantPurgeStaticInventory` scopes each `tenantPurge` map strictly to `def.moduleId === decl.moduleId`; `checkPrivacyCoverage` fails with `unknown_tenant_purge_table`. |
| Module declares `labelKey` missing in one locale | Untranslated key or broken i18n check | `yarn i18n:check-sync` catches missing keys across all 5 locales (`en`, `de`, `es`, `ko`, `pl`), and UI passes `formatFallbackClassLabel(item)` as fallback to `useT()`. |

## 📝 Risks & Impact Review

| Risk | Severity | Affected Area | Mitigation | Residual Risk |
|---|---|---|---|---|
| Updating ~56 existing `PrivacyDataClass` entries without `retentionSetting` to add `retentionPolicy` misclassifies a class | Medium | Modules with `privacy.ts` | Cross-check every class against `apps/docs/docs/deployment/gdpr/retention.mdx` and the 19 `lib/retention.ts` files; verify `privacy-table-coverage.test.ts` passes with `MAX_BASELINE_TABLES = 0`. | Low — declarative metadata reviewed in PR diff. |
| Switching `configs.register-retention-schedules` to register external packages (`webhooks`, `onboarding`, `ai_assistant`) surprises operators expecting manual opt-in | Low | Existing installations running `0.11.0` upgrade action | Schedule registrations omit `isEnabled` (preserving admin disables), are idempotent, and only touch enabled modules; update `2026-12-14-operational-retention-schedules.md` and `retention.mdx`. | Low — matches expected behavior for new installs (`seedDefaults`). |
| Removing 13 retention-only entries from `configs/index.ts` `optionalRequires` triggers coupling check | Low | `packages/core/src/modules/configs` | Verified via `git diff origin/main...HEAD`; run `module-decoupling.test.ts` and `yarn test` after removal. | Very low. |
| Loading `privacy.ts` per missing module in `tenantPurgeInventory.ts` across Jest (`src/`) and compiled builds (`dist/`) | Medium | `packages/enterprise/src/modules/privacy` | Prefer `getPrivacyDeclarations(getModules())` per module and fall back to sibling `privacy.{js,mjs,ts,mts}` from `snapshotRoots`, verified by unit tests covering both enabled and disabled modules. | Low — reuses the proven loader pattern from `checkPrivacyCoverage`. |

## Migration & Backward Compatibility

- **Protected surfaces (`BACKWARD_COMPATIBILITY.md`):**
  - `privacy.ts` auto-discovery convention and `Module.privacy` remain unchanged (zero new root files; all additions to `PrivacyDataClass` and `PrivacyModuleDeclaration` are optional).
  - `checkPrivacyCoverage` strict checks are gated behind optional flags (`requirePrivacyFile`, `requireRetentionPolicy`, both defaulting to `false`), keeping existing callers backward compatible.
  - `GET /api/privacy/settings` adds `labelKey: string | null` additively; no existing fields are removed or narrowed.
  - `CORE_RETENTION_SCHEDULE_REGISTRARS`, `GLOBAL_PURGE_TABLES`, `EXPLICIT_PARENT_TABLE_MAP`, `RETAINED_EVIDENCE_TABLES`, and `PRIVACY_ACTION_LOG_*_RETENTION_DAYS` were introduced on PR #12643 and have never shipped to `main` (zero external consumers). `registerCoreRetentionSchedules` keeps its signature as a wrapper around `registerDeclaredRetentionSchedules`.
- **Upgrade notes:** Update `upgrade-notes/unreleased/2026-12-14-operational-retention-schedules.md` to state that `configs.register-retention-schedules` now registers operational schedules for all enabled modules (core and external packages) declaring `operationalRetention` in `privacy.ts`. No database migration is required.

## 📋 Phasing

- **Phase 1 — Retention Contract & CI Coverage Enforcement (OSS):** Additive retention schema extensions in `packages/shared/src/modules/privacy.ts`, strict enforcement in `privacy-coverage.ts`, CLI generator/facts updates, and `create-app` template/guide parity.
- **Phase 2 — Operational Retention Schedule Decentralization (OSS):** Shared `registerDeclaredRetentionSchedules` / `registerModuleRetentionSchedules`, populate `operationalRetention` and `retentionPolicy` across all module `privacy.ts` files, refactor `configs/lib/retention-schedules.ts` and `configs/index.ts`, enable strict coverage flags in tests, update docs/upgrade note.
- **Phase 3 — Enterprise Retention Metadata Decentralization:** Move `minDays`, `recommendedDays`, and `labelKey` into owning modules' `privacy.ts` + i18n; remove hardcoded class/setting checks from `retentionSettingsService.ts`, `PrivacyRetentionSettingsClient.tsx`, and `constants.ts`.
- **Phase 4 — Tenant Purge Table Exception Decentralization (Self-Contained):** Add `tenantPurge` contract/validation/facts, move table exception rules into owning modules' `privacy.ts`, refactor `tenantPurgeInventory.ts` with per-module ownership isolation and disk fallback.
- **Phase 5 — Archive Delta:** Archive the `privacy-retention-contract` Delta into `.ai/specs/capabilities/privacy-retention-contract.md`.

## 📋 Implementation Plan

### Phase 1 — Retention Contract & CI Coverage Enforcement (OSS)

1. **Extend `packages/shared/src/modules/privacy.ts` with retention contract & Zod validation:**
   - Add `PrivacyClassRetentionPolicy`, `PrivacyOperationalRetentionScheduleDeclaration`, and optional fields on `PrivacyDataClass` (`labelKey`, `retentionMinDays`, `retentionRecommendedDays`, `retentionPolicy`) and `PrivacyModuleDeclaration` (`operationalRetention`).
   - Enforce all validation invariants in `validatePrivacyDeclaration` and `collectPrivacyDeclarations` (`${moduleId}:` schedule key prefix, intra- and cross-module key uniqueness, `retentionMinDays`/`retentionRecommendedDays` bounds, `retentionSetting` ↔ `'retention'` capability & `retentionPolicy` consistency, operational `scheduleKeys` / `reason` requirement).
   - Add unit tests in `packages/shared/src/modules/__tests__/privacy-coverage.test.ts` (or `privacy.test.ts`).

2. **Upgrade `packages/shared/src/modules/privacy-coverage.ts`:**
   - Add `requirePrivacyFile` and `requireRetentionPolicy` options (default `false`), module directory detection (`metadata` export in `index.*`, entities, or snapshot; excluding non-module helper folders), and violation codes (`missing_privacy_declaration`, `missing_retention_policy`, `missing_retention_capability`, `invalid_retention_policy`, `unknown_retention_table`, `unknown_retention_schedule_key`, `duplicate_retention_schedule_key`).
   - Add fixture tests covering both default (`false`) backward compatibility and strict (`true`) enforcement in `packages/shared/src/modules/__tests__/privacy-coverage.test.ts`.

3. **Update CLI generators, module facts, and standalone scaffolding:**
   - Update `warnIfAppModuleMissingPrivacyDeclaration` in `packages/cli/src/lib/generators/module-registry.ts` to warn on any `@app` module missing `privacy.ts` (even without tables yet) and update `silent-convention-warnings.test.ts`.
   - Update `extractPrivacyFacts` in `packages/cli/src/lib/generators/module-facts.ts` to surface `labelKey`, `retentionMinDays`, `retentionRecommendedDays`, `retentionPolicy`, and `operationalRetention`, and update `module-facts.privacy.test.ts`.
   - Update `packages/create-app/agentic/guides/privacy.md` and `packages/create-app/template/src/modules/example/privacy.ts`, run `yarn template:sync:fix`, and verify `agentic-setup.privacy-parity.test.ts` and `privacy-scaffold-acceptance.test.ts`.

### Phase 2 — Operational Retention Schedule Decentralization (OSS)

4. **Characterize existing schedule registration behavior:**
   - Run `packages/core/src/modules/configs/upgrades/__tests__/registerRetentionSchedules.test.ts` green on unchanged code to freeze all 17 core schedule keys, deterministic UUIDs, target queues/payloads, disabled-module skipping, transaction forwarding, and `isEnabled` omission.

5. **Add generic schedule registration helpers in `packages/shared/src/lib/retention/schedule.ts`:**
   - Implement `registerModuleRetentionSchedules` and `registerDeclaredRetentionSchedules` with `{ registered, skippedModules, unavailable }` summary and `enabledModuleIds` filtering.
   - Add unit tests in `packages/shared/src/lib/retention/__tests__/schedule.test.ts`.

6. **Populate `operationalRetention` and `retentionPolicy` across all module `privacy.ts` files:**
   - Add `operationalRetention` declarations to all 19 modules with `lib/retention.ts` (`auth`, `messages`, `customer_accounts`, `integrations`, `query_index`, `push_notifications`, `progress`, `data_sync`, `sync_excel`, `business_rules`, `communication_channels`, `payment_gateways`, `inbox_ops`, `notifications`, `attachments`, `forms`, `webhooks`, `onboarding`, `ai_assistant`) and have each module's `register<Module>RetentionSchedule` delegate to `registerModuleRetentionSchedules` reading its own `privacy.ts`.
   - Add explicit `retentionPolicy` to every remaining `PrivacyDataClass` without `retentionSetting` across all modules (~56 classes).
   - Run `yarn generate` and `yarn build:packages`.

7. **Refactor `configs/lib/retention-schedules.ts`, `configs/index.ts`, and enable strict coverage gates:**
   - Replace `CORE_RETENTION_SCHEDULE_REGISTRARS` in `packages/core/src/modules/configs/lib/retention-schedules.ts` with delegation to `registerDeclaredRetentionSchedules`.
   - Remove the 13 retention-only `optionalRequires` entries from `packages/core/src/modules/configs/index.ts` and their unused `configs.optionalRequires.*` strings from `packages/core/src/modules/configs/i18n/{en,de,es,ko,pl}.json`.
   - Enable `requirePrivacyFile: true` and `requireRetentionPolicy: true` in `packages/core/src/__tests__/privacy-table-coverage.test.ts`, `apps/mercato/src/__tests__/privacy-coverage.test.ts`, and `packages/create-app/template/src/__tests__/privacy-coverage.test.ts` (run `yarn template:sync:fix`).
   - Update `registerRetentionSchedules.test.ts` to assert dynamic discovery across both core and external-package modules (`webhooks`, `onboarding`, `ai_assistant`), and update `packages/core/src/modules/configs/README.md`, `apps/docs/docs/deployment/gdpr/retention.mdx`, and `upgrade-notes/unreleased/2026-12-14-operational-retention-schedules.md`.
   - Run `yarn test` (including `privacy-table-coverage.test.ts`, `module-decoupling.test.ts`, `registerRetentionSchedules.test.ts`) and `yarn i18n:check-sync`.

### Phase 3 — Enterprise Retention Metadata Decentralization

8. **Characterize existing Enterprise retention settings and UI behavior:**
   - Run `packages/enterprise/src/modules/privacy/__tests__/retention-settings.test.ts` and `packages/enterprise/src/modules/privacy/__tests__/retention-settings-ui.test.tsx` green on unchanged code.

9. **Move per-class retention bounds and labels to owning modules:**
   - Add `labelKey`, `retentionMinDays`, and `retentionRecommendedDays` to `audit_logs/privacy.ts` (`90`, `365`), `ai_assistant/privacy.ts` (default min `1`, recommended `90`), `sales/privacy.ts` (default min `1`, recommended `null`), and `checkout/privacy.ts` (default min `1`, recommended `null`), with localized labels in each owning module's `i18n/{en,de,es,ko,pl}.json`.
   - Refactor `packages/enterprise/src/modules/privacy/lib/retentionSettingsService.ts` to read `minDays`, `recommendedDays`, and `labelKey` from `PrivacyDataClass`, remove `ACTION_LOG_CLASS_IDS`/`ACTION_LOG_SETTING_KEYS`/hardcoded resolvers, and remove unused hardcoded day constants from `packages/enterprise/src/modules/privacy/lib/constants.ts`.
   - Refactor `packages/enterprise/src/modules/privacy/backend/components/PrivacyRetentionSettingsClient.tsx` to translate `item.labelKey` (with humanized fallback) and interpolate `item.minDays`/`item.recommendedDays`, removing `DEFAULT_CLASS_LABELS` and hardcoded action-log copy.
   - Update `retention-settings.test.ts` and `retention-settings-ui.test.tsx` to verify arbitrary module-declared floors/recommendations/labels without edits in `enterprise/privacy`. Run `yarn i18n:check-sync` and `yarn test`.

### Phase 4 — Tenant Purge Table Exception Decentralization (Self-Contained)

10. **Characterize existing tenant purge inventory behavior:**
    - Run `packages/enterprise/src/modules/privacy/__tests__/tenant-purge-inventory.test.ts` and `tenant-purge-service.test.ts` green on unchanged code.

11. **Add `tenantPurge` contract, coverage validation, and facts extraction:**
    - Add `PrivacyTenantPurgeParentLink`, `PrivacyTableTenantPurgeDeclaration`, and `tenantPurge?` to `packages/shared/src/modules/privacy.ts` (with `SQL_IDENT_RE` and non-empty link validation), `unknown_tenant_purge_table` to `privacy-coverage.ts`, and `tenantPurge` extraction to `module-facts.ts`.
    - Add unit tests in `privacy-coverage.test.ts` and `module-facts.privacy.test.ts`.

12. **Move `tenantPurge` table rules into owning modules' `privacy.ts` and refactor `tenantPurgeInventory.ts`:**
    - Add `tenantPurge` entries to the owning modules' `privacy.ts` files:
      - `global`: `auth` (`app_initializations`), `feature_toggles` (`feature_toggles`), `example` (`example_items`), `query_index` (`search_token_entity_types`, `search_token_fields`), `backups` (`backup_runs`), `encryption_keys` (`enterprise_kms_bindings`, `enterprise_kms_maintenance_checkpoints`), `agent_orchestrator` (`agent_pricing_discrepancies`), `onboarding` (`onboarding_existing_account_notices`), `scheduler` (`scheduler_trigger_heartbeats`).
      - `retained_evidence`: `privacy` (`privacy_governance_operations`, `privacy_governance_plans`).
      - `parent_links`: `messages` (`message_access_tokens`, `message_objects`, `message_recipients`), `data_exit` (`data_exit_part_files`, `data_exit_parts`, `data_exit_run_items`).
      - `nullable_tenant_fallback`: `sso` (`sso_identities`, `sso_role_grants`, `sso_user_deactivations`, `scim_provisioning_log`).
      - `discriminator_scope`: `encryption_keys` (`enterprise_kms_scopes`, `enterprise_kms_dek_envelopes` with `extraParentLinks: [{ column: 'scope_id', parentTable: 'enterprise_kms_scopes', parentColumn: 'id' }]`).
    - Refactor `packages/enterprise/src/modules/privacy/lib/tenantPurgeInventory.ts` to resolve `tenantPurge` from module `privacy.ts` declarations (per-module registry lookup + sibling disk fallback, strict `def.moduleId === decl.moduleId` ownership check, full column/parent/cycle validation, generic `discriminator_scope` SQL builder) and delete `GLOBAL_PURGE_TABLES`, `EXPLICIT_PARENT_TABLE_MAP`, `NULLABLE_TENANT_PARENT_FALLBACKS`, `RETAINED_EVIDENCE_TABLES`, and hardcoded `enterprise_kms_*` branches.
    - Update `tenant-purge-inventory.test.ts` with tests proving: (a) a fixture module declaring `tenantPurge` resolves without touching `tenantPurgeInventory.ts`, (b) a module naming another module's table in `tenantPurge` cannot bypass purge, and (c) a disabled module absent from `getModules()` still resolves via sibling disk fallback.
    - Run `yarn generate`, `yarn build:packages`, `yarn typecheck`, `yarn test`, and `yarn build:app`.

### Phase 5 — Archive Delta

13. **Archived the Delta into the [living capability](../capabilities/privacy-retention-contract.md).**
    - Phases 1–4 were merged with focused unit validation and Enterprise typecheck passing. The archive preserves all Delta requirements, scenarios, source references, and characterization test traces. Deployment QA remains unverified.

## Final Compliance Report — 2026-12-17

| Rule source | Rule | Status | Notes |
|---|---|---|---|
| `AGENTS.md` | No direct ORM relationships or cross-module table reads | Compliant | Removes remaining cross-module imports in `configs` and hardcoded table lists in `enterprise/privacy`. |
| `AGENTS.md` | Run `yarn generate` after auto-discovery changes | Compliant | No new convention file added; `yarn generate` refreshes `Module.privacy` and `module-facts`. |
| `AGENTS.md` | Mirror template changes (`yarn template:sync:fix`) | Compliant | Phase 1 and Phase 2 explicitly sync `create-app/template` and verify parity tests. |
| `BACKWARD_COMPATIBILITY.md` | Additive-only optional fields on stable types & APIs | Compliant | All additions to `PrivacyDataClass`, `PrivacyModuleDeclaration`, `PrivacyCoverageOptions`, and `/api/privacy/settings` are optional/additive; default `checkPrivacyCoverage` behavior is unchanged. |
| `.ai/specs/AGENTS.md` | OSS vs Enterprise separation | Compliant | OSS contract and coverage guard stay 100% OSS-inert; Enterprise consumes the OSS contract. |

## Changelog

### 2026-12-17

- Initial specification authored for PR #12643 follow-up (Option B decentralization of operational retention schedules, Enterprise retention metadata, tenant-purge table rules, and strict CI privacy/retention coverage), refined after independent scope-cohesion and contract review.
- Completed Phase 5 by archiving the Delta in the living capability and recording implemented search dictionary ownership and fail-closed partition and inheritance handling.
