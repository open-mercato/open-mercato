# Pluggable Backup Storage Providers (UI & CLI)

Extends: .ai/specs/enterprise/2026-11-06-cli-backup-restore.md
Extends: .ai/specs/enterprise/2026-11-25-admin-panel-backups.md
Blocked by: PR #11884 (`feat/admin-panel-backups` — must merge to `main` before Phase 1 starts)

## 📝 TLDR

Enterprise operators deploying Open Mercato across multi-cloud or self-hosted infrastructure need encrypted backups to target destinations beyond AWS S3 and local directories — specifically **SSH/SFTP**, **Azure Blob Storage**, **Cloudflare R2**, and **Google Cloud Storage** — using the same declarative provider registration pattern already established for `cache`, `queue`, and `kms` (`apps/mercato/src/providers/*`). Today (on PR #11884), Admin-Panel Backups hardcode a closed `'s3' | 'directory'` target union inside `packages/enterprise/src/modules/backups/lib/storage.ts`, and the standalone `mercato-backup` CLI only operates on local filesystem directories. This specification proposes a primitive-only, zero-dependency OSS **Backup Storage Driver contract** (`@open-mercato/shared/lib/backups/storage-driver`), a private Enterprise driver authoring kit (`@open-mercato/enterprise-backup-storage-kit`), an app-owned `src/providers/backup-storage.ts` registry + `yarn generate` manifest shared across the web app, workers, and CLI (plus a hardened, installation-anchored recovery-host loader for `mercato-backup`), and four first-party Enterprise driver packages (`cloudflare-r2`, `gcs`, `azure-blob`, `ssh`) that work identically for UI-triggered/scheduled backups and standalone CLI create/verify/restore/exercise workflows.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Rationale | Confirm? |
|---|---|---|---|---|
| Q1 | Keep the driver contract, CLI/UI generalization, and all four example drivers (`cloudflare-r2`, `gcs`, `azure-blob`, `ssh`) in one phased spec or split them? | **One phased spec mapped to 5 independently mergeable PRs** (Phase 1: contract + generator + module generalization → Phase 2: CLI remote orchestration → Phase 3: Cloudflare R2 + GCS → Phase 4: Azure Blob + SSH/SFTP → Phase 5: UI + docs + archive). | Explicitly requested together so the contract is validated against four heterogeneous protocols while keeping every PR reviewable and independently shippable. | reversible |
| Q2 | How should the contract and driver packages split across OSS vs Enterprise boundaries without breaking `create-app` / published `@open-mercato/enterprise`? | **Primitive-only OSS contract subpath** (`@open-mercato/shared/lib/backups/storage-driver`, zero imports from `@open-mercato/enterprise`) consumed by `cli`, `shared`, `enterprise`, `apps/mercato`, and `create-app/template`; **private Enterprise kit & driver packages** (`@open-mercato/enterprise-backup-storage-{kit,cloudflare-r2,gcs,azure-blob,ssh}`, `edition: 'enterprise'`) consumed only by opt-in Enterprise driver deployments. | Matches `kms-driver.ts` and `queue/driver.ts` + `enterprise-queue-*`: zero dependency from OSS or published `@open-mercato/enterprise` onto `private: true` packages. | reversible |
| Q3 | Should the SSH/SCP provider use native `ssh2` SFTP streaming or shell out / support legacy SCP? | **SFTP-only via native `ssh2`** requiring `posix-rename@openssh.com` for atomic overwrite, with **mandatory pinned `known_hosts` verification** (`0600` non-symlink file, raw wire-key match, `@revoked` deny-first, fail-closed). Legacy SCP shell-exec is omitted from v1. | Eliminates remote shell-injection surface completely and guarantees atomic overwrite on retry/resume. | reversible |
| Q4 | How should the bootstrap-free `mercato-backup` CLI resolve external provider packages on an isolated disaster-recovery host without `.mercato/generated/`? | **Installation-anchored fail-closed resolution**: built-in `open-mercato/directory` + `open-mercato/s3` always available; app-checkout manifest loaded when present; isolated recovery hosts resolve first-party IDs via a closed ID → `@open-mercato/enterprise-backup-storage-*` table anchored to `createRequire(import.meta.url)` inside `@open-mercato/enterprise` (never `process.cwd()`), enforcing `@open-mercato/` scope for `open-mercato/*`, owner-only non-symlink custody checks on the resolved package directory, static `package.json` validation, and the 3-flag rights gate **before** `import()`. `configure` never calls `import()`. | Prevents cwd `node_modules` hijacking and env-injection RCE on recovery hosts holding DB credentials and `age` decryption identities while keeping `mercato-backup` bootstrap-free. | reversible |
| Q5 | Should target selection or provider credentials become editable in the Admin UI? | **No — remain strictly env-only** (`OM_BACKUP_STORAGE_PROVIDER` + provider env vars). UI displays active provider badge, non-secret label, destination details, capabilities, dynamic missing-env checklist, and provider-aware CLI restore snippet. | Preserves the security invariant from prior specs (no credentials/secrets in DB, API, or browser; instance-level custody stays in the operator's secret manager). | reversible |
| Q6 | How should `GET /api/backups/status` represent new providers without breaking existing uptime monitors or OpenAPI enums? | **Additive enum widening**: widen `target.kind` and `destination.kind` as an ADDITIVE-ONLY enum (`'s3' \| 'directory' \| 'cloudflare-r2' \| 'gcs' \| 'azure-blob' \| 'ssh' \| 'custom'`), add optional `providerId`, `mode: 'local' \| 'remote'`, `capabilities`, `destination.{container,host}`, and `storageProviderId`. | Preserves OpenAPI enum documentation and zero breaking change under `BACKWARD_COMPATIBILITY.md` §7 for existing S3/directory monitors. | reversible |

## 📝 Problem Statement

Open Mercato already solves configurable infrastructure adapters cleanly for three other subsystems:
- **Cache** (`apps/mercato/src/providers/cache.ts` → `@open-mercato/cache-provider-*`)
- **Queue** (`apps/mercato/src/providers/queue.ts` → `@open-mercato/enterprise-queue-{kit,azure-storage,gcp-pubsub,rabbitmq,sqs}`)
- **KMS** (`apps/mercato/src/providers/kms.ts` → `@open-mercato/kms-driver-vault`, with `defineKmsDriverRegistration` in `@open-mercato/shared/lib/encryption/kms-driver.ts`, `openMercato.kmsDriver` metadata, lazy `load()`, sanitized Zod settings validation, edition gating, and `yarn generate` manifest wiring)

By contrast, Enterprise Backups has two structural gaps:
1. **Closed target set in Admin-Panel Backups (PR #11884):** `packages/enterprise/src/modules/backups/lib/storage.ts`, `lib/config.ts`, `lib/runService.ts`, `lib/verifyService.ts`, `lib/deletionService.ts`, `lib/archiveLock.ts`, `lib/apiSchemas.ts`, `api/status/route.ts`, and `components/BackupDestinationCard.tsx` hardcode `'s3' | 'directory'`. Teams on Azure, GCP, Cloudflare R2, or SSH/SFTP backup hosts cannot plug in native drivers (such as Azure Managed Identity, GCP Workload Identity, R2-tuned multipart/jurisdiction defaults, or pinned-host-key SFTP) without forking `packages/enterprise`.
2. **No remote storage support in `mercato-backup` CLI:** `packages/enterprise/src/modules/backups/lib/engine/cli/main.ts` only accepts local POSIX paths (`--output`, `--artifact`). Operators restoring an Admin UI backup from S3 (or any remote store) must manually sync objects to local disk with external tools (`aws s3 sync`, `azcopy`, `gsutil`, `rsync`) before running `mercato-backup verify` or `mercato-backup restore`, and CLI-created backups cannot stream directly to remote destinations.

## 📝 Prior spec drift

Before designing this extension, prior specs were audited against `origin/main` and unmerged prerequisite PR #11884 (`feat/admin-panel-backups`):

| Prior spec | Section | What the spec says | Current code state |
|---|---|---|---|
| `.ai/specs/enterprise/2026-11-06-cli-backup-restore.md` | CLI & Engine Storage | Engine operates on local directories; object-storage orchestration lives outside `lib/engine/`. | Matches `origin/main` (`lib/engine/{create,verify,restore,exercise,status}.ts`, `lib/engine/cli/main.ts`). `main.ts` has zero remote storage orchestration and requires `--output` / `--artifact` local paths. |
| `.ai/specs/enterprise/2026-11-25-admin-panel-backups.md` | Target Storage & Status API | `BackupArtifactStorage` with S3 + directory targets; `GET /api/backups/status` returns `target` and `destination` with `kind: 's3' \| 'directory'`. | Being delivered in **open PR #11884** (not yet merged on `origin/main`): adds `lib/{storage,config,storageTarget,runService,verifyService,deletionService,archiveLock,apiSchemas}.ts`, `components/BackupDestinationCard.tsx`, and `CreateBackupOptions.chunkStorage`, branching on `kind === 's3'`. Phase 1 of this spec starts after PR #11884 merges. |

## 📝 Proposed Solution

### Architecture summary

Introduce a **versioned, pluggable Backup Storage Provider system** matching Open Mercato's `kms` + `enterprise-queue-*` layering, shared identically by the web app, backup queue workers, and standalone `mercato-backup` CLI:

1. **Primitive-Only, Zero-Dependency OSS Driver Contract (`@open-mercato/shared/lib/backups/storage-driver`)**:
   - Owns `BACKUP_STORAGE_DRIVER_CONTRACT_VERSION = 1`, `BackupStorageKind`, `BackupStorageMode`, `BackupStorageEdition`, `BackupStorageDriverErrorCode` (ADDITIVE-ONLY), `BackupStorageDriverError` (with URL/connection-string/SAS secret scrubbing), `BackupStorageEnvHint`, `BackupStorageDriverDefinition<Settings>`, `BackupStorageDriverInstance`, `BackupStorageProviderRegistration`, `BackupStorageDriverPackageMetadata`, `BackupStorageDriverHost`, `defineBackupStorageDriver()`, `defineBackupStorageProviderRegistration()`, and manifest loader hooks (`setBackupStorageProviderManifestLoader`, `readBackupStorageProviderManifest`).
   - Uses **only primitive/standard types** — zero imports from `@open-mercato/enterprise` (manifest parsing stays in the Enterprise host via `downloadFile('manifest.json')` + `MAX_MANIFEST_BYTES` + `manifestSchema.parse`).
   - Safely imported by `@open-mercato/cli`, `@open-mercato/shared`, `@open-mercato/enterprise`, `apps/mercato`, and `packages/create-app/template`.
2. **Private Enterprise Driver Authoring Kit (`@open-mercato/enterprise-backup-storage-kit`)**:
   - `private: true` (`access: restricted`), consumed **only** by `private: true` `@open-mercato/enterprise-backup-storage-*` driver packages.
   - Provides the reusable `describeBackupStorageDriverContract()` conformance Jest suite, shared SigV4 streaming client (for R2 and custom S3-compatible drivers), canonical path-containment helpers, streaming SHA-256 verifier, and `0600` non-symlink custody-file validator.
3. **App-Owned Provider Registry (`apps/mercato/src/providers/backup-storage.ts`) + Generator**:
   - Mirrors `apps/mercato/src/providers/kms.ts`: static, side-effect-free `backupStorageProviders` array (empty by default with commented opt-in examples, importing only from `@open-mercato/shared/lib/backups/storage-driver`).
   - Automatically synced into `packages/create-app/template/src/providers/backup-storage.ts` via `yarn template:sync:fix` (`scripts/template-sync.ts` already includes `'providers'` in `SYNC_FOLDERS`). `apps/mercato/src/bootstrap-common.ts` ↔ `packages/create-app/template/src/bootstrap-common.ts` is mirrored manually (matching existing KMS wiring at lines 35/44 of both files).
   - New generator `packages/cli/src/lib/generators/backup-storage-providers.ts` emits `.mercato/generated/backup-storage-providers.generated.ts` during `yarn generate` (empty `[]` when absent).
   - Selected via **`OM_BACKUP_STORAGE_PROVIDER=<namespace>/<name>`**. Precedence: an explicit `OM_BACKUP_STORAGE_PROVIDER` always wins over legacy `OM_BACKUP_S3_BUCKET` / `OM_BACKUP_OUTPUT_DIR` (and `configure` emits a non-fatal warning when stale legacy vars are also set). When unset, legacy `OM_BACKUP_S3_BUCKET` → built-in `open-mercato/s3` and `OM_BACKUP_OUTPUT_DIR` → built-in `open-mercato/directory` continue working with identical behavior and target fingerprints.
4. **Hardened, Installation-Anchored Standalone CLI Resolution + Remote Orchestration**:
   - **`configure` is strictly static and never calls `import()`** on external driver modules: it reports only static registration / `package.json` metadata (`id`, `edition`, `contractVersion`, `requiredEnv` / `envHints`), selection provenance, and non-fatal legacy-env warnings — safe on an unattested host.
   - All active CLI commands (`preflight`, `create`, `status`, `verify`, `restore`, `exercise`) enforce all three gates (`OM_ENABLE_ENTERPRISE_MODULES`, `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS`, `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED`, throwing existing `BACKUP_ENTERPRISE_RIGHTS_REQUIRED`, exit code `3`) **before** any external package lookup or `import()`.
   - Standalone recovery-host lookup resolves first-party IDs through a **closed ID → package map** anchored via `createRequire(import.meta.url)` inside the installed `@open-mercato/enterprise` package (never `process.cwd()`), enforces the `@open-mercato/` scope for `open-mercato/*` IDs, runs owner-only non-symlink custody checks on the resolved package directory, and validates static `<pkg>/package.json` metadata before `import()`.
   - Extends `configure`, `preflight`, `create`, `status`, `verify`, `restore`, and `exercise` with additive remote flags (`--storage-provider`, `--artifact-id`, `--storage-prefix`, `--max-download-bytes`). Uses single-file `downloadFile` so `preflight --operation restore` downloads only `manifest.json` + `index.age`.
5. **Four First-Party Enterprise Drivers**:
   - `@open-mercato/enterprise-backup-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`)
   - `@open-mercato/enterprise-backup-storage-gcs` (`open-mercato/gcs`)
   - `@open-mercato/enterprise-backup-storage-azure-blob` (`open-mercato/azure-blob`)
   - `@open-mercato/enterprise-backup-storage-ssh` (`open-mercato/ssh`)

### Domain research & alternatives considered

Benchmarked against **pgBackRest**, **WAL-G**, **Restic**, and **Borg**:
- **Adopted:**
  - *pgBackRest / WAL-G*: Single abstract storage interface (`uploadFile`, `downloadFile`, `downloadArtifact`, `listUploadedPaths`, `deleteArtifact`, `probe` + manifest-last publication) shared identically by automated runs and operator recovery CLIs; native cloud identity auth (Azure Managed Identity / GCP Workload Identity / AWS IAM) alongside static credentials; strict isolation from tenant app-file storage.
  - *Restic / Borg*: First-class SFTP backend using native protocol calls (zero remote shell exec), strict pinned `known_hosts` verification, and atomic temp-file-rename publication.
- **Intentionally skipped:**
  - *Cross-provider multi-target fan-out in v1*: Adds partial-failure ambiguity to single-flight and retention; operators needing multi-region replication should use bucket-level replication (S3 CRR, GCS dual-region, Azure GRS).
  - *DB-stored credentials or UI target switcher*: Keeping credentials out of Postgres preserves disaster-recovery isolation when the database itself is lost or compromised.
  - *Reusing `@open-mercato/storage-s3` (Integration Marketplace attachment storage)*: Attachment storage is tenant-scoped and configured in the DB; instance backups must remain recoverable when the DB is unavailable.

## 📝 Delta

### Capability: backup-storage-providers

#### ADDED Requirement: Pluggable Backup Storage Provider Contract, Gating, and Registry
The system SHALL allow deployments to register and select switchable backup storage drivers through `src/providers/backup-storage.ts`, `yarn generate` (`.mercato/generated/backup-storage-providers.generated.ts`), and `OM_BACKUP_STORAGE_PROVIDER=<namespace>/<name>`, statically validating `openMercato.backupStorageDriver` metadata (`contractVersion: 1`, `id`, `kind`, `mode`, `edition`, `requiredEnv`) and enforcing Enterprise activation gates (`OM_ENABLE_ENTERPRISE_MODULES && OM_ENABLE_ENTERPRISE_MODULES_BACKUPS` in web/workers; plus `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED` in active CLI commands) before calling `settings()`, `load()`, or `create()`.

##### Scenario: Select a registered Enterprise backup storage provider
- WHEN `OM_BACKUP_STORAGE_PROVIDER=open-mercato/cloudflare-r2` is set, `open-mercato/cloudflare-r2` is registered in `src/providers/backup-storage.ts`, `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=true`, and required R2 env vars are valid
- THEN `resolveBackupConfig()` resolves `target.mode === 'remote'` and `target.providerId === 'open-mercato/cloudflare-r2'`, and `createBackupArtifactStorage()` lazily instantiates only the R2 driver without loading unregistered providers

##### Scenario: Explicit provider wins over stale legacy env vars
- WHEN `OM_BACKUP_STORAGE_PROVIDER=open-mercato/gcs` and legacy `OM_BACKUP_S3_BUCKET` are both set
- THEN `open-mercato/gcs` is selected and `mercato-backup configure` emits a non-fatal warning naming the ignored legacy variables

##### Scenario: Refuse unregistered or edition/rights-blocked provider fail-closed
- WHEN `OM_BACKUP_STORAGE_PROVIDER` names an unregistered ID, or an `edition: 'enterprise'` driver while `OM_ENABLE_ENTERPRISE_MODULES` or `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS` is false (or `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED` is false in CLI `create`/`verify`/`restore`)
- THEN activation fails closed with `BackupStorageDriverError` (`not_registered` or `enterprise_required`; CLI `BACKUP_ENTERPRISE_RIGHTS_REQUIRED`, exit code `3`) before evaluating the driver module, never silently falling back to `directory` or `s3`

##### Scenario: `configure` inspects static metadata without executing external driver code
- WHEN `mercato-backup configure --storage-provider open-mercato/gcs` runs on an unattested host without `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED`
- THEN `configure` reads only static registration or `package.json` `openMercato.backupStorageDriver` metadata (`requiredEnv` / `envHints`) to report missing prerequisites and NEVER calls `import()` on the driver entrypoint

##### Scenario: Sanitized settings validation and secret scrubbing
- WHEN a selected provider's Zod `settingsSchema` rejects missing/malformed env values (including Azure connection strings or SAS URLs) or a driver throws a transport error
- THEN `resolveBackupConfig()` reports `configured: false` with sanitized env-var names in `missing`, and `BackupStorageDriverError` scrubs URL credentials, SAS `sig=` parameters, and semicolon `AccountKey=` / `SharedAccessSignature=` segments before logging or returning responses

#### ADDED Requirement: Four First-Party Enterprise Backup Storage Drivers
The system SHALL ship four independently installable Enterprise storage driver packages implementing `BackupStorageDriverDefinition` and passing the shared conformance suite (`describeBackupStorageDriverContract`):
1. `@open-mercato/enterprise-backup-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`)
2. `@open-mercato/enterprise-backup-storage-gcs` (`open-mercato/gcs`)
3. `@open-mercato/enterprise-backup-storage-azure-blob` (`open-mercato/azure-blob`)
4. `@open-mercato/enterprise-backup-storage-ssh` (`open-mercato/ssh`)

##### Scenario: Cloudflare R2 backup, verify, and delete
- WHEN `open-mercato/cloudflare-r2` is configured with `OM_BACKUP_R2_ACCOUNT_ID`, `OM_BACKUP_R2_BUCKET`, `OM_BACKUP_R2_ACCESS_KEY_ID`, and `OM_BACKUP_R2_SECRET_ACCESS_KEY`
- THEN chunks upload via SigV4 (`region: 'auto'`, jurisdiction-aware `r2.cloudflarestorage.com` endpoint, path-style, 8 MiB multipart), `manifest.json` uploads strictly last, `verifyUploadedChunk` validates SHA-256 + byte length, and delete aborts orphaned multipart uploads

##### Scenario: Google Cloud Storage backup, verify, and delete
- WHEN `open-mercato/gcs` is configured with `OM_BACKUP_GCS_BUCKET` and ADC/Workload Identity or a `0600` non-symlink `OM_BACKUP_GCS_KEY_FILE`
- THEN chunks stream via resumable upload, `manifest.json` uploads last, `downloadFile` / `downloadArtifact` enforce byte limits and disk reserve into a private staging dir, and `deleteArtifact` removes all objects under the backup prefix

##### Scenario: Azure Blob Storage backup, verify, and delete
- WHEN `open-mercato/azure-blob` is configured with `OM_BACKUP_AZURE_CONTAINER` and Managed Identity/DefaultAzureCredential, SAS token, connection string, or account key
- THEN large chunks upload via 8 MiB staged blocks (`stageBlock` + `commitBlockList`), `manifest.json` commits strictly last, and `deleteArtifact` removes all blobs under the prefix

##### Scenario: SSH/SFTP backup, verify, and delete with pinned host key and atomic rename
- WHEN `open-mercato/ssh` is configured with `OM_BACKUP_SSH_HOST`, `OM_BACKUP_SSH_USER`, `OM_BACKUP_SSH_REMOTE_DIR`, `OM_BACKUP_SSH_PRIVATE_KEY_FILE` (`0600`), and `OM_BACKUP_SSH_KNOWN_HOSTS_FILE` (`0600`)
- THEN the driver verifies the server raw host key against `known_hosts` (supporting `[host]:port` and `|1|` hashes, denying `@revoked` before accepting), confirms `posix-rename@openssh.com` in `probe()`, writes each file to `.tmp.<uuid>` (`0600`) then atomically renames via `posix-rename@openssh.com`, and enforces remote path containment

##### Scenario: SSH host-key mismatch, revoked key, or loose custody-file permissions fail closed
- WHEN the remote SSH host key does not match `known_hosts`, matches a `@revoked` entry, or `OM_BACKUP_SSH_PRIVATE_KEY_FILE` / `OM_BACKUP_SSH_KNOWN_HOSTS_FILE` / `OM_BACKUP_GCS_KEY_FILE` has permissions looser than `0600` or is a symlink
- THEN the driver refuses before authenticating or reading secrets (`host_key_mismatch` / `custody_permissions_unsafe`)

#### ADDED Requirement: Standalone `mercato-backup` CLI Remote Provider Orchestration
The `mercato-backup` CLI SHALL support built-in and registered/installed backup storage providers across `configure`, `preflight`, `create`, `status`, `verify`, `restore`, and `exercise` via `--storage-provider <id>`, `--artifact-id <backupId>`, `--storage-prefix <prefix>`, and `--max-download-bytes <bytes>`, without requiring Next.js application bootstrap.

##### Scenario: CLI create to remote provider and restore on an isolated host
- WHEN an operator runs `mercato-backup create --storage-provider open-mercato/gcs --source-service source --workspace /srv/recovery/workspace ...` and later runs `mercato-backup preflight --operation restore` followed by `mercato-backup restore --storage-provider open-mercato/gcs --artifact-id <backupId> --trusted-manifest-sha256 <digest> --target-service scratch --confirm-target <challenge> ...` on a clean recovery host
- THEN `create` stages under `<workspace>/staging` (no `--output` required), streams chunks via `chunkStorage`, uploads `manifest.json` last, and emits `backupId`, `providerId`, `storagePrefix`, and `manifestSha256`; `preflight --operation restore` downloads only `manifest.json` + `index.age` via `downloadFile`; and `restore` downloads into a bounded `0700` temp staging dir (`--max-download-bytes`, passing `reserveBytes` to `atomicStream`), verifies against `trustedManifestSha256`, restores quarantined, and cleans up temp staging in `finally`

##### Scenario: Local directory `downloadArtifact` is never deleted as temp staging
- WHEN `mode === 'local'` (`open-mercato/directory`) is used with `verify` or `restore`
- THEN `downloadArtifact` returns the live archive path in place, skips `--max-download-bytes`, and `finally` cleanup NEVER deletes the live archive directory

##### Scenario: CLI refuses untrusted external package directory, cwd hijack, or missing rights attestation
- WHEN `mercato-backup` resolves an external driver via `createRequire(import.meta.url)` or `--storage-provider-module` and the package directory is group/world-writable or a symlink, its `package.json` metadata mismatches `--storage-provider` or violates `@open-mercato/` scope ownership, or `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED` is unset
- THEN the CLI exits non-zero (exit code `3`) before calling `import()` on the module, and never resolves packages from `process.cwd()/node_modules`

#### MODIFIED Requirement: Remote-Mode Generalization in Backups Module and Status API
The system SHALL generalize `BackupArtifactStorage`, `runService`, `verifyService`, `deletionService`, `archiveLock`, `storageTarget`, and `GET /api/backups/status` from hardcoded `'s3' | 'directory'` checks to driver-declared `mode: 'local' | 'remote'`, `kind: BackupStorageKind`, `providerId`, `timeoutMs`, and `capabilities`, while preserving identical behavior and `storage_target_fingerprint` values for implicit and explicit `open-mercato/s3` and `open-mercato/directory` configurations.

##### Scenario: Implicit and explicit S3/directory preserve identical legacy fingerprints
- WHEN an operator switches from unset `OM_BACKUP_STORAGE_PROVIDER` (with `OM_BACKUP_S3_*`) to explicit `OM_BACKUP_STORAGE_PROVIDER=open-mercato/s3` (with the same S3 env vars)
- THEN `descriptor.fingerprint` equals the legacy `backupTargetFingerprint` byte-for-byte, and existing `backup_runs` remain verifiable, resumable, and deletable

##### Scenario: Switching providers protects prior archives and avoids misleading freshness or restore hints
- WHEN `OM_BACKUP_STORAGE_PROVIDER` changes from `open-mercato/s3` to `open-mercato/cloudflare-r2` while completed S3 runs exist in `backup_runs`
- THEN retention and manual delete detect the `storage_target_fingerprint` mismatch and leave prior S3 rows intact; foreign-fingerprint runs are excluded from active-target freshness and labeled in History without emitting a misleading R2 restore command (null `storage_provider_id` rows derive a legacy provider only when their fingerprint matches the active legacy target, otherwise display `"Previous target"` with no command)

##### Scenario: Worker run, verify, and delete work identically for any remote provider
- WHEN any remote provider (`mode: 'remote'`) is active
- THEN `runService` stages under `<workspaceDir>/staging`, streams chunks with eviction, and supports upload-only resume; `verifyService` downloads to a private temp dir; and `DELETE /api/backups/runs/:id` routes through the worker-owned deletion queue (`202`)

Frozen by: `packages/enterprise/src/modules/backups/__tests__/config-freshness.test.ts`, `packages/enterprise/src/modules/backups/__tests__/storage.test.ts`, `packages/enterprise/src/modules/backups/__tests__/run-worker.test.ts`, `packages/enterprise/src/modules/backups/__tests__/verify-resume.test.ts` (landed on PR #11884), plus existing CLI tests on `main`: `packages/enterprise/src/modules/backups/__tests__/engine-cli-output.test.ts`, `packages/enterprise/src/modules/backups/__tests__/engine-distributed-cli.test.ts`, `packages/enterprise/src/modules/backups/__tests__/engine-security.test.ts`

#### MODIFIED Requirement: Admin Panel Backups UI Provider Display and Dynamic CLI Restore Hint
The `Settings → System → Backups` page SHALL display the active storage provider's display label, provider ID badge, destination summary (`BackupDestinationCard`), and provider-specific missing-environment setup checklist (never revealing secrets), and render a provider-aware `mercato-backup restore` CLI command hint in the History section.

##### Scenario: Unconfigured external provider shows provider-specific env checklist
- WHEN `OM_BACKUP_STORAGE_PROVIDER=open-mercato/azure-blob` is set with `OM_BACKUP_AZURE_CONTAINER` missing
- THEN the setup alert lists `OM_BACKUP_AZURE_CONTAINER` with its sanitized hint and keeps **Back up now** disabled

##### Scenario: Configured remote provider displays provider badge, destination card, and CLI restore command
- WHEN `OM_BACKUP_STORAGE_PROVIDER=open-mercato/ssh` is configured
- THEN the Target KPI card and `BackupDestinationCard` display the non-secret label (`SSH/SFTP · backup.internal`), host/path summary, and provider badge (`open-mercato/ssh`), and the History footer displays `OM_BACKUP_STORAGE_PROVIDER=open-mercato/ssh mercato-backup restore --artifact-id <BACKUP_ID> --target-service <service> ...`

Frozen by: `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-UI-001.spec.ts`, `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-UI-004.spec.ts` (landed on PR #11884)

## 📝 Architecture

```mermaid
flowchart TD
  subgraph AppRegistry["App Registry (existing KMS/Queue pattern)"]
    ProvFile["NEW: apps/mercato/src/providers/backup-storage.ts"]
    Gen["NEW: yarn generate -> .mercato/generated/backup-storage-providers.generated.ts"]
    ProvFile --> Gen
  end

  subgraph SharedContract["OSS Primitive-Only Contract (zero Enterprise imports)"]
    Contract["NEW: @open-mercato/shared/lib/backups/storage-driver"]
  end

  subgraph Consumers["Consumers (existing, extended)"]
    WebUI["EXISTING (PR #11884): Settings -> System -> Backups UI + /api/backups/*"]
    Workers["EXISTING (PR #11884): backups:run / backups:verify / backups:retention"]
    Cli["EXISTING: mercato-backup CLI (standalone, bootstrap-free)"]
  end

  subgraph Host["Enterprise Provider Host"]
    Resolver["NEW: packages/enterprise/.../backups/lib/storageHost.ts (readManifest + adapter)"]
    BuiltIn["EXISTING (wrapped): open-mercato/directory & open-mercato/s3"]
  end

  subgraph EnterpriseDrivers["Private Enterprise Driver Packages (opt-in)"]
    Kit["NEW (private): @open-mercato/enterprise-backup-storage-kit"]
    R2["NEW (private): @open-mercato/enterprise-backup-storage-cloudflare-r2"]
    GCS["NEW (private): @open-mercato/enterprise-backup-storage-gcs"]
    Azure["NEW (private): @open-mercato/enterprise-backup-storage-azure-blob"]
    SSH["NEW (private): @open-mercato/enterprise-backup-storage-ssh"]
    R2 --> Kit
    GCS --> Kit
    Azure --> Kit
    SSH --> Kit
  end

  Engine["EXISTING: lib/engine/* (createBackup, verifyBackup, restoreBackup, exerciseBackup)"]

  ProvFile --> Contract
  Gen --> Resolver
  Resolver --> Contract
  Kit --> Contract
  WebUI --> Resolver
  Workers --> Resolver
  Cli --> Resolver
  Resolver --> BuiltIn
  Resolver -.lazy load.-> R2
  Resolver -.lazy load.-> GCS
  Resolver -.lazy load.-> Azure
  Resolver -.lazy load.-> SSH
  Workers --> Engine
  Cli --> Engine
```

**Architecture takeaway:** Keeping `@open-mercato/shared/lib/backups/storage-driver` strictly primitive-only (zero imports from `@open-mercato/enterprise` and zero `private: true` dependencies) lets `cli`, `shared`, published `@open-mercato/enterprise`, `apps/mercato`, and `create-app/template` share one STABLE v1 contract. Manifest parsing (`readManifest`) lives in the Enterprise host via `downloadFile('manifest.json')` + `MAX_MANIFEST_BYTES` + `manifestSchema.parse`, and the backup engine (`lib/engine/`) stays storage-agnostic.

### Module & Package Placement

| Package / Path | Role | Visibility / Packaging |
|---|---|---|
| `packages/shared/src/lib/backups/storage-driver.ts` | Primitive-only Contract v1 types, `defineBackupStorageDriver`, `defineBackupStorageProviderRegistration`, `BackupStorageDriverError` (with secret scrubbing), manifest loader hooks | OSS (`@open-mercato/shared/lib/backups/storage-driver`) |
| `packages/enterprise-backup-storage-kit/` | Shared SigV4 streaming client, canonical path containment, streaming SHA-256 verifier, `0600` non-symlink custody validator, `describeBackupStorageDriverContract()` conformance suite | Private Enterprise (`private: true`, consumed **only** by `enterprise-backup-storage-*` drivers) |
| `packages/enterprise-backup-storage-cloudflare-r2/` | Cloudflare R2 driver (`open-mercato/cloudflare-r2`) | Private Enterprise (`private: true`, opt-in) |
| `packages/enterprise-backup-storage-gcs/` | Google Cloud Storage driver (`open-mercato/gcs`) | Private Enterprise (`private: true`, opt-in) |
| `packages/enterprise-backup-storage-azure-blob/` | Azure Blob Storage driver (`open-mercato/azure-blob`) | Private Enterprise (`private: true`, opt-in) |
| `packages/enterprise-backup-storage-ssh/` | SSH/SFTP driver (`open-mercato/ssh`) | Private Enterprise (`private: true`, opt-in) |
| `packages/enterprise/src/modules/backups/lib/{storageHost,storage,config,storageTarget,cliRemote}.ts` | Host resolver, built-in `directory`/`s3` drivers, Enterprise `readManifest` wrapper, shared CLI+worker remote orchestration | Enterprise (`@open-mercato/enterprise`, zero dep on `private: true` packages) |
| `packages/cli/src/lib/generators/backup-storage-providers.ts` (+ `generators/index.ts`, `mercato.ts`, `generate-watch-{runner,structure}.ts`) | Generates `.mercato/generated/backup-storage-providers.generated.ts` (empty `[]` when unused) | CLI generator (no commercial logic) |
| `apps/mercato/src/providers/backup-storage.ts` + `packages/create-app/template/src/providers/backup-storage.ts` | App-owned static provider registrations (empty by default; synced automatically by `yarn template:sync:fix`) | App & template |
| `apps/mercato/src/bootstrap-common.ts` + `packages/create-app/template/src/bootstrap-common.ts` | Wires `setBackupStorageProviderManifestLoader(...)` (manually mirrored alongside KMS loader lines 35/44) | App & template |
| `packages/shared/src/lib/bootstrap/dynamicLoader.ts` | Adds `loadBackupStorageProviderManifestFromAppRoot()` mirroring `loadKmsDriverManifestFromAppRoot()` | Shared loader |

## 📝 Data Model

No breaking schema changes are required. `backup_runs` (introduced in PR #11884) already stores:
- `storage_prefix` (`text`, nullable)
- `storage_target_fingerprint` (`text`, nullable)

**One additive column (nullable, zero backfill):**
- `storage_provider_id` (`text`, nullable) on `backup_runs` — records the resolved `providerId` at run creation time.
- **Legacy null-row & foreign-target handling:**
  - Compute `matchesActiveTarget` from the fingerprints independently of `storageProviderId`. For a null provider ID (pre-upgrade row), derive a legacy ID only when the fingerprint matches the active legacy target. Display rows with a nonmatching fingerprint as `"Previous target"` and omit the restore command.
  - `GET /api/backups/status` computes `freshnessState` against completed runs matching the active `storageTargetFingerprint` (excluding foreign-target runs from freshness, and reporting an additive `foreignArchiveCount` when older-target archives remain in the ledger).
  - Use the maintenance procedure below to delete prior-target archives through the authenticated Backups API.

**Target fingerprint canonicalization & backward compatibility:**
- Built-in `open-mercato/directory` and `open-mercato/s3` (whether selected implicitly via legacy env vars or explicitly via `OM_BACKUP_STORAGE_PROVIDER`) MUST produce the **exact same** legacy fingerprint as PR #11884's `backupTargetFingerprint()` (`['directory', resolve(outputDir)]` / `['s3', bucket, region, endpoint, prefix, forcePathStyle]`).
- New drivers normalize non-secret canonical identity before SHA-256 hashing (trimming slashes on `prefix` / trailing slashes on `remoteDir`, lowercasing hostnames/account names, and normalizing SSH default port `22`):
  - `cloudflare-r2`: `['open-mercato/cloudflare-r2', accountId.toLowerCase(), jurisdiction ?? 'default', bucket, normalizedPrefix, normalizedEndpointHost ?? 'default']`
  - `gcs`: `['open-mercato/gcs', bucket, normalizedPrefix, normalizedEndpointHost ?? 'default']`
  - `azure-blob`: `['open-mercato/azure-blob', accountIdentity, container, normalizedPrefix, endpointIdentity]`. A configured connection string supplies the destination even when account and endpoint overrides are set. The endpoint identity defaults for the standard HTTPS Azure host and otherwise captures the host, effective path, and HTTP scheme when applicable. It excludes SAS query parameters.
  - `ssh`: `['open-mercato/ssh', host.toLowerCase(), String(port), normalizedRemoteDir]`
- Rotatable credentials (access keys, SAS tokens, private keys, service-account key files) are **never** hashed into `storage_target_fingerprint`.

### Maintenance procedure for prior-target archives

1. Record the current target configuration and the ledger run UUIDs selected for cleanup. Pause backup schedules and manual create, resume, and verify operations. Let in-flight backup work settle before switching targets.
2. On every Backups API instance and relevant backup worker, restore the original provider selection and target identity settings, including the original directory or bucket/container, endpoint, and prefix as applicable. Restore access to the original recovery workspace for worker-owned deletion and use valid credentials for that target. Reload or restart these processes so they all resolve the same configuration. Keep the deletion worker available to process the queue.
3. For each selected run, use authenticated `GET /api/backups/runs/:id` with `backups.view` to confirm `run.matchesActiveTarget === true`. This confirms the API's resolved fingerprint matches the fingerprint recorded on the run. Stop if the field is absent or false. Keep any run marked `isNewestCompleted`; the deletion API independently enforces the ledger-wide newest-completed protection and returns `409 cannot_delete_newest_completed` if it applies.
4. Using an authenticated identity with `backups.manage`, send `DELETE /api/backups/runs/:id` with the ledger run UUID. A `200` with `status: 'deleted'` confirms completion. After a `202` with `status: 'deletion_queued'`, poll the authenticated run detail until `run.status === 'deleted'`. Keep the original target active while deletion jobs are queued or running. If a request is refused, leave the protected archive in place. If deletion fails or stalls, inspect the API or worker result and reconcile the job before switching targets.
5. After all queued deletions settle and successful deletions are confirmed in the ledger, reapply the current target configuration across the API instances and workers. Confirm the expected destination with `GET /api/backups/status`, then resume normal backup operations.

## 📝 API Contracts & Provider SDK Contract

### 1. Driver Package Metadata (`package.json`)

```json
{
  "name": "@open-mercato/enterprise-backup-storage-cloudflare-r2",
  "private": true,
  "type": "module",
  "exports": {
    ".": { "types": "./src/index.ts", "default": "./dist/index.js" },
    "./package.json": "./package.json"
  },
  "openMercato": {
    "backupStorageDriver": {
      "contractVersion": 1,
      "id": "open-mercato/cloudflare-r2",
      "kind": "cloudflare-r2",
      "mode": "remote",
      "edition": "enterprise",
      "requiredEnv": [
        { "envVar": "OM_BACKUP_R2_ACCOUNT_ID", "hintKey": "backups.ui.unconfigured.items.OM_BACKUP_R2_ACCOUNT_ID", "defaultHint": "Cloudflare account ID for R2 endpoint" },
        { "envVar": "OM_BACKUP_R2_BUCKET", "hintKey": "backups.ui.unconfigured.items.OM_BACKUP_R2_BUCKET", "defaultHint": "Target Cloudflare R2 bucket name" },
        { "envVar": "OM_BACKUP_R2_ACCESS_KEY_ID", "hintKey": "backups.ui.unconfigured.items.OM_BACKUP_R2_ACCESS_KEY_ID", "defaultHint": "Cloudflare R2 S3-API access key ID" },
        { "envVar": "OM_BACKUP_R2_SECRET_ACCESS_KEY", "hintKey": "backups.ui.unconfigured.items.OM_BACKUP_R2_SECRET_ACCESS_KEY", "defaultHint": "Cloudflare R2 S3-API secret access key" }
      ]
    }
  }
}
```

- `open-mercato/` namespace is reserved exclusively for `@open-mercato/*` workspace packages (matching `FIRST_PARTY_PACKAGE_SCOPE` in `kms-driver.ts:22`).
- Declaring `requiredEnv` statically in `package.json` (and optionally overridden on registration) lets `mercato-backup configure` and unconfigured UI states render missing-env checklists **without** calling `import()` on the driver module. For third-party drivers whose `hintKey` is not in the bundled locale dictionaries, the UI falls back to `defaultHint` (never rendering raw missing keys).

### 2. Core Driver Contract (`@open-mercato/shared/lib/backups/storage-driver` — STABLE v1, primitive-only)

```ts
export const BACKUP_STORAGE_DRIVER_CONTRACT_VERSION = 1 as const
export const BACKUP_STORAGE_PROVIDER_ENV = 'OM_BACKUP_STORAGE_PROVIDER' as const

/** ADDITIVE-ONLY union; third-party drivers use 'custom' + providerId */
export const BACKUP_STORAGE_KINDS = [
  'directory',
  's3',
  'cloudflare-r2',
  'gcs',
  'azure-blob',
  'ssh',
  'custom',
] as const
export type BackupStorageKind = (typeof BACKUP_STORAGE_KINDS)[number]
export type BackupStorageMode = 'local' | 'remote'
export type BackupStorageEdition = 'oss' | 'enterprise'

/** ADDITIVE-ONLY error code union */
export type BackupStorageDriverErrorCode =
  | 'not_registered'
  | 'incompatible_driver'
  | 'invalid_settings'
  | 'enterprise_required'
  | 'custody_permissions_unsafe'
  | 'unsupported_server_extension'
  | 'host_key_mismatch'
  | 'auth_failed'
  | 'permission_denied'
  | 'artifact_not_found'
  | 'manifest_not_found'
  | 'staging_limit_exceeded'
  | 'upload_failed'
  | 'download_failed'
  | 'delete_failed'
  | 'probe_failed'
  | 'timeout'

export interface BackupStorageEnvHint {
  readonly envVar: string
  readonly hintKey?: string
  readonly defaultHint: string
}

export interface BackupStorageDriverPackageMetadata {
  readonly name: string
  readonly version?: string
  readonly openMercato?: {
    readonly backupStorageDriver?: {
      readonly contractVersion: typeof BACKUP_STORAGE_DRIVER_CONTRACT_VERSION
      readonly id: string
      readonly kind: BackupStorageKind
      readonly mode: BackupStorageMode
      readonly edition: BackupStorageEdition
      readonly requiredEnv?: readonly BackupStorageEnvHint[]
    }
  }
}

export interface BackupStorageDriverLogger {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
}

export interface BackupStorageCapabilities {
  readonly multipartUpload: boolean
  readonly chunkVerification: boolean
  readonly orphanedUploadCleanup: boolean
  readonly atomicManifestPublish: boolean
}

export interface BackupStorageTargetDescriptor {
  readonly providerId: string
  readonly kind: BackupStorageKind
  readonly mode: BackupStorageMode
  readonly label: string
  readonly fingerprint: string
  readonly timeoutMs: number
  readonly capabilities: BackupStorageCapabilities
  readonly destination?: {
    readonly bucket?: string | null
    readonly container?: string | null
    readonly region?: string | null
    readonly prefix?: string | null
    readonly endpointHost?: string | null
    readonly host?: string | null
    readonly directoryName?: string | null
  }
}

export interface BackupStorageProbeResult {
  readonly ok: boolean
  readonly detail?: string
  readonly code?: BackupStorageDriverErrorCode
}

export interface BackupStorageDriverHost {
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
  readonly logger: BackupStorageDriverLogger
}

export interface BackupStorageDownloadOptions {
  readonly signal?: AbortSignal
  readonly maxDownloadBytes?: bigint
  readonly reserveBytes?: bigint
}

/** Strictly primitive-only runtime interface — manifest parsing lives in the Enterprise host */
export interface BackupStorageDriverInstance {
  readonly descriptor: BackupStorageTargetDescriptor
  storagePrefixForBackup(engineBackupId: string): string
  probe(operation: 'read' | 'write', signal?: AbortSignal): Promise<BackupStorageProbeResult>
  uploadFile(storagePrefix: string, relativePath: string, localPath: string, signal?: AbortSignal): Promise<void>
  verifyUploadedChunk?(
    storagePrefix: string,
    relativePath: string,
    expected: { sha256: string; cipherBytes: string },
    signal?: AbortSignal,
  ): Promise<boolean>
  listUploadedPaths(storagePrefix: string, signal?: AbortSignal): Promise<Set<string>>
  /** Single-file streaming download (returns null when file does not exist). Used for manifest.json, index.age, and streaming restore. */
  downloadFile(
    storagePrefix: string,
    relativePath: string,
    destPath: string,
    options?: BackupStorageDownloadOptions,
  ): Promise<{ bytes: bigint } | null>
  /** Full-artifact download into private stagingDir. For mode === 'local', returns the live archive directory in place (excluded from temp cleanup and maxDownloadBytes). */
  downloadArtifact(
    storagePrefix: string,
    stagingDir: string,
    options?: BackupStorageDownloadOptions,
  ): Promise<string>
  deleteArtifact(storagePrefix: string, signal?: AbortSignal): Promise<void>
  cleanupOrphanedUploads?(storagePrefix: string, signal?: AbortSignal): Promise<void>
  close?(): Promise<void>
}

export interface BackupStorageSettingsSchema<Settings> {
  safeParse(input: unknown):
    | { success: true; data: Settings }
    | { success: false; error: { issues: readonly { path: readonly (string | number)[]; message: string }[] } }
}

export interface BackupStorageDriverDefinition<Settings = unknown> {
  readonly contractVersion: typeof BACKUP_STORAGE_DRIVER_CONTRACT_VERSION
  readonly id: string
  readonly kind: BackupStorageKind
  readonly mode: BackupStorageMode
  readonly edition: BackupStorageEdition
  readonly settingsSchema: BackupStorageSettingsSchema<Settings>
  create(settings: Settings, host: BackupStorageDriverHost): Promise<BackupStorageDriverInstance> | BackupStorageDriverInstance
}

export interface BackupStorageProviderRegistration<Settings = unknown> {
  readonly contractVersion: typeof BACKUP_STORAGE_DRIVER_CONTRACT_VERSION
  readonly id: string
  readonly kind: BackupStorageKind
  readonly mode: BackupStorageMode
  readonly edition: BackupStorageEdition
  readonly packageName: string
  readonly requiredEnv: readonly BackupStorageEnvHint[]
  readonly load: () => Promise<BackupStorageDriverDefinition<Settings>>
  readonly settings: (env?: Record<string, string | undefined>) => unknown
}

export function defineBackupStorageDriver<Settings>(
  definition: BackupStorageDriverDefinition<Settings>,
): BackupStorageDriverDefinition<Settings>

export function defineBackupStorageProviderRegistration<Settings>(input: {
  packageMetadata: BackupStorageDriverPackageMetadata
  load: () => Promise<BackupStorageDriverDefinition<Settings>>
  settings: (env?: Record<string, string | undefined>) => unknown
  requiredEnv?: readonly BackupStorageEnvHint[]
}): BackupStorageProviderRegistration<Settings>
```

**Enterprise Host Adapter (`packages/enterprise/src/modules/backups/lib/storage.ts`):**
- `BackupArtifactStorage` adds `readonly mode: BackupStorageMode` alongside widened `readonly kind: BackupStorageKind` and keeps `readManifest(storagePrefix, signal?)` implemented in the Enterprise host by calling `driver.downloadFile(storagePrefix, 'manifest.json', tmpPath, { signal, maxDownloadBytes: BigInt(MAX_MANIFEST_BYTES) })` + `manifestSchema.parse`.
- `adaptDriverToBackupArtifactStorage(driver)` preserves 3rd-argument `downloadArtifact(prefix, stagingDir, signal?: AbortSignal)` compatibility while migrating all internal call sites (`runService`, `verifyService`, `deletionService`, `archiveLock`) to `storage.mode === 'remote'` and `driver.descriptor.timeoutMs`.
- When `storage.mode === 'local'`, `downloadArtifact` returns the live directory path in place and callers MUST NOT delete it in `finally` or enforce `--max-download-bytes`.

### 3. App Registration (`apps/mercato/src/providers/backup-storage.ts`)

```ts
import type { BackupStorageProviderRegistration } from '@open-mercato/shared/lib/backups/storage-driver'

// Optional Enterprise backup storage providers.
// Install the driver package you need, import `defineBackupStorageProviderRegistration`
// from '@open-mercato/shared/lib/backups/storage-driver', uncomment its entry below,
// run `yarn generate`, and set OM_BACKUP_STORAGE_PROVIDER=<id> on web, worker, and CLI hosts.
export const backupStorageProviders: readonly BackupStorageProviderRegistration[] = []
```

### 4. Four Concrete Example Drivers — Configuration & Security Rules

| Driver Package | Provider ID | Required Env Vars | Optional Env Vars | Transport & Security Details |
|---|---|---|---|---|
| `@open-mercato/enterprise-backup-storage-cloudflare-r2` | `open-mercato/cloudflare-r2` | `OM_BACKUP_R2_ACCOUNT_ID`, `OM_BACKUP_R2_BUCKET`, `OM_BACKUP_R2_ACCESS_KEY_ID`, `OM_BACKUP_R2_SECRET_ACCESS_KEY` | `OM_BACKUP_R2_PREFIX` (`backups`), `OM_BACKUP_R2_JURISDICTION` (`eu` \| `fedramp`), `OM_BACKUP_R2_ENDPOINT`, `OM_BACKUP_R2_TIMEOUT_MS` (`3600000`) | Zero external SDKs — uses kit's SigV4 client with `region: 'auto'`, `https://<accountId>[.<jurisdiction>].r2.cloudflarestorage.com`, path-style, 8 MiB multipart upload, `AbortMultipartUpload` cleanup. |
| `@open-mercato/enterprise-backup-storage-gcs` | `open-mercato/gcs` | `OM_BACKUP_GCS_BUCKET` | `OM_BACKUP_GCS_PREFIX` (`backups`), `OM_BACKUP_GCS_PROJECT_ID`, `OM_BACKUP_GCS_KEY_FILE` (`0600` non-symlink), `OM_BACKUP_GCS_ENDPOINT`, `OM_BACKUP_GCS_TIMEOUT_MS` (`3600000`) | Lazily imports `@google-cloud/storage` (new direct dep — maintainer sign-off in Phase 3). Supports ADC/Workload Identity when key file is omitted; validates `lstat` non-symlink + `0600` when set. Resumable streaming uploads, streaming SHA-256 verification, bounded `downloadFile`/`downloadArtifact`, prefix cleanup. |
| `@open-mercato/enterprise-backup-storage-azure-blob` | `open-mercato/azure-blob` | `OM_BACKUP_AZURE_CONTAINER` + (`OM_BACKUP_AZURE_ACCOUNT` or `OM_BACKUP_AZURE_CONNECTION_STRING`) | `OM_BACKUP_AZURE_PREFIX` (`backups`), `OM_BACKUP_AZURE_ACCOUNT_KEY`, `OM_BACKUP_AZURE_SAS_TOKEN`, `OM_BACKUP_AZURE_ENDPOINT`, `OM_BACKUP_AZURE_TIMEOUT_MS` (`3600000`) | Lazily imports `@azure/storage-blob` + `@azure/identity` (new direct deps — maintainer sign-off in Phase 4). Supports Managed Identity / `DefaultAzureCredential`, SAS, scrubbed connection string, or account key. 8 MiB `stageBlock` + `commitBlockList`, `manifest.json` last. |
| `@open-mercato/enterprise-backup-storage-ssh` | `open-mercato/ssh` | `OM_BACKUP_SSH_HOST`, `OM_BACKUP_SSH_USER`, `OM_BACKUP_SSH_REMOTE_DIR` (absolute), `OM_BACKUP_SSH_PRIVATE_KEY_FILE` (`0600`), `OM_BACKUP_SSH_KNOWN_HOSTS_FILE` (`0600`) | `OM_BACKUP_SSH_PORT` (`22`), `OM_BACKUP_SSH_PASSPHRASE_FILE` (`0600`), `OM_BACKUP_SSH_TIMEOUT_MS` (`3600000`) | **SFTP-only** via lazy-imported `ssh2` (new direct dep — maintainer sign-off in Phase 4; note optional native `cpu-features`; zero remote shell `exec()`). **Fail-closed host-key verification**: compares raw wire-format key `Buffer` (omitting `hostHash`) via `timingSafeEqual` against dedicated `0600` non-symlink `known_hosts` file (supporting `[host]:port` and `|1|` hashes; denies `@revoked` before accepting). Verifies `posix-rename@openssh.com` in `probe()`; writes `.tmp.<uuid>` (`0600`) then atomic `sftp.ext_openssh_rename`; verifies non-symlink remote dir via `sftp.realpath` + `sftp.lstat`. |

### 5. HTTP API Contract (`GET /api/backups/status` & `backupRunDtoSchema`)

Additive evolution of `backupStatusResponseSchema` (both `target.kind` and `destination.kind` use the **ADDITIVE-ONLY** `BACKUP_STORAGE_KINDS` enum so OpenAPI enums remain typed and existing `'s3' | 'directory'` monitors stay unchanged):

```ts
const backupStorageKindSchema = z.enum([
  'directory',
  's3',
  'cloudflare-r2',
  'gcs',
  'azure-blob',
  'ssh',
  'custom',
])

target: z
  .object({
    kind: backupStorageKindSchema,
    providerId: z.string().optional(),
    mode: z.enum(['local', 'remote']).optional(),
    label: z.string(),
    capabilities: z
      .object({
        multipartUpload: z.boolean(),
        chunkVerification: z.boolean(),
        orphanedUploadCleanup: z.boolean(),
        atomicManifestPublish: z.boolean(),
      })
      .optional(),
  })
  .nullable(),
destination: z
  .object({
    kind: backupStorageKindSchema.nullable(),
    providerId: z.string().nullable().optional(),
    mode: z.enum(['local', 'remote']).nullable().optional(),
    label: z.string().nullable(),
    bucket: z.string().nullable(),
    container: z.string().nullable().optional(),
    host: z.string().nullable().optional(),
    region: z.string().nullable(),
    prefix: z.string().nullable(),
    endpointHost: z.string().nullable(),
    directoryName: z.string().nullable(),
    encryptionAlgorithm: z.literal('age-x25519'),
    recipientCount: z.number().int(),
    recipientSetFingerprint: z.string().nullable(),
    verifyIdentityConfigured: z.boolean(),
    sourceServiceConfigured: z.boolean(),
  })
  .optional(),
foreignArchiveCount: z.number().int().optional(),
```

`backupRunDtoSchema` adds `storageProviderId: z.string().nullable().optional()` and `matchesActiveTarget: z.boolean().optional()`. Populate `matchesActiveTarget` on both run list and detail from the recorded and resolved fingerprints.

### 6. Standalone CLI Contract (`mercato-backup`)

All existing commands, local flags (`--output`, `--artifact`, `--workspace`, `--max-staging-bytes`), exit codes (`0/1/2/3/4/5/130/143`), and `schemaVersion: 1` JSON envelopes stay 100% backward-compatible.

**Recovery-host provider resolution (anchored, closed-table, zero cwd hijack):**
1. Built-in providers (`open-mercato/directory`, `open-mercato/s3`) resolve in-process without external loading.
2. When running inside an app checkout with `.mercato/generated/backup-storage-providers.generated.ts`, load the generated manifest via `dynamicLoader`.
3. On an isolated recovery host (no app manifest):
   - First-party IDs map via a **closed table** inside `lib/cliRemote.ts`:
     - `open-mercato/cloudflare-r2` → `@open-mercato/enterprise-backup-storage-cloudflare-r2`
     - `open-mercato/gcs` → `@open-mercato/enterprise-backup-storage-gcs`
     - `open-mercato/azure-blob` → `@open-mercato/enterprise-backup-storage-azure-blob`
     - `open-mercato/ssh` → `@open-mercato/enterprise-backup-storage-ssh`
   - Packages are resolved **only** via `createRequire(import.meta.url)` anchored inside the installed `@open-mercato/enterprise` package (never `process.cwd()`).
   - For every resolved external package directory (both `node_modules` and the CLI-flag-only `--storage-provider-module <abs-path>` escape hatch): enforce owner-only non-symlink custody checks (no group/world write, no symlinked package dir), read `<pkg>/package.json` statically, verify `contractVersion === 1`, `id === requestedId`, `@open-mercato/` scope for `open-mercato/*`, and verify all 3 Enterprise/commercial-rights flags **before** calling `import()`.

**Additive CLI flags:**
- `--storage-provider <id>` — overrides `OM_BACKUP_STORAGE_PROVIDER`.
- `--storage-provider-module <abs-path>` — **CLI-flag-only** (no env-var equivalent) escape hatch for custom third-party drivers on isolated recovery hosts, subject to full custody + static `package.json` checks before `import()`.
- `--artifact-id <backupId>` / `--storage-prefix <prefix>` — remote archive selector for `status`, `verify`, `preflight --operation restore|exercise`, `restore`, and `exercise`. Mutually exclusive with `--artifact <localDir>` (supplying both fails with `BACKUP_INVALID_ARGUMENTS`, exit code `2`). Rejects `..`, null bytes, and leading slashes.
- `--max-download-bytes <bytes>` — safety cap for full-artifact remote downloads into `<workspace>/remote-staging-<uuid>` (distinct from `--max-staging-bytes`, which stays 1 GiB for `pg_restore` schema inspection). Concrete default: `ceil(BigInt(manifest.totalCipherBytes) * 105n / 100n) + 65 MiB` (covering `manifest.json` + `index.age` + chunks), and passes configured `reserveBytes` through to `atomicStream` (never `0n`).

**Per-command remote behavior:**
- `configure`: strictly read-only and **never calls `import()`** on external drivers; prints resolved `storageProviderId`, `storageProviderSource` (`legacy-env` | `app-manifest` | `installation-package` | `cli-module`), static `requiredEnv` missing prerequisites, and non-fatal `warnings` when stale legacy env vars coexist with an explicit `OM_BACKUP_STORAGE_PROVIDER`.
- `preflight --operation create`: validates `--workspace` only (no `--output` required for `mode: 'remote'`) and calls `driver.probe('write')`.
- `preflight --operation restore|exercise`: calls `driver.probe('read')`, downloads **only** `manifest.json` and `index.age` via `driver.downloadFile()` into a private temp dir, validates `trustedManifestSha256`, inspects target DB, emits fresh `challenge`, and cleans up temp dir in `finally`.
- `create`: stages locally in `<workspace>/staging` (no `--output` required for remote providers), wires `CreateBackupOptions.chunkStorage` to `driver.uploadFile` / `driver.verifyUploadedChunk`, uploads remaining files with `index.age` then `manifest.json` last, emits additive `providerId` and `storagePrefix` in JSON output, and removes staging on success (retaining staging on upload error for `--resume`).
- `create --resume <backupId>`: validates local partial + workspace identity and checks `driver.listUploadedPaths(prefix)` to skip already-durable chunks (or performs upload-only resume if locally sealed).
- `status --artifact-id <backupId>`: downloads `manifest.json` (and `index.age` if `--identity-file` provided) via `driver.downloadFile()` to report remote archive status without downloading data chunks.
- `verify` / `restore` / `exercise`: for remote providers, downloads into `<workspace>/remote-staging-<uuid>` (enforcing `--max-download-bytes` and `reserveBytes`), runs `verifyBackup` / `restoreBackup` / `exerciseBackup`, and deletes temp staging in `finally`. For `mode: 'local'`, reads in place and skips temp deletion.

**Additive CLI error mapping (`BACKWARD_COMPATIBILITY.md` §13 — existing codes reused, new codes explicitly additive):**

| `BackupStorageDriverError.code` | Mapped `BackupError` code | Status | CLI exit code |
|---|---|---|---|
| `enterprise_required` | `BACKUP_ENTERPRISE_RIGHTS_REQUIRED` | Existing (`main.ts:92`) | `3` |
| `not_registered`, `incompatible_driver`, `invalid_settings`, `custody_permissions_unsafe`, `unsupported_server_extension` | `BACKUP_STORAGE_CONFIG_INVALID` | Additive | `3` |
| `host_key_mismatch`, `auth_failed`, `permission_denied` | `BACKUP_STORAGE_AUTH_FAILED` | Additive | `3` |
| `artifact_not_found`, `manifest_not_found` | `BACKUP_ARTIFACT_INTEGRITY_FAILED` | Existing | `4` |
| `staging_limit_exceeded` | `BACKUP_STORAGE_DOWNLOAD_LIMIT` | Additive | `4` |
| `upload_failed`, `download_failed`, `delete_failed`, `timeout`, `probe_failed` | `BACKUP_STORAGE_TRANSPORT_FAILED` | Additive (resumable) | `5` |

## 📝 UI/UX

Changes to `Settings → System → Backups` (`/backend/config/backups`) remain minimal, DS-compliant, and env-only:
1. **Target KPI & `BackupDestinationCard.tsx`**: generalized beyond `isS3`/`isDirectory` to render all `BackupStorageKind` values (`Cloudflare R2`, `Google Cloud Storage`, `Azure Blob Storage`, `SSH/SFTP`, `S3-compatible`, `Local directory`, `Custom provider`), displaying a monospace `providerId` badge, non-secret destination fields (`bucket` / `container` / `host` / `prefix` / `region` / `endpointHost`), and capability badges — never credentials.
2. **Dynamic Missing-Env Alert (`BackupsPageClient.tsx`)**: renders the active provider's sanitized `missing` env-var keys and localized descriptions from static `requiredEnv` / `envHints` (falling back to `defaultHint` for third-party drivers).
3. **Provider-Aware History & Foreign-Target Indicator (`BackupHistoryTable.tsx`)**: displays `storageProviderId` per row; labels foreign-fingerprint rows cleanly as `"Previous target"` without emitting a wrong restore command; shows `OM_BACKUP_STORAGE_PROVIDER=<providerId> mercato-backup restore --artifact-id <BACKUP_ID> ...` for active-provider rows (restore remains strictly CLI-only).

### Visual proposals (illustrative, non-binding)

- Current screen baseline (captured from live PR #11884 app): [current-01-backups-settings.png](assets/pluggable-backup-storage-providers/current-01-backups-settings.png)
- Proposed configured remote provider view (Cloudflare R2 + provider badge + dynamic CLI restore hint): [mockup-01-configured-provider.png](assets/pluggable-backup-storage-providers/mockup-01-configured-provider.png) ([HTML source](assets/pluggable-backup-storage-providers/mockup-01-configured-provider.html))
- Proposed unconfigured SSH/SFTP provider checklist view: [mockup-02-unconfigured-ssh-checklist.png](assets/pluggable-backup-storage-providers/mockup-02-unconfigured-ssh-checklist.png) ([HTML source](assets/pluggable-backup-storage-providers/mockup-02-unconfigured-ssh-checklist.html))

## 📝 Edge Cases & Failure Scenarios

| Failure Scenario | Affected Drivers | System Behavior & Operator Outcome |
|---|---|---|
| Unknown, changed, or `@revoked` SSH host key | `ssh` | Connection refused fail-closed before authentication (`host_key_mismatch`, exit code `3`). |
| Remote SSH server lacks `posix-rename@openssh.com` | `ssh` | `probe()` fails closed (`unsupported_server_extension`, exit code `3`) so retries cannot fail mid-upload on SFTP v3 non-overwrite rename. |
| Loose permissions (`0644`) or symlink on key / `known_hosts` / GCP key file | `ssh`, `gcs` | Refused fail-closed before reading file (`custody_permissions_unsafe`, exit code `3`); operator uses a dedicated `0600` custody file (not default `~/.ssh/known_hosts`). |
| Unregistered `OM_BACKUP_STORAGE_PROVIDER` or missing Enterprise / commercial-rights flags | All | Fail-closed (`not_registered` / `BACKUP_ENTERPRISE_RIGHTS_REQUIRED`, exit code `3`) before loading driver module; never falls back to `directory` or `s3`. |
| Explicit `OM_BACKUP_STORAGE_PROVIDER` set alongside stale `OM_BACKUP_S3_BUCKET` / `OM_BACKUP_OUTPUT_DIR` | All | Explicit provider wins; `configure` emits a non-fatal warning naming ignored legacy env vars. |
| Mid-upload network outage / 429 / 503 | All remote | Bounded exponential retry within `timeoutMs`; after exhaustion, sealed local staging is retained and run marked `failed` (`resumable: true`, `upload_failed`) for upload-only resume. |
| Orphaned multipart uploads / uncommitted blocks / `.tmp.*` files | `s3`, `cloudflare-r2`, `azure-blob`, `ssh` | `cleanupOrphanedUploads` aborts incomplete uploads or removes `.tmp.*` files during delete/retention; `manifest.json` is never published until all chunks succeed. |
| Remote archive exceeds `--max-download-bytes` or disk reserve during CLI `verify`/`restore` | All remote | `downloadArtifact` aborts fail-closed (`BACKUP_STORAGE_DOWNLOAD_LIMIT`, exit code `4`) and cleans up temp staging in `finally`. Local `mode: 'local'` archives are read in place and never deleted in `finally`. |
| Operator switches `OM_BACKUP_STORAGE_PROVIDER` (or R2 endpoint override) while prior archives exist | All | `storage_target_fingerprint` mismatch protects older runs from deletion/corruption, excludes them from active-target freshness, and avoids emitting wrong restore commands. |
| Azure connection string or SAS URL appears in transport error | `azure-blob` | `BackupStorageDriverError` scrubs `AccountKey=`, `SharedAccessSignature=`, URL userinfo, and `sig=` query params before logging/emitting. |

## 📝 Risks & Impact Review

### Migration & Backward Compatibility (`BACKWARD_COMPATIBILITY.md`)

- **§2 Types & Interfaces (STABLE):** `@open-mercato/shared/lib/backups/storage-driver` is primitive-only with zero Enterprise imports; `BackupArtifactStorage` adds `mode` alongside widened `kind` and preserves 3rd-arg `AbortSignal` compatibility via adapter shim.
- **§3 Function Signatures (STABLE):** Existing `resolveBackupConfig`, `createBackupArtifactStorage`, `backupTargetFingerprint`, and `lib/engine/*` signatures remain backward-compatible.
- **§7 API Routes (STABLE):** `GET /api/backups/status` keeps `'s3'` / `'directory'` in the ADDITIVE-ONLY `kind` enum on both `target` and `destination`, adding optional `providerId`, `mode`, `capabilities`, `container`, `host`, and `foreignArchiveCount`.
- **§8 Database Schema (ADDITIVE-ONLY):** Single nullable column `storage_provider_id` on `backup_runs`; zero-downtime reversible rollback.
- **§13 CLI Commands (STABLE):** Existing `mercato-backup` flags, `BACKUP_ENTERPRISE_RIGHTS_REQUIRED`, exit codes, and `schemaVersion: 1` JSON envelopes stay unchanged; remote flags and `BACKUP_STORAGE_*` codes are strictly additive.
- **§14 Generated Files (STABLE):** Additive `.mercato/generated/backup-storage-providers.generated.ts`; existing generators untouched.
- **Template Sync (`create-app`):** `scripts/template-sync.ts` ALREADY tracks `'providers'` in `SYNC_FOLDERS`, so `yarn template:sync:fix` syncs `src/providers/backup-storage.ts` automatically. `src/bootstrap-common.ts` is not in `SYNC_ROOT_FILES`; Phase 1 mirrors the `setBackupStorageProviderManifestLoader` line in both `apps/mercato/src/bootstrap-common.ts` and `packages/create-app/template/src/bootstrap-common.ts` (matching existing KMS wiring at lines 35/44) and mirrors `.env.example` comments. Modifying `SYNC_ROOT_FILES` itself requires maintainer sign-off (`Ask First`).

### Direct Production Dependency Sign-Off (`AGENTS.md` → `Ask First`)

All optional driver dependencies are scoped strictly to their respective `private: true` opt-in driver packages (never installed in `apps/mercato` or `create-app/template` by default) and lazily `await import()`ed inside `create()`:

| Package | New Direct Dependency | Lockfile Status Today | Target Phase / Sign-Off Gate |
|---|---|---|---|
| `@open-mercato/enterprise-backup-storage-cloudflare-r2` | *(none — zero external deps)* | — | Phase 3 |
| `@open-mercato/enterprise-backup-storage-gcs` | `@google-cloud/storage` | Transitive only (via `firebase-admin`) | Phase 3 — maintainer sign-off |
| `@open-mercato/enterprise-backup-storage-azure-blob` | `@azure/storage-blob`, `@azure/identity` | `@azure/storage-blob` new; `@azure/identity` used in `enterprise-queue-azure-storage` | Phase 4 — maintainer sign-off |
| `@open-mercato/enterprise-backup-storage-ssh` | `ssh2` *(optional native `cpu-features`)* | Transitive only (tooling) | Phase 4 — maintainer sign-off |

### Risks & Verification Governance

| Risk | Severity | Mitigation | Residual Risk |
|---|---|---|---|
| Recovery-host module hijacking via `node_modules` or env injection | Critical (mitigated) | No env-var path loader; closed first-party ID → package table anchored via `createRequire(import.meta.url)` inside `@open-mercato/enterprise` (never `process.cwd()`); owner-only non-symlink custody checks on resolved package dir + static `package.json` validation + 3-flag rights gate before `import()`; `configure` never calls `import()`. | Low |
| Mock-only testing masking real cloud/SFTP protocol quirks | Medium | Every driver ships both mocked unit tests AND a `test:containers` conformance script (`fake-gcs-server`, Azurite, OpenSSH container, MinIO/R2-compat). Live cloud identity profiles (GCS Workload Identity, Azure Managed Identity, live Cloudflare R2) are marked unverified in the docs matrix until live-sandbox runs are recorded. | Low |

## 📋 Phasing (1 independently mergeable PR per phase)

- **Prerequisite:** Merge PR #11884 (`feat/admin-panel-backups`) to `main`.
- **Phase 1 (PR 1) — Primitive-Only OSS Contract, Private Kit, Generator & Backups Module Generalization:** Ships `@open-mercato/shared/lib/backups/storage-driver`, `@open-mercato/enterprise-backup-storage-kit`, generator + `dynamicLoader` + `apps/mercato` & `create-app/template` sync, built-in `directory`/`s3` wrappers, `backup_runs.storage_provider_id`, foreign-target freshness handling, and remote-mode generalization across workers & status API (`target` + `destination`).
- **Phase 2 (PR 2) — Standalone `mercato-backup` CLI Remote Orchestration:** Ships installation-anchored recovery-host provider loader (static `configure` with zero `import()`) and remote `preflight`/`create`/`status`/`verify`/`restore`/`exercise` support (with `downloadFile` lightweight preflight and concrete `--max-download-bytes` + `reserveBytes`).
- **Phase 3 (PR 3) — Cloudflare R2 & Google Cloud Storage Drivers:** Ships `@open-mercato/enterprise-backup-storage-cloudflare-r2` and `@open-mercato/enterprise-backup-storage-gcs` (after dependency sign-off) with conformance & emulator (`fake-gcs-server`) suites.
- **Phase 4 (PR 4) — Azure Blob Storage & SSH/SFTP Drivers:** Ships `@open-mercato/enterprise-backup-storage-azure-blob` and `@open-mercato/enterprise-backup-storage-ssh` (after dependency sign-off; SFTP-only, `posix-rename@openssh.com`, fail-closed `known_hosts`) with conformance & container (`Azurite`, OpenSSH) suites.
- **Phase 5 (PR 5) — Admin UI Polish, Integration Tests, Official Operator Docs & Delta Archive:** Updates `BackupKpiRow`, `BackupDestinationCard`, `BackupsPageClient`, `BackupHistoryTable`, 5-locale i18n, isolated-fixture Playwright tests, official create/restore operator docs across all 6 targets, extended-spec changelogs, and archives the Delta capability file.

## 📋 Implementation Plan

### Phase 1: Primitive-Only OSS Contract, Private Kit, Generator & Module Generalization (PR 1)

1. **1.1 Verify PR #11884 baseline & commit characterization tests:** Confirm PR #11884 is merged on `main`; add characterization assertions in `packages/enterprise/src/modules/backups/__tests__/{config-freshness,storage,run-worker,verify-resume}.test.ts` pinning implicit S3/directory resolution, `backupTargetFingerprint` byte-exactness, `downloadArtifact(prefix, dir, signal)` signature, and `GET /api/backups/status` (`target` + `destination`). Run green and commit alone.
2. **1.2 Add primitive-only OSS driver contract (`@open-mercato/shared/lib/backups/storage-driver`):** Implement full Contract v1 types (`BackupStorageKind`, `BackupStorageDriverErrorCode`, `BackupStorageEnvHint`, `BackupStorageDriverDefinition`, `BackupStorageProviderRegistration`, `BackupStorageDriverInstance` with `downloadFile` and no `Manifest` import), `defineBackupStorageDriver`, `defineBackupStorageProviderRegistration`, `BackupStorageDriverError` (URL/SAS/Azure connection-string scrubbing), and manifest loader hooks, plus unit tests in `packages/shared`.
3. **1.3 Create private `@open-mercato/enterprise-backup-storage-kit`:** Scaffold `packages/enterprise-backup-storage-kit/` (`private: true`, `access: restricted`) with reusable `describeBackupStorageDriverContract()` conformance suite, SigV4 streaming client, canonical path containment, streaming SHA-256 verifier, and `0600` non-symlink custody validator. Build & test cleanly.
4. **1.4 Wire CLI generator, `dynamicLoader`, and `apps/mercato` ↔ `create-app/template` sync:** Add `packages/cli/src/lib/generators/backup-storage-providers.ts`, register it in `packages/cli/src/lib/generators/index.ts`, `packages/cli/src/mercato.ts`, `generate-watch-{runner,structure}.ts`, and update `packages/cli/src/__tests__/mercato.test.ts`; add `loadBackupStorageProviderManifestFromAppRoot()` in `packages/shared/src/lib/bootstrap/dynamicLoader.ts`; add `apps/mercato/src/providers/backup-storage.ts` and sync via `yarn template:sync:fix`; mirror `setBackupStorageProviderManifestLoader` in both `apps/mercato/src/bootstrap-common.ts` and `packages/create-app/template/src/bootstrap-common.ts` plus `.env.example` comments.
5. **1.5 Generalize `packages/enterprise/src/modules/backups/` to `BackupStorageDriverInstance`:** Implement `lib/storageHost.ts` (enforcing `OM_ENABLE_ENTERPRISE_MODULES && OM_ENABLE_ENTERPRISE_MODULES_BACKUPS`, Enterprise `readManifest` via `downloadFile('manifest.json')` + `MAX_MANIFEST_BYTES` + `manifestSchema.parse`, explicit-over-legacy precedence, wrapping built-in `open-mercato/directory` and `open-mercato/s3` with identical legacy fingerprints), add `mode` to `BackupArtifactStorage` + adapter shim, add nullable `storage_provider_id` column + migration on `backup_runs`, exclude foreign-fingerprint runs from active-target freshness, migrate `'s3'` branches in `runService`, `verifyService`, `deletionService`, and `archiveLock` to `mode === 'remote'` / `descriptor.timeoutMs`, and widen `GET /api/backups/status` (`target` + `destination` enums + `container`/`host`/`foreignArchiveCount`). Verify all unit tests & `yarn build:app` pass.

### Phase 2: Standalone `mercato-backup` CLI Remote Orchestration (PR 2)

6. **2.1 Implement installation-anchored recovery-host provider loader (`lib/cliRemote.ts`):** Keep `configure` strictly static (zero `import()`); for active commands enforce all 3 gates (`BACKUP_ENTERPRISE_RIGHTS_REQUIRED`, exit code `3`) before external lookup; resolve built-ins, app manifest, or closed first-party ID → `@open-mercato/enterprise-backup-storage-*` packages via `createRequire(import.meta.url)` inside `@open-mercato/enterprise` (never `process.cwd()`), with owner-only non-symlink custody checks and static `package.json` validation before `import()`. Test in an isolated temp dir with a decoy cwd `node_modules` verifying refusal.
7. **2.2 Wire remote orchestration into `mercato-backup` CLI (`lib/engine/cli/main.ts`):** Add `--storage-provider`, `--storage-provider-module`, `--artifact-id`, `--storage-prefix`, and `--max-download-bytes` (default `ceil(totalCipherBytes * 1.05) + 65 MiB`, passing `reserveBytes` to `atomicStream`); implement remote `configure` (with stale legacy-env warnings), `preflight` (lightweight `downloadFile`), `create` (workspace staging + `chunkStorage` + manifest last), `create --resume`, `status`, `verify`, `restore`, and `exercise` (keeping `mode: 'local'` in-place and exempt from temp cleanup). Verify existing CLI tests + new remote round-trip & limit-enforcement tests pass.

### Phase 3: Cloudflare R2 & Google Cloud Storage Drivers (PR 3)

8. **3.1 Implement `@open-mercato/enterprise-backup-storage-cloudflare-r2`:** Zero-SDK driver using kit's SigV4 client (`region: 'auto'`, account/jurisdiction/override endpoint normalization included in fingerprint, 8 MiB multipart, `AbortMultipartUpload` cleanup, static `requiredEnv`). Pass `describeBackupStorageDriverContract`, unit tests, and S3-compat container test.
9. **3.2 Implement `@open-mercato/enterprise-backup-storage-gcs`:** Obtain maintainer sign-off for direct `@google-cloud/storage` dependency; implement lazy-loaded driver supporting ADC/Workload Identity and `0600` non-symlink key file, resumable uploads, `downloadFile`/`downloadArtifact` with `reserveBytes`, streaming SHA-256 verify, and prefix cleanup. Pass `describeBackupStorageDriverContract`, mocked unit tests (including loose-permission & symlink refusal), and `test:containers` against `fake-gcs-server`.

### Phase 4: Azure Blob Storage & SSH/SFTP Drivers (PR 4)

10. **4.1 Implement `@open-mercato/enterprise-backup-storage-azure-blob`:** Obtain maintainer sign-off for direct `@azure/storage-blob` + `@azure/identity` dependencies; implement lazy-loaded driver (Managed Identity, SAS, scrubbed connection string, account key; 8 MiB `stageBlock` + `commitBlockList`; `manifest.json` last). Pass `describeBackupStorageDriverContract`, mocked unit tests (including connection-string & SAS redaction), and `test:containers` against Azurite.
11. **4.2 Implement `@open-mercato/enterprise-backup-storage-ssh`:** Obtain maintainer sign-off for direct `ssh2` dependency; implement lazy-loaded SFTP-only driver with raw-key `timingSafeEqual` `known_hosts` verification (`[host]:port`, `|1|` hashes, `@revoked` deny-first), `0600` non-symlink custody checks, `probe()` verifying `posix-rename@openssh.com`, atomic `.tmp.<uuid>` → `ext_openssh_rename`, and `sftp.realpath` + `lstat` remote containment. Pass `describeBackupStorageDriverContract`, unit tests (host-key mismatch, `@revoked`, symlink/path traversal refusal), and `test:containers` against an OpenSSH Docker container.

### Phase 5: Admin UI, Integration Tests, Official Docs & Delta Archive (PR 5)

12. **5.1 Admin UI updates & 5-locale i18n:** Update `BackupKpiRow.tsx`, `BackupDestinationCard.tsx` (handling all `BackupStorageKind` variants + `container`/`host`), `BackupsPageClient.tsx` (static `requiredEnv` hints with third-party `defaultHint` fallback), `BackupHistoryTable.tsx` (foreign-target badge + accurate per-row restore hint), `types.ts`, and `i18n/{en,de,es,ko,pl}.json`. Verify `yarn i18n:check-sync`, `yarn i18n:check-usage`, and DS compliance.
13. **5.2 Integration tests (`TC-BACKUPS-PROVIDERS-001..003`):** Add unit/API tests covering provider switching, foreign-target freshness exclusion, and fingerprint protection (delete is refused with the new target, succeeds after restoring the matching target, and still refuses the newest completed run) plus Playwright integration specs run against an isolated configured-provider fixture server verifying: (a) Target KPI & `BackupDestinationCard` provider badge + dynamic CLI restore hint, (b) unconfigured external provider dynamic missing-env checklist without secrets, and (c) legacy `directory` backward compatibility.
14. **5.3 Official operator docs for creating & restoring across all providers:** Expand `apps/docs/docs/deployment/enterprise-backup-recovery.mdx` with provider registration instructions (`apps/mercato/src/providers/backup-storage.ts` + `yarn generate`), env-var tables, live-cloud verification status matrix, foreign-target cleanup runbook, and step-by-step create/verify/restore runbooks for Directory, AWS S3, Cloudflare R2, Google Cloud Storage, Azure Blob Storage, and SSH/SFTP (both Admin UI and standalone `mercato-backup` CLI).
15. **5.4 Full validation gate, extended-spec changelogs & Delta archive:** Run full `validation.commands` with `OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=true`, verify `yarn template:sync` + `bootstrap-common.ts` parity, append changelog notes to `.ai/specs/enterprise/2026-11-06-cli-backup-restore.md` and `.ai/specs/enterprise/2026-11-25-admin-panel-backups.md`, and archive the Delta section into `.ai/specs/enterprise/capabilities/backup-storage-providers.md`.

## Changelog

- **2026-12-08:** Initial autonomous specification authored via `om-auto-write-spec` extending `2026-11-06-cli-backup-restore.md` and `2026-11-25-admin-panel-backups.md`.
- **2026-12-08:** Addressed fresh-context adversarial spec review (OSS contract split, env-var RCE removal, explicit `Blocked by: PR #11884`, 3-flag Enterprise CLI gating, `downloadFile` + `--max-download-bytes`, SFTP-only `posix-rename@openssh.com` + `@revoked` `known_hosts`, Azure connection-string redaction, 5-PR phasing, container conformance).
- **2026-12-08:** Addressed independent Claude Code architectural review (13 findings): removed `Manifest` import from OSS contract (moved `readManifest` to Enterprise host); made `configure` strictly static via `package.json`/registration `requiredEnv` (zero `import()`); anchored standalone recovery lookup to `createRequire(import.meta.url)` inside `@open-mercato/enterprise` with closed first-party ID map and package-dir custody checks; added complete `BackupStorageDriverDefinition`/`Registration`/`ErrorCode` types; widened `target.kind` & `destination.kind` as an ADDITIVE-ONLY enum + `container`/`host` + `BackupDestinationCard`; added `mode` to `BackupArtifactStorage` & protected local `downloadArtifact` from temp cleanup; listed all direct deps (`@google-cloud/storage`, `@azure/storage-blob`, `@azure/identity`, `ssh2`) for `Ask First` sign-off; aligned `template-sync.ts` coverage; fixed foreign-target freshness & restore-hint handling; added `endpointHost` to R2 fingerprint; aligned `BACKUP_ENTERPRISE_RIGHTS_REQUIRED`, concrete `--max-download-bytes` default + `reserveBytes`, and explicit-over-legacy provider precedence.
- **2026-12-08:** Resolved PR #11945 review feedback by documenting the authenticated maintenance procedure for prior-target archive deletion, including fingerprint verification, newest-completed protection, and queued deletion completion.
- **2026-12-08:** Addressed PR #11973 review feedback. Check the disk reserve before each staged write, fingerprint the Azure connection-string destination, and enforce GCS transport deadlines and cancellation for pending requests and streams.
- **2026-12-14:** Extended with declarative env-only multi-destination registry (`OM_BACKUP_DESTINATIONS` + scoped `OM_BACKUP_DEST_<KEY>_*` env projection), per-destination scheduling, FIFO single-flight queuing, per-destination retention safety floors, and CLI `--destination` support (see `.ai/specs/enterprise/2026-12-08-multi-destination-backups-and-schedules.md` and `.ai/specs/enterprise/capabilities/multi-destination-backups-and-schedules.md`).
