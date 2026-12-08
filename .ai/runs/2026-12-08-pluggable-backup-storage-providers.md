# Execution Plan: Pluggable Backup Storage Providers (UI & CLI)

Source doc: `.ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md`
Spec PR: #11945
Prerequisite PR: #11884 (`feat/admin-panel-backups`)
Owner: `pkarw`
Branch: `feat/pluggable-backup-storage-providers`
Engine: `om-auto-create-pr` (steps: 12, --loop: no)

## Goal

Implement the contract-versioned pluggable Backup Storage Provider system across both Admin UI / workers (`Settings → System → Backups`) and the standalone bootstrap-free `mercato-backup` CLI, shipping the primitive-only OSS contract (`@open-mercato/shared/lib/backups/storage-driver`), private Enterprise driver kit (`@open-mercato/enterprise-backup-storage-kit`), generator & manifest wiring (`apps/mercato` ↔ `packages/create-app/template`), four separate npm driver packages (`@open-mercato/enterprise-backup-storage-{cloudflare-r2,gcs,azure-blob,ssh}`), live Docker OpenSSH E2E test + reusable QA scripts for operators, updated UI/i18n/docs/integration tests, and Delta archive.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands.

### Phase 1: OSS Driver Contract, Private Kit, Generator & Module Generalization

- [ ] 1.1 Characterization tests pinning legacy S3/directory resolution, fingerprints, and status API
- [ ] 1.2 Primitive-only OSS contract (`@open-mercato/shared/lib/backups/storage-driver`) with unit tests
- [ ] 1.3 Private kit (`@open-mercato/enterprise-backup-storage-kit`) with SigV4, custody helpers, and conformance suite
- [ ] 1.4 CLI generator (`backup-storage-providers.ts`), `dynamicLoader`, and `apps/mercato` ↔ `create-app/template` parity
- [ ] 1.5 Generalize `packages/enterprise/src/modules/backups/` (`storageHost`, `storage_provider_id` migration, `mode`, status API `target`+`destination`)

### Phase 2: Standalone `mercato-backup` CLI Remote Orchestration

- [ ] 2.1 Installation-anchored recovery-host provider loader (`lib/cliRemote.ts`, static `configure`)
- [ ] 2.2 Remote CLI commands (`configure`, `preflight`, `create`, `status`, `verify`, `restore`, `exercise`) with `--max-download-bytes`

### Phase 3 & 4: Separate Enterprise Storage Driver npm Packages

- [ ] 3.1 `@open-mercato/enterprise-backup-storage-cloudflare-r2` + unit & conformance tests
- [ ] 3.2 `@open-mercato/enterprise-backup-storage-gcs` + unit & conformance tests
- [ ] 4.1 `@open-mercato/enterprise-backup-storage-azure-blob` + unit & conformance tests
- [ ] 4.2 `@open-mercato/enterprise-backup-storage-ssh` + unit & conformance tests + live Docker OpenSSH E2E & reusable QA scripts

### Phase 5: Admin UI, Integration Tests, Official Docs, QA Screenshots & Delta Archive

- [ ] 5.1 Admin UI updates (`BackupKpiRow`, `BackupDestinationCard`, `BackupsPageClient`, `BackupHistoryTable`, 5 locales), integration tests, operator docs, Delta archive, validation gate & browser QA screenshots
