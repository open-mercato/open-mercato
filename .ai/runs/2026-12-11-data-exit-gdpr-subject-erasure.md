# Execution Plan: GDPR Subject Anonymization & Permanent Hard Deletion (Wave 1 — Phases 1–2)

- **Source doc:** `.ai/specs/enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md`
- **Spec PR:** #11961 (merged)
- **Refs:** #11961, #8593, #11885
- **Branch:** `feat/data-exit-gdpr-subject-erasure`
- **Base branch:** `main`
- **Engine:** `om-auto-create-pr` (steps: 15, --loop: no)

## Goal

Deliver the end-to-end Wave 1 vertical slice (Phases 1–2 of the spec) for GDPR Art. 17 Subject Anonymization and Permanent Hard Deletion through Enterprise `data_exit` over strictly per-module `privacy.ts` + DI `PrivacyHandler` drivers (`dependant`, `root`, and `post_erase`), including the audit snapshot redaction prerequisite (`stripped_at` + `stripForResources`), CRM/identity root drivers, all five `post_erase` infrastructure drivers, Enterprise runner/APIs/CLI/UI workspace, self-contained integration tests (`TC-DXERASURE-001`–`010`), Delta archive, and live browser QA with screenshots.

## Scope

- **In scope (Wave 1 — Phases 1–2 per spec Delivery decision):**
  - Characterization tests for `data_exit` expiry sweeps (`sweeps.test.ts`) and module decoupling (`module-decoupling.test.ts`) before modifying behavior.
  - Additive OSS contract extensions in `@open-mercato/shared/modules/privacy.ts` and `privacy-coverage.ts`.
  - Audit snapshot redaction prerequisite in `audit_logs` (`action_logs.stripped_at`, undo/redo refusal + HTTP 410, `stripForResources`, `audit_logs/privacy.ts` + `auditLogsPrivacyHandler`).
  - Per-module `post_erase` drivers owned by `entities`, `attachments`, `audit_logs`, `query_index`, and `search`.
  - Per-module `root` drivers owned by `customers`, `auth`, and `customer_accounts` (including additive `anonymized_at` columns & migrations).
  - Enterprise `data_exit` erasure schema & migration, ACL features, events, encryption map updates, operation-specific registry, three-stage dry-run planner + 15m `planHash`, durable executor + receipts + retry + two-person approval + minimized Erasure Certificate, `dataExitPrivacyHandler` (`dependant` prior export ZIP purge), expiry sweep updates, scoped `dataExitSubjectService`, HTTP endpoints, CLI `subject-erase` / `subject-export`, extended `/backend/config/data-exit/subject` and `/backend/config/data-exit/[id]` workspace with modular components + 5 locales, and `TC-DXERASURE-001`–`010`.
  - Delta archive under `.ai/specs/capabilities/data-exit-subject-erasure.md` and `.ai/specs/capabilities/data-exit-run.md`.
- **Non-goals (deferred to Wave 2+ PRs per spec Delivery decision):**
  - Phase 3 all-module rollout across the remaining ~45 OSS/Enterprise modules (`privacy-coverage-baseline.json` entries outside `audit_logs` / `search`).
  - Phase 4 `packages/create-app` standalone scaffold, `module-facts.ts`, and program closure gate (`TC-PRIVACY-013/014/016`), which depend on Phase 3's empty baseline.
  - Scheduled retention (`pruneExpired` runner) and whole-tenant purge (owned by Enterprise `privacy`).

## Implementation Plan

### Phase 1: Characterization & Shared Privacy Contract
- **1.1 Characterize existing `data_exit` sweeps and module decoupling** — Freeze existing `data_exit:expire` sweep behavior and disabled-module inertness in `sweeps.test.ts` and `module-decoupling.test.ts` per Delta `Frozen by:` paths before changing behavior.
- **1.2 Extend `@open-mercato/shared` privacy contract and coverage checks** — Add additive erasure types (`PrivacyErasePhase`, `PrivacyEraseMode`, `PrivacyHardDeletePolicy`, `PrivacyEraseBlockerReason`, `PrivacyEraseBlocker`, `PrivacyEraseTableBreakdown`, `PrivacyErasePending`, `PrivacyErasureRecordRef`, `PrivacyEraseOptions`, `PrivacyPostEraseContext`, `PrivacyErasureHandler`, `PrivacyPostEraseHandler`, `resolveEffectiveEraseMode`), Zod validation, and `privacy-coverage.ts` support for derived-store-only `post_erase` classes.

### Phase 2: Audit Prerequisite & `post_erase` Module Drivers
- **2.1 Implement `audit_logs` `stripped_at`, `stripForResources`, and `post_erase` driver** — Add `action_logs.stripped_at` column + migration/snapshot, undo/redo refusal (`strippedAt: null`, HTTP 410 `audit_logs.history_stripped`, list field + UI label), `actionLogService.stripForResources`, and `audit_logs/privacy.ts` + `auditLogsPrivacyHandler` (`post_erase`, order 30, plus `pruneExpired`).
- **2.2 Implement `entities` and `attachments` `post_erase` drivers** — Add `entitiesPrivacyService.deleteValues` + `entitiesPrivacyHandler.postErase` (order 10) and `attachmentService.deleteByIds` + `attachmentsPrivacyHandler.postErase` (order 20) with shared-file protection and pending retry support.
- **2.3 Implement `query_index` and `search` `post_erase` drivers** — Add `queryIndexPrivacyHandler.postErase` (order 40) and `search/privacy.ts` + `searchPrivacyHandler.postErase` (order 50) deleting all `touchedRefs` and rebuilding only `anonymizedRefs` (with failing refs returned in `pending`).

### Phase 3: Root Module Drivers (`customers`, `auth`, `customer_accounts`)
- **3.1 Implement `customers` `anonymized_at` and `customersPrivacyHandler.eraseSubject`** — Add `customer_entities.anonymized_at` + migration/snapshot, in-place anonymization and strict/fallback hard deletion, shared deal protection, soft-deleted coverage, and own cache invalidation.
- **3.2 Implement `auth` and `customer_accounts` `anonymized_at`, `lockSubject`, and `eraseSubject`** — Add `users.anonymized_at` and `customer_users.anonymized_at` + migrations/snapshots, `authPrivacyHandler` (`lockSubject` + `eraseSubject` with `enforceProtectedRoleFloor`, non-human principal block, `user_consents` scrub + `integrity_hash` recompute) and `customerAccountsPrivacyHandler` (`lockSubject` + `customerUserService.anonymize` / `hardDelete`).

### Phase 4: Enterprise `data_exit` Schema, Erasure Engine & Worker
- **4.1 Extend `data_exit` entities, migrations, ACL, events, encryption, and constants** — Add erasure columns & partial indexes on `data_exit_runs`, `erasure_checkpoint` on runs/items, migration + snapshot, `subject_anonymize` / `subject_delete` / `subject_erasure_approve` ACL features, `data_exit.subject_erasure.*` events, and encryption map updates.
- **4.2 Implement operation-specific registry, three-stage erasure planner, and `dataExitPrivacyHandler`** — Extend `subjectRegistry.ts` for phases/capabilities/coverage, build `subjectErasurePlanner.ts` (dry-run preview, 15m HMAC-signed `planHash`, confirmation phrase), and add `dataExitPrivacyHandler.eraseSubject` (`dependant` prior subject export ZIP purge + identifier scrub).
- **4.3 Implement durable `subjectErasureExecutor`, worker wiring, and extended expiry sweeps** — Build `subjectErasureExecutor.ts` (pre-flight recheck, `lockSubject` → `dependant` → `root` with selective escalation → `post_erase`, receipts/checkpoints, retry, terminal identifier scrub, minimized Erasure Certificate + SHA-256), wire `runWorker.ts`/`runStore.ts`/`runService.ts`, and extend `sweeps.ts`/`sweepService.ts` (72h approval expiry, 30d abandoned incomplete scrub, 90d report expiry).

### Phase 5: Enterprise `data_exit` Scoped Service, HTTP APIs & CLI
- **5.1 Implement `dataExitSubjectService` and all erasure HTTP endpoints** — Register `dataExitSubjectService` in `di.ts`, update `/options`, `/subjects/resolve`, `/runs`, `/runs/[id]`, and add `/subjects/erasure/preview`, `/subjects/erasure`, `/subjects/erasure/batch/preview`, `/subjects/erasure/batch`, `/runs/[id]/approval-preview`, `/runs/[id]/approve`, `/runs/[id]/reject`, `/runs/[id]/retry`, and `/runs/[id]/certificate` with OpenAPI and mutation guards.
- **5.2 Extend `data_exit` CLI with `subject-erase` and `subject-export`** — Add `mercato data_exit subject-erase` (preview, apply, batch `--subjects-file`, approval-preview/approve/reject, retry, certificate) and `mercato data_exit subject-export` with exit codes 0/1/2.

### Phase 6: Enterprise `data_exit` UI Workspace, i18n, Integration Tests & Delta Archive
- **6.1 Build erasure UI workspace, detail/certificate views, and 5-locale translations** — Create `SubjectErasurePreviewPanel.tsx`, `SubjectErasureConfirmDialog.tsx`, `ErasureCertificateView.tsx`, extend `/backend/config/data-exit/subject` and `/backend/config/data-exit/[id]`, and sync `en`/`de`/`es`/`ko`/`pl` translations.
- **6.2 Add `TC-DXERASURE-001`–`010` integration tests and update privacy coverage baseline** — Ship self-contained integration coverage for all API & UI erasure flows and remove newly covered `audit_logs` tables from `privacy-coverage-baseline.json`.
- **6.3 Archive spec Delta into living capability specs** — Write `.ai/specs/capabilities/data-exit-subject-erasure.md` and update `.ai/specs/capabilities/data-exit-run.md` (`docs(spec): archive delta of data-exit-gdpr-subject-erasure`).

## Risks

- **Module decoupling:** `data_exit` must have zero peer-module service imports; all cleanup runs strictly through `Module.privacy` and DI keys.
- **Irreversible writes & audit history:** Owner erasure paths must skip reversible undo snapshots while `auditLogsPrivacyHandler.postErase` strips pre-existing `action_logs` snapshots.
- **Existing export regressions:** All existing `scope` and `subject` export tests and routes must remain 100% green and backward-compatible.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Characterization & Shared Privacy Contract

- [x] 1.1 Characterize existing `data_exit` sweeps and module decoupling — 4aa775b865
- [x] 1.2 Extend `@open-mercato/shared` privacy contract and coverage checks — fa4e5035e1

### Phase 2: Audit Prerequisite & `post_erase` Module Drivers

- [x] 2.1 Implement `audit_logs` `stripped_at`, `stripForResources`, and `post_erase` driver — 3ee3c52040
- [x] 2.2 Implement `entities` and `attachments` `post_erase` drivers — a375326ef2
- [x] 2.3 Implement `query_index` and `search` `post_erase` drivers — cc7be1017e

### Phase 3: Root Module Drivers (`customers`, `auth`, `customer_accounts`)

- [x] 3.1 Implement `customers` `anonymized_at` and `customersPrivacyHandler.eraseSubject` — f804625d01
- [x] 3.2 Implement `auth` and `customer_accounts` `anonymized_at`, `lockSubject`, and `eraseSubject` — 4e8ad9c1fc

### Phase 4: Enterprise `data_exit` Schema, Erasure Engine & Worker

- [x] 4.1 Extend `data_exit` entities, migrations, ACL, events, encryption, and constants — 60e69e6862
- [x] 4.2 Implement operation-specific registry, three-stage erasure planner, and `dataExitPrivacyHandler` — cfc0a2d21a
- [x] 4.3 Implement durable `subjectErasureExecutor`, worker wiring, and extended expiry sweeps — 9dcc002ed3

### Phase 5: Enterprise `data_exit` Scoped Service, HTTP APIs & CLI

- [x] 5.1 Implement `dataExitSubjectService` and all erasure HTTP endpoints — a4955344d9
- [x] 5.2 Extend `data_exit` CLI with `subject-erase` and `subject-export` — 57356505d0

### Phase 6: Enterprise `data_exit` UI Workspace, i18n, Integration Tests & Delta Archive

- [x] 6.1 Build erasure UI workspace, detail/certificate views, and 5-locale translations — 723a85d744
- [x] 6.2 Add `TC-DXERASURE-001`–`010` integration tests and update privacy coverage baseline — 2b807cb7cc
- [x] 6.3 Archive spec Delta into living capability specs — ff6f3e2285

PR: #12304
