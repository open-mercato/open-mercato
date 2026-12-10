# Execution Plan — Pluggable Backup Storage Providers (UI & CLI)

- **Spec**: `.ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md` (merged on `origin/main` via PR `#11945`)
- **Prerequisite PR**: `#11884` (`feat/admin-panel-backups`)
- **Branch**: `feat/pluggable-backup-storage-providers` (stacked on `origin/feat/admin-panel-backups` + merged `origin/main`)
- **Validation Runner**: Local host (no compose `app` container running)

## Completed Steps

- [x] **Step 1.2 & 1.3 & 3.x & 4.x — OSS Contract, Private Enterprise Kit & 4 Driver Packages**:
  - `@open-mercato/shared/lib/backups/storage-driver` (primitive-only Contract v1, zero Enterprise imports, secret scrubbing with sanitized `cause`).
  - `@open-mercato/enterprise-backup-storage-kit` (`private: true`, conformance suite, SigV4 streaming client, custody checks, `pipeline`-based bounded file writer).
  - `@open-mercato/enterprise-backup-storage-cloudflare-r2`, `@open-mercato/enterprise-backup-storage-gcs`, `@open-mercato/enterprise-backup-storage-azure-blob`, `@open-mercato/enterprise-backup-storage-ssh` (all `private: true`, passing unit + conformance suites).
- [x] **Step 1.4 — CLI Generator, `dynamicLoader`, and Template Sync**:
  - Added `generateBackupStorageProviders`, watch-plan/runner/structure wiring, `loadBackupStorageProviderManifestFromAppRoot` (wired into `bootstrapFromAppRoot`), `apps/mercato/src/providers/backup-storage.ts` ↔ `packages/create-app/template/src/providers/backup-storage.ts`, and `bootstrap-common.ts` + `.env.example` parity.
- [x] **Step 1.5 — Enterprise Backups Host, Workers, Migration & Status API**:
  - Added `storageHost.ts`, nullable `backup_runs.storage_provider_id` migration + snapshot, generalized `mode: 'local' | 'remote'` across `runService`, `verifyService`, `deletionService`, `archiveLock`, `api/status`, and `api/runs` (including foreign-target freshness exclusion & fingerprint gating).
- [x] **Step 2 — Standalone `mercato-backup` CLI Remote Orchestration**:
  - Implemented `cliRemote.ts` (strictly static `configure` with zero `import()`, 3-flag rights gate, `createRequire(import.meta.url)` anchored closed table, package & entrypoint custody checks) and remote `preflight` / `create` (+ upload-only resume) / `status` / `verify` / `restore` / `exercise` in `lib/engine/cli/main.ts`.
- [x] **Live Docker OpenSSH E2E & Reusable QA Scripts**:
  - Added `packages/enterprise-backup-storage-ssh/scripts/{Dockerfile.openssh-qa,run-ssh-docker-qa.sh,ssh-roundtrip-qa.mts,README.md}` and verified live against Docker OpenSSH (host-key mismatch refusal, `posix-rename@openssh.com` probe, full encrypted `create → status → verify → preflight → restore`, atomic cleanup).
- [x] **Step 5 — Admin UI, 5-Locale i18n, Integration Tests, Docs & Delta Archive**:
  - Updated `BackupKpiRow`, `BackupDestinationCard`, `BackupsPageClient`, `BackupHistoryTable`, `types.ts`, 5 locales (`en`/`pl`/`de`/`es`/`ko`), `TC-BACKUPS-PROVIDERS-001.spec.ts`, `apps/docs/docs/deployment/enterprise-backup-recovery.mdx`, extended-spec changelogs, and `.ai/specs/enterprise/capabilities/backup-storage-providers.md`.
- [x] **Full Validation Gate & Adversarial Code/Security Review**:
  - `yarn build:packages`, `yarn generate`, `yarn template:sync`, `yarn logger:check-console`, `yarn check:dep-versions`, `yarn check:module-coupling`, `yarn i18n:check-sync`, `yarn i18n:check-values`, `yarn typecheck` (77 packages), `yarn build:app`, all unit & conformance suites, and live Docker OpenSSH E2E passed. Addressed all 17 adversarial review findings.
