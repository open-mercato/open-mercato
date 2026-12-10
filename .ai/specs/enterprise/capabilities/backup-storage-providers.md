# Capability: backup-storage-providers

Source spec: `.ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md`
Archived: 2026-12-08

## Capabilities Delivered

1. **Primitive-Only OSS Backup Storage Driver Contract (`@open-mercato/shared/lib/backups/storage-driver`)**:
   - Versioned Contract v1 (`BACKUP_STORAGE_DRIVER_CONTRACT_VERSION = 1`), `BACKUP_STORAGE_KINDS` (`directory`, `s3`, `cloudflare-r2`, `gcs`, `azure-blob`, `ssh`, `custom`), `BackupStorageDriverError` with secret scrubbing, `defineBackupStorageDriver`, `defineBackupStorageProviderRegistration`, package metadata validation, and manifest loader hooks. Zero imports from `@open-mercato/enterprise`.
2. **Private Enterprise Driver Kit (`@open-mercato/enterprise-backup-storage-kit`)**:
   - Reusable `describeBackupStorageDriverContract()` conformance suite, zero-SDK SigV4 streaming client, canonical fingerprinting, path-containment + `0600` non-symlink custody validators, and bounded private file writer (`maxDownloadBytes` + `reserveBytes`).
3. **Four First-Party Enterprise Drivers**:
   - `@open-mercato/enterprise-backup-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`)
   - `@open-mercato/enterprise-backup-storage-gcs` (`open-mercato/gcs`)
   - `@open-mercato/enterprise-backup-storage-azure-blob` (`open-mercato/azure-blob`)
   - `@open-mercato/enterprise-backup-storage-ssh` (`open-mercato/ssh`, SFTP-only via `ssh2`, `posix-rename@openssh.com`, fail-closed `0600` `known_hosts` raw-key verification, plus reusable Docker OpenSSH E2E QA scripts).
4. **App Registry & Generator (`src/providers/backup-storage.ts` + `yarn generate`)**:
   - CLI generator emitting `.mercato/generated/backup-storage-providers.generated.ts`, `dynamicLoader` helper, `bootstrap-common.ts` wiring, and `create-app/template` parity.
5. **Enterprise Backups Host & Standalone `mercato-backup` CLI Remote Orchestration**:
   - Generalized `mode: 'local' | 'remote'` across `runService`, `verifyService`, `deletionService`, `archiveLock`, `api/status`, and `api/runs` (`storage_provider_id` column + `matchesActiveTarget` + `foreignArchiveCount`).
   - Installation-anchored recovery-host lookup (`createRequire(import.meta.url)`), strictly static `configure` (zero `import()`), 3-flag rights enforcement, and remote `preflight` / `create` / `status` / `verify` / `restore` / `exercise`.
6. **Admin UI & 5-Locale i18n**:
   - `BackupKpiRow`, `BackupDestinationCard`, `BackupsPageClient` (dynamic missing-env hints with `defaultHint` fallback), and `BackupHistoryTable` (`Provider` column, `"Previous target"` indicator, provider-aware CLI restore hint) in `en`, `pl`, `de`, `es`, `ko`.
