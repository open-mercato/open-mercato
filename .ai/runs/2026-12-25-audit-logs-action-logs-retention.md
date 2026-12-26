# Execution Plan: OSS installation retention for `audit_logs.action_logs`

**Engine:** `om-auto-create-pr` (steps: 10, `--loop`: no)
**Branch:** `feat/audit-logs-action-logs-retention`
**Base branch:** `main`
**Source doc:** `.ai/specs/GDPR/2026-11-16-operational-retention-pruners.md`, `.ai/specs/GDPR/2026-12-17-privacy-retention-decentralization.md`, `.ai/specs/capabilities/privacy-retention-contract.md`

## Goal

Add installation-wide OSS operational retention for `audit_logs.action_logs` controlled by `OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS` (default `365` days, `0` disables, any positive integer `>= 1` allowed) with zero OSS → Enterprise coupling, plus coherent 3-state inheritance and per-tenant opt-off (`null` = inherit, `0` = keep indefinitely, `>= 90` = custom tenant window) in Enterprise `/backend/privacy`.

## Scope

- **Shared privacy contract & CLI facts (`packages/shared`, `packages/cli`):**
  - Additive optional `retentionInstallationDefault?: { envVar: string; defaultDays: number }` on `PrivacyDataClass` (`packages/shared/src/modules/privacy.ts`), validated by Zod only when `retentionSetting` is present; surfaced in `privacy-coverage.ts` and `module-facts.ts`.
- **OSS `audit_logs` (`packages/core/src/modules/audit_logs`):**
  - `privacy.ts`: declare `operationalRetention` (`audit_logs:retention-prune` on `['action_logs']`, `envVars: ['OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS']`) and `retentionInstallationDefault: { envVar: 'OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS', defaultDays: 365 }` on `audit_logs.action_logs`.
  - `services/actionLogService.ts`: keep `pruneExpiredActionLogs` fail-closed contract intact; add `pruneExpiredTenantlessActionLogs` for `tenant_id IS NULL` rows with identical DSR/undo protections and fail-closed encrypted-envelope handling.
  - `lib/retention.ts` & `workers/retention-prune.ts`: `RETENTION_PRUNE_QUEUE` worker with batching, time budget, continuation queue, `readRetentionDays('OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS', 365)`, tenant discovery from `action_logs` (no cross-module `tenants` query), tenant-only `moduleConfigService` override check (`value === 0` or `value > 0` skipped; missing/`null` inherited), plus tenantless row pruning.
  - `setup.ts`: register schedule in `seedDefaults`.
  - `di.ts` + `packages/enterprise/src/modules/database_usage/i18n/{en,de,es,ko,pl}.json`: report `active` (`scheduled_worker`, effective days) when `> 0` and `disabled` (`none`) when `0` for `audit_logs.ActionLog`.
- **Enterprise `privacy` (`packages/enterprise/src/modules/privacy`):**
  - `lib/retentionSettingsService.ts` & `lib/apiSchemas.ts`: compute `installationDefaultDays` declaratively via `readRetentionDays` from `retentionInstallationDefault`, round-trip `0` as explicit per-tenant opt-off (`days: 0`), accept `null | 0 | [minDays..36500]`, reject `< 0`, `1..minDays-1`, `> 36500` with HTTP `422`.
  - `backend/components/PrivacyRetentionSettingsClient.tsx` & `i18n/{en,de,es,ko,pl}.json`: 3-state placeholder, field hint, validation, and installation-default-aware header notices when `installationDefaultDays > 0`; unchanged copy when `installationDefaultDays === null`.
- **Tests, env templates, docs, specs, upgrade note:**
  - Unit tests across `shared`, `cli`, `audit_logs`, `configs`, `database_usage`, `privacy`.
  - Integration tests: new `TC-AUDIT-LOGS-RET-001.spec.ts` + updated `TC-PRIVACY-009.spec.ts` and `TC-PRIVACY-010.spec.ts`.
  - `apps/mercato/.env.example` + `yarn template:sync:fix`, `apps/docs/docs/deployment/gdpr/retention.mdx`, updated GDPR specs/capability doc, and `upgrade-notes/unreleased/` fragment.

## Non-goals

- No new CLI command `mercato audit_logs prune`.
- No changes to `access_logs` retention (`7d` core / `8h` non-core).
- No async sinks, SIEM export, or pluggable storage drivers.
- No lowering of `retentionMinDays: 90` for positive values in Enterprise UI/API.

## Risks

- **Existing tests expecting `0` → `422`:** `retention-settings.test.ts`, `TC-PRIVACY-009`, and `TC-PRIVACY-010` previously treated `0` as below floor; updating them to verify `0` as explicit opt-off while keeping `1..89` and negatives rejected preserves the 90-day floor invariant.
- **No false default inheritance on `ai_assistant.conversations`:** Declaring `retentionInstallationDefault` explicitly on `PrivacyDataClass` avoids conflating `operationalRetention` table overlap with configurable class defaults.
- **Retroactive pruning on upgrade:** Documented clearly in `upgrade-notes/unreleased/` with both global (`=0`) and per-tenant (`/backend/privacy` `0`) opt-out paths.

## Implementation Plan

### Phase 1: Shared privacy retention contract & CLI facts
- **1.1** Extend `PrivacyDataClass` (`packages/shared/src/modules/privacy.ts`) with `retentionInstallationDefault`, update `privacy-coverage.ts` and `packages/cli/src/lib/generators/module-facts.ts`, and add unit tests.

### Phase 2: OSS `audit_logs` retention pruner, schedule & `database_usage` provider
- **2.1** Add `ActionLogService.pruneExpiredTenantlessActionLogs`, `audit_logs/lib/retention.ts`, and `audit_logs/workers/retention-prune.ts`.
- **2.2** Wire `audit_logs/privacy.ts`, `audit_logs/setup.ts`, `audit_logs/di.ts`, and `database_usage` i18n locales.
- **2.3** Add OSS retention unit tests and update `data-exit.test.ts`, `registerRetentionSchedules.test.ts`, and `retentionResolver.test.ts`.

### Phase 3: Enterprise `/backend/privacy` inheritance & per-tenant opt-off
- **3.1** Update `retentionSettingsService.ts` and `apiSchemas.ts` for `installationDefaultDays` and `0` opt-off.
- **3.2** Update `PrivacyRetentionSettingsClient.tsx` and all 5 `privacy/i18n/*.json` locales.
- **3.3** Update and expand `retention-settings.test.ts`, `retention-runner.test.ts`, and `retention-settings-ui.test.tsx`.

### Phase 4: Integration tests, env templates, docs, specs & upgrade note
- **4.1** Add `TC-AUDIT-LOGS-RET-001.spec.ts` and update `TC-PRIVACY-009.spec.ts` and `TC-PRIVACY-010.spec.ts`.
- **4.2** Update `.env.example` + `yarn template:sync:fix`, `retention.mdx`, GDPR specs/capability doc, and `upgrade-notes/unreleased/`.

### Phase 5: Full validation gate, UI QA, code review & PR completion
- **5.1** Run full validation gate, browser UI QA on `/backend/privacy` with screenshots, `om-auto-review-pr --autofix`, finalize PR labels/comments, and mark ready.

## Progress

PR: #14352

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared privacy retention contract & CLI facts

- [x] 1.1 Extend `PrivacyDataClass` with `retentionInstallationDefault`, update `privacy-coverage.ts` and `module-facts.ts`, and add unit tests — aeb4cfaeb01

### Phase 2: OSS `audit_logs` retention pruner, schedule & `database_usage` provider

- [x] 2.1 Add `pruneExpiredTenantlessActionLogs`, `audit_logs/lib/retention.ts`, and `audit_logs/workers/retention-prune.ts` — eb6240454f1
- [x] 2.2 Wire `audit_logs/privacy.ts`, `setup.ts`, `di.ts`, and `database_usage` i18n locales — 9d2879f270c
- [x] 2.3 Add OSS retention unit tests and update `data-exit.test.ts`, `registerRetentionSchedules.test.ts`, and `retentionResolver.test.ts` — fbd07657d3e

### Phase 3: Enterprise `/backend/privacy` inheritance & per-tenant opt-off

- [x] 3.1 Update `retentionSettingsService.ts` and `apiSchemas.ts` for `installationDefaultDays` and `0` opt-off — 6940dc8de3d
- [x] 3.2 Update `PrivacyRetentionSettingsClient.tsx` and all 5 `privacy/i18n/*.json` locales — ae500bb8420
- [x] 3.3 Update and expand `retention-settings.test.ts`, `retention-runner.test.ts`, and `retention-settings-ui.test.tsx` — 7d486484669

### Phase 4: Integration tests, env templates, docs, specs & upgrade note

- [x] 4.1 Add `TC-AUDIT-LOGS-RET-001.spec.ts` and update `TC-PRIVACY-009.spec.ts` and `TC-PRIVACY-010.spec.ts` — 0b24619524
- [x] 4.2 Update `.env.example`, sync template, update `retention.mdx`, GDPR specs/capability doc, and add upgrade note — a88b77f0aa

### Phase 5: Full validation gate, UI QA, code review & PR completion

- [x] 5.1 Run full validation gate, UI QA on `/backend/privacy`, `om-auto-review-pr --autofix`, and finalize PR — 0ac82cd143
- [x] Post-QA fix: advance past zero-progress targets in retention prune loop — 5ed8f1478a
- [x] Post-QA fix: expect preview `days: null` for `0` opt-off in `TC-PRIVACY-010` — 43b6ddaad1
- [x] Post-review fix: budget guard, fail-closed override parsing, tenantless error isolation, integration meta, upgrade note clarity — 0ac82cd143
