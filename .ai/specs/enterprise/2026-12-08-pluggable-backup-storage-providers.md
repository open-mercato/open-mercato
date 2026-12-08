# Pluggable Backup Storage Providers (UI & CLI)

Extends: .ai/specs/enterprise/2026-11-06-cli-backup-restore.md
Extends: .ai/specs/enterprise/2026-11-25-admin-panel-backups.md
Blocked by: PR #11884 (`feat/admin-panel-backups` — must merge to `main` before Phase 1 starts)

## 📝 TLDR

Enterprise operators deploying Open Mercato across multi-cloud or self-hosted infrastructure need encrypted backups to target destinations beyond AWS S3 and local directories — specifically **SSH/SFTP**, **Azure Blob Storage**, **Cloudflare R2**, and **Google Cloud Storage** — using the same declarative provider registration pattern already established for `cache`, `queue`, and `kms` (`apps/mercato/src/providers/*`). Today (on PR #11884), Admin-Panel Backups hardcode a closed `'s3' | 'directory'` target union inside `packages/enterprise/src/modules/backups/lib/storage.ts`, and the standalone `mercato-backup` CLI only operates on local filesystem directories. This specification proposes a contract-versioned **Backup Storage Driver contract** (`@open-mercato/shared/lib/backups/storage-driver`), a private Enterprise driver authoring kit (`@open-mercato/enterprise-backup-storage-kit`), an app-owned `src/providers/backup-storage.ts` registry + `yarn generate` manifest shared across the web app, workers, and CLI (plus a hardened, bootstrap-free recovery-host loader for `mercato-backup`), and four first-party Enterprise driver packages (`cloudflare-r2`, `gcs`, `azure-blob`, `ssh`) that work identically for UI-triggered/scheduled backups and standalone CLI create/verify/restore/exercise workflows.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Rationale | Confirm? |
|---|---|---|---|---|
| Q1 | Keep the driver contract, CLI/UI generalization, and all four example drivers (`cloudflare-r2`, `gcs`, `azure-blob`, `ssh`) in one phased spec or split them? | **One phased spec mapped to 5 independently mergeable PRs** (Phase 1: contract + generator + module generalization → Phase 2: CLI remote orchestration → Phase 3: Cloudflare R2 + GCS → Phase 4: Azure Blob + SSH/SFTP → Phase 5: UI + docs + archive). | Explicitly requested together so the contract is validated against four heterogeneous protocols while keeping every PR reviewable and independently shippable. | reversible |
| Q2 | How should the contract and driver packages split across OSS vs Enterprise boundaries without breaking `create-app` / published `@open-mercato/enterprise`? | **OSS contract subpath** (`@open-mercato/shared/lib/backups/storage-driver`) consumed by `cli`, `shared`, `enterprise`, `apps/mercato`, and `create-app/template`; **private Enterprise kit & driver packages** (`@open-mercato/enterprise-backup-storage-{kit,cloudflare-r2,gcs,azure-blob,ssh}`, `edition: 'enterprise'`) consumed only by opt-in Enterprise driver deployments. | Matches `kms-driver.ts` and `queue/driver.ts` + `enterprise-queue-*`: zero dependency from non-private packages onto `private: true` Enterprise packages, and empty `src/providers/backup-storage.ts` stays a no-op when Enterprise backups are disabled. | reversible |
| Q3 | Should the SSH/SCP provider use native `ssh2` SFTP streaming or shell out / support legacy SCP? | **SFTP-only via native `ssh2`** requiring `posix-rename@openssh.com` for atomic overwrite, with **mandatory pinned `known_hosts` verification** (`0600` non-symlink file, raw wire-key match, `@revoked` deny-first, fail-closed). Legacy SCP shell-exec is omitted from v1. | Eliminates remote shell-injection surface completely, guarantees atomic overwrite on retry/resume, and reuses `ssh2` already in `yarn.lock`. | reversible |
| Q4 | How should the bootstrap-free `mercato-backup` CLI resolve external provider packages on an isolated disaster-recovery host without `.mercato/generated/`? | **Fail-closed two-tier resolution**: built-in `open-mercato/directory` + `open-mercato/s3` always available; app-checkout manifest loaded when present; on isolated recovery hosts, resolve bare npm packages from installation `node_modules` (statically validating `<pkg>/package.json` metadata and commercial-rights gate **before** `import()`). No `OM_BACKUP_STORAGE_PROVIDER_MODULE` env-var path loader; an optional CLI-flag-only `--storage-provider-module <abs-path>` requires `0700`/`0600` non-symlink custody validation + static `package.json` check before `import()`. | Prevents env-injection arbitrary code execution on recovery hosts holding DB credentials and `age` decryption identities while keeping `mercato-backup` bootstrap-free. | reversible |
| Q5 | Should target selection or provider credentials become editable in the Admin UI? | **No — remain strictly env-only** (`OM_BACKUP_STORAGE_PROVIDER` + provider env vars). UI displays active provider badge, non-secret label, destination details, capabilities, dynamic missing-env checklist, and provider-aware CLI restore snippet. | Preserves the security invariant from prior specs (no credentials/secrets in DB, API, or browser; instance-level custody stays in the operator's secret manager). | reversible |
| Q6 | How should `GET /api/backups/status` represent new providers without breaking existing uptime monitors? | **Additive widening**: preserve `target.kind: 's3' \| 'directory'` for legacy targets, allow additive driver slugs (`'cloudflare-r2'`, `'gcs'`, `'azure-blob'`, `'ssh'`), and add optional `providerId`, `mode: 'local' \| 'remote'`, `capabilities`, and `storageProviderId` fields. | Zero breaking change under `BACKWARD_COMPATIBILITY.md` §7 for existing S3/directory monitors. | reversible |

## 📝 Problem Statement

Open Mercato already solves configurable infrastructure adapters cleanly for three other subsystems:
- **Cache** (`apps/mercato/src/providers/cache.ts` → `@open-mercato/cache-provider-*`)
- **Queue** (`apps/mercato/src/providers/queue.ts` → `@open-mercato/enterprise-queue-{kit,azure-storage,gcp-pubsub,rabbitmq,sqs}`)
- **KMS** (`apps/mercato/src/providers/kms.ts` → `@open-mercato/kms-driver-vault`, with `defineKmsDriverRegistration` in `@open-mercato/shared/lib/encryption/kms-driver.ts`, `openMercato.kmsDriver` metadata, lazy `load()`, sanitized Zod settings validation, edition gating, and `yarn generate` manifest wiring)

By contrast, Enterprise Backups has two structural gaps:
1. **Closed target set in Admin-Panel Backups (PR #11884):** `packages/enterprise/src/modules/backups/lib/storage.ts`, `lib/config.ts`, `lib/runService.ts`, `lib/verifyService.ts`, `lib/deletionService.ts`, `lib/archiveLock.ts`, and `lib/apiSchemas.ts` hardcode `'s3' | 'directory'`. Teams on Azure, GCP, Cloudflare R2, or SSH/SFTP backup hosts cannot plug in native drivers (such as Azure Managed Identity, GCP Workload Identity, R2-tuned multipart/jurisdiction defaults, or pinned-host-key SFTP) without forking `packages/enterprise`.
2. **No remote storage support in `mercato-backup` CLI:** `packages/enterprise/src/modules/backups/lib/engine/cli/main.ts` only accepts local POSIX paths (`--output`, `--artifact`). Operators restoring an Admin UI backup from S3 (or any remote store) must manually sync objects to local disk with external tools (`aws s3 sync`, `azcopy`, `gsutil`, `rsync`) before running `mercato-backup verify` or `mercato-backup restore`, and CLI-created backups cannot stream directly to remote destinations.

## 📝 Prior spec drift

Before designing this extension, prior specs were audited against `origin/main` and unmerged prerequisite PR #11884 (`feat/admin-panel-backups`):

| Prior spec | Section | What the spec says | Current code state |
|---|---|---|---|
| `.ai/specs/enterprise/2026-11-06-cli-backup-restore.md` | CLI & Engine Storage | Engine operates on local directories; object-storage orchestration lives outside `lib/engine/`. | Matches `origin/main` (`lib/engine/{create,verify,restore,exercise,status}.ts`, `lib/engine/cli/main.ts`). `main.ts` has zero remote storage orchestration and requires `--output` / `--artifact` local paths. |
| `.ai/specs/enterprise/2026-11-25-admin-panel-backups.md` | Target Storage & Status API | `BackupArtifactStorage` with S3 + directory targets; `GET /api/backups/status` returns `target: { kind, label }`. | Being delivered in **open PR #11884** (not yet merged on `origin/main`): adds `lib/{storage,config,storageTarget,runService,verifyService,deletionService,archiveLock,apiSchemas}.ts` and `CreateBackupOptions.chunkStorage`, branching on `kind === 's3'`. Phase 1 of this spec starts after PR #11884 merges. |

## 📝 Proposed Solution

### Architecture summary

Introduce a **versioned, pluggable Backup Storage Provider system** matching Open Mercato's `kms` + `enterprise-queue-*` layering, shared identically by the web app, backup queue workers, and standalone `mercato-backup` CLI:

1. **Zero-Dependency OSS Driver Contract (`@open-mercato/shared/lib/backups/storage-driver`)**:
   - Owns `BACKUP_STORAGE_DRIVER_CONTRACT_VERSION = 1`, `BackupStorageDriverDefinition<Settings>`, `BackupStorageDriverInstance`, `BackupStorageProviderRegistration`, `BackupStorageDriverHost`, `defineBackupStorageDriver()`, `defineBackupStorageProviderRegistration()`, `BackupStorageDriverError` (with URL/connection-string/SAS secret scrubbing), and manifest loader hooks (`setBackupStorageProviderManifestLoader`, `readBackupStorageProviderManifest`).
   - Safely imported by `@open-mercato/cli`, `@open-mercato/shared`, `@open-mercato/enterprise`, `apps/mercato`, and `packages/create-app/template` with zero dependency on any `private: true` package.
2. **Private Enterprise Driver Authoring Kit (`@open-mercato/enterprise-backup-storage-kit`)**:
   - `private: true` (`access: restricted`), consumed **only** by `private: true` `@open-mercato/enterprise-backup-storage-*` driver packages.
   - Provides the reusable `describeBackupStorageDriverContract()` conformance Jest suite, shared SigV4 streaming client (for R2 and custom S3-compatible drivers), canonical path-containment helpers, streaming SHA-256 verifier, and `0600` non-symlink custody-file validator.
3. **App-Owned Provider Registry (`apps/mercato/src/providers/backup-storage.ts`) + Generator**:
   - Mirrors `apps/mercato/src/providers/kms.ts`: static, side-effect-free `backupStorageProviders` array (empty by default with commented opt-in examples, importing only from `@open-mercato/shared/lib/backups/storage-driver`).
   - New generator `packages/cli/src/lib/generators/backup-storage-providers.ts` emits `.mercato/generated/backup-storage-providers.generated.ts` during `yarn generate` (empty `[]` when absent).
   - Wired into `apps/mercato/src/bootstrap-common.ts` (and mirrored into `packages/create-app/template/src/bootstrap-common.ts`) for Next.js, and into `packages/shared/src/lib/bootstrap/dynamicLoader.ts` for Node workers and app-checkout CLI runs.
   - Selected via **`OM_BACKUP_STORAGE_PROVIDER=<namespace>/<name>`**. When unset, legacy `OM_BACKUP_S3_BUCKET` → built-in `open-mercato/s3` and `OM_BACKUP_OUTPUT_DIR` → built-in `open-mercato/directory` continue working with identical behavior and target fingerprints.
4. **Hardened Bootstrap-Free Standalone CLI Resolution + Remote Orchestration**:
   - `mercato-backup` enforces all three commercial-rights gates (`OM_ENABLE_ENTERPRISE_MODULES`, `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS`, `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED`) **before** any external driver resolution or `import()`.
   - Resolves built-in `open-mercato/directory` + `open-mercato/s3`, app-checkout manifests when present, or bare npm package specifiers installed in `node_modules` (statically validating `<pkg>/package.json` metadata before `import()`).
   - Extends `configure`, `preflight`, `create`, `status`, `verify`, `restore`, and `exercise` with additive remote flags (`--storage-provider`, `--artifact-id`, `--storage-prefix`, `--max-download-bytes`). Uses single-file `downloadFile` so `preflight --operation restore` downloads only `manifest.json` + `index.age` (not multi-GB archives).
5. **Four First-Party Enterprise Drivers**:
   - `@open-mercato/enterprise-backup-storage-cloudflare-r2` (`open-mercato/cloudflare-r2`)
   - `@open-mercato/enterprise-backup-storage-gcs` (`open-mercato/gcs`)
   - `@open-mercato/enterprise-backup-storage-azure-blob` (`open-mercato/azure-blob`)
   - `@open-mercato/enterprise-backup-storage-ssh` (`open-mercato/ssh`)

### Domain research & alternatives considered

Benchmarked against **pgBackRest**, **WAL-G**, **Restic**, and **Borg**:
- **Adopted:**
  - *pgBackRest / WAL-G*: Single abstract storage interface (`put`, `get`, `downloadFile`, `list`, `remove`, `probe` + manifest-last publication) shared identically by automated runs and operator recovery CLIs; native cloud identity auth (Azure Managed Identity / GCP Workload Identity / AWS IAM) alongside static credentials; strict isolation from tenant app-file storage.
  - *Restic / Borg*: First-class SFTP backend using native protocol calls (zero remote shell exec), strict pinned `known_hosts` verification, and atomic temp-file-rename publication.
- **Intentionally skipped:**
  - *Cross-provider multi-target fan-out in v1*: Adds partial-failure ambiguity to single-flight and retention; operators needing multi-region replication should use bucket-level replication (S3 CRR, GCS dual-region, Azure GRS).
  - *DB-stored credentials or UI target switcher*: Keeping credentials out of Postgres preserves disaster-recovery isolation when the database itself is lost or compromised.
  - *Reusing `@open-mercato/storage-s3` (Integration Marketplace attachment storage)*: Attachment storage is tenant-scoped and configured in the DB; instance backups must remain recoverable when the DB is unavailable.

## 📝 Delta

### Capability: backup-storage-providers

#### ADDED Requirement: Pluggable Backup Storage Provider Contract, Gating, and Registry
The system SHALL allow deployments to register and select switchable backup storage drivers through `src/providers/backup-storage.ts`, `yarn generate` (`.mercato/generated/backup-storage-providers.generated.ts`), and `OM_BACKUP_STORAGE_PROVIDER=<namespace>/<name>`, statically validating `openMercato.backupStorageDriver` metadata (`contractVersion: 1`, `id`, `edition`) and enforcing Enterprise activation gates (`OM_ENABLE_ENTERPRISE_MODULES && OM_ENABLE_ENTERPRISE_MODULES_BACKUPS` in web/workers; plus `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED` in non-`configure` CLI commands) before calling `settings()`, `load()`, or `create()`.

##### Scenario: Select a registered Enterprise backup storage provider
- WHEN `OM_BACKUP_STORAGE_PROVIDER=open-mercato/cloudflare-r2` is set, `open-mercato/cloudflare-r2` is registered in `src/providers/backup-storage.ts`, `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=true`, and required R2 env vars are valid
- THEN `resolveBackupConfig()` resolves `target.mode === 'remote'` and `target.providerId === 'open-mercato/cloudflare-r2'`, and `createBackupArtifactStorage()` lazily instantiates only the R2 driver without loading unregistered providers

##### Scenario: Refuse unregistered or edition/rights-blocked provider fail-closed
- WHEN `OM_BACKUP_STORAGE_PROVIDER` names an unregistered ID, or an `edition: 'enterprise'` driver while `OM_ENABLE_ENTERPRISE_MODULES` or `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS` is false (or `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED` is false in CLI `create`/`verify`/`restore`)
- THEN activation fails closed with `BackupStorageDriverError` (`not_registered` or `enterprise_required`; CLI exit code `3`) before evaluating the driver module, never silently falling back to `directory` or `s3`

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
- THEN chunks stream via resumable upload, `manifest.json` uploads last, `downloadFile` / `downloadArtifact` enforce byte limits into a private staging dir, and `deleteArtifact` removes all objects under the backup prefix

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
- THEN `create` stages under `<workspace>/staging` (no `--output` required), streams chunks via `chunkStorage`, uploads `manifest.json` last, and emits `backupId`, `providerId`, `storagePrefix`, and `manifestSha256`; `preflight --operation restore` downloads only `manifest.json` + `index.age` via `downloadFile`; and `restore` downloads into a bounded `0700` temp staging dir (`--max-download-bytes`), verifies against `trustedManifestSha256`, restores quarantined, and cleans up temp staging in `finally`

##### Scenario: CLI refuses untrusted external provider module or missing rights attestation
- WHEN `mercato-backup` is invoked with `--storage-provider-module` pointing to a world/group-writable path, symlink, or package whose `package.json` metadata mismatches `--storage-provider` (or without `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED=true`)
- THEN the CLI exits non-zero (exit code `3`) before calling `import()` on the module

#### MODIFIED Requirement: Remote-Mode Generalization in Backups Module and Status API
The system SHALL generalize `runService`, `verifyService`, `deletionService`, `archiveLock`, `storageTarget`, and `GET /api/backups/status` from hardcoded `'s3' | 'directory'` checks to driver-declared `mode: 'local' | 'remote'`, `providerId`, `timeoutMs`, and `capabilities`, while preserving identical behavior and `storage_target_fingerprint` values for implicit and explicit `open-mercato/s3` and `open-mercato/directory` configurations.

##### Scenario: Implicit and explicit S3/directory preserve identical legacy fingerprints
- WHEN an operator switches from unset `OM_BACKUP_STORAGE_PROVIDER` (with `OM_BACKUP_S3_*`) to explicit `OM_BACKUP_STORAGE_PROVIDER=open-mercato/s3` (with the same S3 env vars)
- THEN `descriptor.fingerprint` equals the legacy `backupTargetFingerprint` byte-for-byte, and existing `backup_runs` remain verifiable, resumable, and deletable

##### Scenario: Switching providers protects archives belonging to the previous provider
- WHEN `OM_BACKUP_STORAGE_PROVIDER` changes from `open-mercato/s3` to `open-mercato/cloudflare-r2` while completed S3 runs exist in `backup_runs`
- THEN retention and manual delete detect the `storage_target_fingerprint` mismatch and leave prior S3 rows intact without corrupting or falsely marking them `deleted`

##### Scenario: Worker run, verify, and delete work identically for any remote provider
- WHEN any remote provider (`mode: 'remote'`) is active
- THEN `runService` stages under `<workspaceDir>/staging`, streams chunks with eviction, and supports upload-only resume; `verifyService` downloads to a private temp dir; and `DELETE /api/backups/runs/:id` routes through the worker-owned deletion queue (`202`)

Frozen by: `packages/enterprise/src/modules/backups/__tests__/config-freshness.test.ts`, `packages/enterprise/src/modules/backups/__tests__/storage.test.ts`, `packages/enterprise/src/modules/backups/__tests__/run-worker.test.ts`, `packages/enterprise/src/modules/backups/__tests__/verify-resume.test.ts` (landed on PR #11884), plus existing CLI tests on `main`: `packages/enterprise/src/modules/backups/__tests__/engine-cli-output.test.ts`, `packages/enterprise/src/modules/backups/__tests__/engine-distributed-cli.test.ts`, `packages/enterprise/src/modules/backups/__tests__/engine-security.test.ts`

#### MODIFIED Requirement: Admin Panel Backups UI Provider Display and Dynamic CLI Restore Hint
The `Settings → System → Backups` page SHALL display the active storage provider's display label, provider ID badge, destination summary, and provider-specific missing-environment setup checklist (never revealing secrets), and render a provider-aware `mercato-backup restore` CLI command hint in the History section.

##### Scenario: Unconfigured external provider shows provider-specific env checklist
- WHEN `OM_BACKUP_STORAGE_PROVIDER=open-mercato/azure-blob` is set with `OM_BACKUP_AZURE_CONTAINER` missing
- THEN the setup alert lists `OM_BACKUP_AZURE_CONTAINER` with its sanitized hint and keeps **Back up now** disabled

##### Scenario: Configured remote provider displays provider badge and CLI restore command
- WHEN `OM_BACKUP_STORAGE_PROVIDER=open-mercato/ssh` is configured
- THEN the Target KPI card and destination panel display the non-secret label (`SSH/SFTP · backup.internal`) and provider badge (`open-mercato/ssh`), and the History footer displays `OM_BACKUP_STORAGE_PROVIDER=open-mercato/ssh mercato-backup restore --artifact-id <BACKUP_ID> --target-service <service> ...`

Frozen by: `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-UI-001.spec.ts`, `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-UI-004.spec.ts` (landed on PR #11884)

## 📝 Architecture

```mermaid
flowchart TD
  subgraph AppRegistry["App Registry (existing KMS/Queue pattern)"]
    ProvFile["NEW: apps/mercato/src/providers/backup-storage.ts"]
    Gen["NEW: yarn generate -> .mercato/generated/backup-storage-providers.generated.ts"]
    ProvFile --> Gen
  end

  subgraph SharedContract["OSS Zero-Dependency Contract"]
    Contract["NEW: @open-mercato/shared/lib/backups/storage-driver"]
  end

  subgraph Consumers["Consumers (existing, extended)"]
    WebUI["EXISTING (PR #11884): Settings -> System -> Backups UI + /api/backups/*"]
    Workers["EXISTING (PR #11884): backups:run / backups:verify / backups:retention"]
    Cli["EXISTING: mercato-backup CLI (standalone, bootstrap-free)"]
  end

  subgraph Host["Enterprise Provider Host"]
    Resolver["NEW: packages/enterprise/.../backups/lib/storageHost.ts"]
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

**Architecture takeaway:** Putting the zero-dependency contract in `@open-mercato/shared/lib/backups/storage-driver` keeps `cli`, `shared`, published `@open-mercato/enterprise`, `apps/mercato`, and `create-app/template` completely free of dependencies on `private: true` Enterprise packages. Meanwhile, the core backup engine (`lib/engine/`) stays storage-agnostic, and a single host resolver powers Next.js routes, workers, and standalone `mercato-backup` recovery identically.

### Module & Package Placement

| Package / Path | Role | Visibility / Packaging |
|---|---|---|
| `packages/shared/src/lib/backups/storage-driver.ts` | Contract v1 types, `defineBackupStorageDriver`, `defineBackupStorageProviderRegistration`, `BackupStorageDriverError` (with secret scrubbing), manifest loader hooks | OSS (`@open-mercato/shared/lib/backups/storage-driver`) |
| `packages/enterprise-backup-storage-kit/` | Shared SigV4 streaming client, canonical path containment, streaming SHA-256 verifier, `0600` non-symlink custody validator, `describeBackupStorageDriverContract()` conformance suite | Private Enterprise (`private: true`, consumed **only** by `enterprise-backup-storage-*` drivers) |
| `packages/enterprise-backup-storage-cloudflare-r2/` | Cloudflare R2 driver (`open-mercato/cloudflare-r2`) | Private Enterprise (`private: true`, opt-in) |
| `packages/enterprise-backup-storage-gcs/` | Google Cloud Storage driver (`open-mercato/gcs`) | Private Enterprise (`private: true`, opt-in) |
| `packages/enterprise-backup-storage-azure-blob/` | Azure Blob Storage driver (`open-mercato/azure-blob`) | Private Enterprise (`private: true`, opt-in) |
| `packages/enterprise-backup-storage-ssh/` | SSH/SFTP driver (`open-mercato/ssh`) | Private Enterprise (`private: true`, opt-in) |
| `packages/enterprise/src/modules/backups/lib/{storageHost,storage,config,storageTarget,cliRemote}.ts` | Host resolver, built-in `directory`/`s3` drivers, shared CLI+worker remote staging/upload/download orchestration | Enterprise (`@open-mercato/enterprise`, zero dep on `private: true` packages) |
| `packages/cli/src/lib/generators/backup-storage-providers.ts` (+ `generators/index.ts`, `mercato.ts`, `generate-watch-{runner,structure}.ts`) | Generates `.mercato/generated/backup-storage-providers.generated.ts` (empty `[]` when unused) | CLI generator (no commercial logic) |
| `apps/mercato/src/providers/backup-storage.ts` + `packages/create-app/template/src/providers/backup-storage.ts` | App-owned static provider registrations (empty by default, imports only `@open-mercato/shared/lib/backups/storage-driver`) | App & template (parity-tested) |
| `apps/mercato/src/bootstrap-common.ts` + `packages/create-app/template/src/bootstrap-common.ts` | Wires `setBackupStorageProviderManifestLoader(...)` | App & template (parity-tested) |
| `packages/shared/src/lib/bootstrap/dynamicLoader.ts` | Adds `loadBackupStorageProviderManifestFromAppRoot()` mirroring `loadKmsDriverManifestFromAppRoot()` | Shared loader |

## 📝 Data Model

No breaking schema changes are required. `backup_runs` (introduced in PR #11884) already stores:
- `storage_prefix` (`text`, nullable)
- `storage_target_fingerprint` (`text`, nullable)

**One additive column (nullable, zero backfill):**
- `storage_provider_id` (`text`, nullable) on `backup_runs` — records the resolved `providerId` at run creation time so History displays which provider holds each archive and emits accurate per-run CLI restore hints. Existing rows remain `null`.

**Target fingerprint canonicalization & backward compatibility:**
- Built-in `open-mercato/directory` and `open-mercato/s3` (whether selected implicitly via legacy env vars or explicitly via `OM_BACKUP_STORAGE_PROVIDER`) MUST produce the **exact same** legacy fingerprint as PR #11884's `backupTargetFingerprint()` (`['directory', resolve(outputDir)]` / `['s3', bucket, region, endpoint, prefix, forcePathStyle]`).
- New drivers normalize non-secret canonical identity before SHA-256 hashing (trimming leading/trailing slashes on `prefix` and trailing slashes on `remoteDir`, lowercasing hostnames/account names, normalizing SSH default port `22`, normalizing R2 jurisdiction endpoint, extracting only `AccountName` + `BlobEndpoint` from Azure connection strings):
  - `cloudflare-r2`: `['open-mercato/cloudflare-r2', accountId.toLowerCase(), jurisdiction ?? 'default', bucket, normalizedPrefix]`
  - `gcs`: `['open-mercato/gcs', bucket, normalizedPrefix, endpointHost ?? 'default']`
  - `azure-blob`: `['open-mercato/azure-blob', accountName.toLowerCase(), container, normalizedPrefix, endpointHost ?? 'default']`
  - `ssh`: `['open-mercato/ssh', host.toLowerCase(), String(port), normalizedRemoteDir]`
- Rotatable credentials (access keys, SAS tokens, private keys, service-account key files) are **never** hashed into `storage_target_fingerprint`.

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
      "edition": "enterprise"
    }
  }
}
```

- `open-mercato/` namespace is reserved exclusively for `@open-mercato/*` workspace packages (same guard as `kms-driver.ts`).

### 2. Core Driver Contract (`@open-mercato/shared/lib/backups/storage-driver`)

```ts
export const BACKUP_STORAGE_DRIVER_CONTRACT_VERSION = 1 as const
export const BACKUP_STORAGE_PROVIDER_ENV = 'OM_BACKUP_STORAGE_PROVIDER' as const

export type BackupStorageMode = 'local' | 'remote'
export type BackupStorageEdition = 'oss' | 'enterprise'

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
  readonly kind: string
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
  readonly code?: string
}

export interface BackupStorageDriverHost {
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
  readonly logger: BackupStorageDriverLogger
}

export interface BackupStorageDownloadOptions {
  readonly signal?: AbortSignal
  readonly maxDownloadBytes?: bigint
}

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
  readManifest(storagePrefix: string, signal?: AbortSignal): Promise<Manifest | null>
  /** Single-file streaming download (used by CLI preflight --operation restore for manifest.json + index.age, and streaming restore) */
  downloadFile(
    storagePrefix: string,
    relativePath: string,
    destPath: string,
    options?: BackupStorageDownloadOptions,
  ): Promise<{ bytes: bigint }>
  /** Full-artifact download into private stagingDir; preserves compatibility via BackupArtifactStorage adapter shim */
  downloadArtifact(
    storagePrefix: string,
    stagingDir: string,
    options?: BackupStorageDownloadOptions,
  ): Promise<string>
  deleteArtifact(storagePrefix: string, signal?: AbortSignal): Promise<void>
  cleanupOrphanedUploads?(storagePrefix: string, signal?: AbortSignal): Promise<void>
  close?(): Promise<void>
}
```

**Backward-compatible `BackupArtifactStorage` adapter shim (`packages/enterprise/src/modules/backups/lib/storage.ts`):**
`adaptDriverToBackupArtifactStorage(driver: BackupStorageDriverInstance): BackupArtifactStorage` translates legacy 3rd-argument `downloadArtifact(prefix, stagingDir, signal?: AbortSignal)` calls to `driver.downloadArtifact(prefix, stagingDir, { signal })` so no existing caller breaks under `BACKWARD_COMPATIBILITY.md` §2/§3.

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
| `@open-mercato/enterprise-backup-storage-gcs` | `open-mercato/gcs` | `OM_BACKUP_GCS_BUCKET` | `OM_BACKUP_GCS_PREFIX` (`backups`), `OM_BACKUP_GCS_PROJECT_ID`, `OM_BACKUP_GCS_KEY_FILE` (`0600` non-symlink), `OM_BACKUP_GCS_ENDPOINT`, `OM_BACKUP_GCS_TIMEOUT_MS` (`3600000`) | Lazily imports `@google-cloud/storage` (already in `yarn.lock`). Supports ADC/Workload Identity when key file is omitted; validates `lstat` non-symlink + `0600` when set. Resumable streaming uploads, streaming SHA-256 verification, bounded `downloadFile`/`downloadArtifact`, prefix cleanup. |
| `@open-mercato/enterprise-backup-storage-azure-blob` | `open-mercato/azure-blob` | `OM_BACKUP_AZURE_CONTAINER` + (`OM_BACKUP_AZURE_ACCOUNT` or `OM_BACKUP_AZURE_CONNECTION_STRING`) | `OM_BACKUP_AZURE_PREFIX` (`backups`), `OM_BACKUP_AZURE_ACCOUNT_KEY`, `OM_BACKUP_AZURE_SAS_TOKEN`, `OM_BACKUP_AZURE_ENDPOINT`, `OM_BACKUP_AZURE_TIMEOUT_MS` (`3600000`) | Lazily imports `@azure/storage-blob` (**new production dependency — maintainer sign-off required in Phase 4**) + `@azure/identity` (already in `yarn.lock`). Supports Managed Identity / `DefaultAzureCredential`, SAS, connection string (scrubbed in errors), or account key. 8 MiB `stageBlock` + `commitBlockList`, `manifest.json` last. |
| `@open-mercato/enterprise-backup-storage-ssh` | `open-mercato/ssh` | `OM_BACKUP_SSH_HOST`, `OM_BACKUP_SSH_USER`, `OM_BACKUP_SSH_REMOTE_DIR` (absolute), `OM_BACKUP_SSH_PRIVATE_KEY_FILE` (`0600`), `OM_BACKUP_SSH_KNOWN_HOSTS_FILE` (`0600`) | `OM_BACKUP_SSH_PORT` (`22`), `OM_BACKUP_SSH_PASSPHRASE_FILE` (`0600`), `OM_BACKUP_SSH_TIMEOUT_MS` (`3600000`) | **SFTP-only** via lazy-imported `ssh2` (already in `yarn.lock`; no remote shell `exec()`). **Fail-closed host-key verification**: compares raw wire-format key `Buffer` (omitting `hostHash`) via `timingSafeEqual` against dedicated `0600` non-symlink `known_hosts` file (supporting `[host]:port` and `|1|` hashes; denies `@revoked` before accepting). Verifies `posix-rename@openssh.com` in `probe()`; writes `.tmp.<uuid>` (`0600`) then atomic `sftp.ext_openssh_rename`; verifies non-symlink remote dir via `sftp.realpath` + `sftp.lstat`. |

### 5. HTTP API Contract (`GET /api/backups/status` & `backupRunDtoSchema`)

Additive evolution of `backupStatusResponseSchema` (`target.kind` is an **ADDITIVE-ONLY** union — existing consumers keep `'s3' | 'directory'` with a default branch per `BACKWARD_COMPATIBILITY.md` §7):

```ts
target: z
  .object({
    kind: z.string(),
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
```

`backupRunDtoSchema` adds `storageProviderId: z.string().nullable().optional()`.

### 6. Standalone CLI Contract (`mercato-backup`)

All existing commands, local flags (`--output`, `--artifact`, `--workspace`, `--max-staging-bytes`), exit codes (`0/1/2/3/4/5/130/143`), and `schemaVersion: 1` JSON envelopes stay 100% backward-compatible.

**Additive CLI flags:**
- `--storage-provider <id>` — overrides `OM_BACKUP_STORAGE_PROVIDER`.
- `--storage-provider-module <abs-path>` — **CLI-flag-only** (no env-var equivalent!) escape hatch for isolated recovery hosts; enforces `0700`/`0600` non-symlink custody checks and static sibling `package.json` validation **before** `import()`.
- `--artifact-id <backupId>` / `--storage-prefix <prefix>` — remote archive selector for `status`, `verify`, `preflight --operation restore|exercise`, `restore`, and `exercise`. Mutually exclusive with `--artifact <localDir>` (supplying both fails with `BACKUP_INVALID_ARGUMENTS`, exit code `2`). Rejects `..`, null bytes, and leading slashes.
- `--max-download-bytes <bytes>` — separate safety cap for full-artifact remote downloads into `<workspace>/remote-staging-<uuid>` (distinct from `--max-staging-bytes`, which stays 1 GiB for `pg_restore` schema inspection). Default: unbounded within workspace `statfs` reserve check (`--reserve-bytes`), or operator-specified cap.

**Per-command remote behavior:**
- `configure`: read-only; prints resolved `storageProviderId`, `storageProviderSource` (`legacy-env` | `app-manifest` | `node-modules` | `cli-module`), non-secret `targetSummary`, and provider `missingPrerequisites` (does not require commercial rights attestation).
- `preflight --operation create`: validates `--workspace` only (no `--output` required for remote providers) and calls `driver.probe('write')`.
- `preflight --operation restore|exercise`: calls `driver.probe('read')`, downloads **only** `manifest.json` and `index.age` via `driver.downloadFile()` into a private temp dir, validates `trustedManifestSha256`, inspects target DB, emits fresh `challenge`, and cleans up temp dir in `finally`.
- `create`: stages locally in `<workspace>/staging` (no `--output` required), passes `CreateBackupOptions.chunkStorage` wired to `driver.uploadFile` / `driver.verifyUploadedChunk`, uploads remaining files with `index.age` then `manifest.json` last, emits additive `providerId` and `storagePrefix` in JSON output, and removes staging on success (retaining staging on upload error for `--resume`).
- `create --resume <backupId>`: validates local partial + workspace identity and checks `driver.listUploadedPaths(prefix)` to skip already-durable chunks (or performs upload-only resume if locally sealed).
- `status --artifact-id <backupId>`: downloads `manifest.json` (and `index.age` if `--identity-file` provided) via `driver.downloadFile()` to report remote archive status without downloading data chunks.
- `verify` / `restore` / `exercise`: for `--verify-mode full` (default), downloads remote artifact into `<workspace>/remote-staging-<uuid>` (enforcing `--max-download-bytes`), runs `verifyBackup` / `restoreBackup` / `exerciseBackup`, and deletes temp staging in `finally`.

**Error mapping (`BackupStorageDriverError.code -> BackupError`):**

| `BackupStorageDriverError.code` | Mapped `BackupError` code | CLI exit code |
|---|---|---|
| `not_registered`, `incompatible_driver`, `invalid_settings`, `custody_permissions_unsafe`, `enterprise_required` | `BACKUP_STORAGE_CONFIG_INVALID` / `BACKUP_ENTERPRISE_REQUIRED` | `3` |
| `host_key_mismatch`, `auth_failed`, `permission_denied` | `BACKUP_STORAGE_AUTH_FAILED` | `3` |
| `artifact_not_found`, `manifest_not_found`, `staging_limit_exceeded` | `BACKUP_ARTIFACT_INTEGRITY_FAILED` / `BACKUP_STORAGE_LIMIT` | `4` |
| `upload_failed`, `download_failed`, `delete_failed`, `timeout`, `probe_failed` | `BACKUP_STORAGE_TRANSPORT_FAILED` | `5` (resumable) |

## 📝 UI/UX

Changes to `Settings → System → Backups` (`/backend/config/backups`) remain minimal, DS-compliant, and env-only:
1. **Target KPI & Archive Destination card (`BackupKpiRow.tsx`, `BackupDestinationCard.tsx`)**: displays non-secret `target.label`, a monospace `target.providerId` badge (`open-mercato/cloudflare-r2`, `open-mercato/gcs`, `open-mercato/azure-blob`, `open-mercato/ssh`), capability badges, and sanitized destination coordinates (bucket/container/prefix/endpoint host — never credentials).
2. **Dynamic Missing-Env Alert (`BackupsPageClient.tsx`)**: renders the active provider's sanitized `missing` env-var keys and descriptions from `driver.envHints` + i18n.
3. **Provider-Aware History Footer (`BackupHistoryTable.tsx`)**: shows the exact `OM_BACKUP_STORAGE_PROVIDER=<providerId> mercato-backup restore --artifact-id <BACKUP_ID> ...` command hint while keeping restore strictly CLI-only.

### Visual proposals (illustrative, non-binding)

- Current screen baseline (captured from live PR #11884 app): [current-01-backups-settings.png](assets/pluggable-backup-storage-providers/current-01-backups-settings.png)
- Proposed configured remote provider view (Cloudflare R2 + provider badge + dynamic CLI restore hint): [mockup-01-configured-provider.png](assets/pluggable-backup-storage-providers/mockup-01-configured-provider.png) ([HTML source](assets/pluggable-backup-storage-providers/mockup-01-configured-provider.html))
- Proposed unconfigured SSH/SFTP provider checklist view: [mockup-02-unconfigured-ssh-checklist.png](assets/pluggable-backup-storage-providers/mockup-02-unconfigured-ssh-checklist.png) ([HTML source](assets/pluggable-backup-storage-providers/mockup-02-unconfigured-ssh-checklist.html))

## 📝 Edge Cases & Failure Scenarios

| Failure Scenario | Affected Drivers | System Behavior & Operator Outcome |
|---|---|---|
| Unknown, changed, or `@revoked` SSH host key | `ssh` | Connection refused fail-closed before authentication (`host_key_mismatch`, exit code `3`). |
| Remote SSH server lacks `posix-rename@openssh.com` | `ssh` | `probe()` fails closed (`unsupported_server_extension`) so retries cannot fail mid-upload on SFTP v3 non-overwrite rename. |
| Loose permissions (`0644`) or symlink on key / `known_hosts` / GCP key file | `ssh`, `gcs` | Refused fail-closed before reading file (`custody_permissions_unsafe`, exit code `3`); operator uses a dedicated `0600` custody file (not default `~/.ssh/known_hosts`). |
| Unregistered `OM_BACKUP_STORAGE_PROVIDER` or missing Enterprise / commercial-rights flags | All | Fail-closed (`not_registered` / `enterprise_required`, exit code `3`) before loading driver module; never falls back to `directory` or `s3`. |
| Mid-upload network outage / 429 / 503 | All remote | Bounded exponential retry within `timeoutMs`; after exhaustion, sealed local staging is retained and run marked `failed` (`resumable: true`, `upload_failed`) for upload-only resume. |
| Orphaned multipart uploads / uncommitted blocks / `.tmp.*` files | `s3`, `cloudflare-r2`, `azure-blob`, `ssh` | `cleanupOrphanedUploads` aborts incomplete uploads or removes `.tmp.*` files during delete/retention; `manifest.json` is never published until all chunks succeed. |
| Remote archive exceeds `--max-download-bytes` during CLI `verify`/`restore` | All remote | `downloadArtifact` aborts fail-closed (`staging_limit_exceeded`, exit code `4`) and cleans up temp staging in `finally`. |
| Operator switches `OM_BACKUP_STORAGE_PROVIDER` while prior archives exist | All | `storage_target_fingerprint` mismatch protects older runs from deletion or cross-provider resume. |
| Azure connection string or SAS URL appears in transport error | `azure-blob` | `BackupStorageDriverError` scrubs `AccountKey=`, `SharedAccessSignature=`, URL userinfo, and `sig=` query params before logging/emitting. |

## 📝 Risks & Impact Review

### Migration & Backward Compatibility (`BACKWARD_COMPATIBILITY.md`)

- **§2 Types & Interfaces (STABLE):** `adaptDriverToBackupArtifactStorage()` preserves the exact `BackupArtifactStorage` interface (including 3rd-arg `AbortSignal`); `BackupTargetSummary` widens additively.
- **§3 Function Signatures (STABLE):** All existing signatures (`resolveBackupConfig`, `createBackupArtifactStorage`, `backupTargetFingerprint`, `lib/engine/*`) remain backward-compatible.
- **§7 API Routes (STABLE):** `GET /api/backups/status` preserves `'s3'` / `'directory'` and adds optional `providerId`, `mode`, `capabilities`; `backupRunDtoSchema` adds optional `storageProviderId`.
- **§8 Database Schema (ADDITIVE-ONLY):** Single nullable column `storage_provider_id` on `backup_runs`; zero-downtime reversible rollback.
- **§13 CLI Commands (STABLE):** Existing `mercato-backup` flags, exit codes, and `schemaVersion: 1` JSON envelopes stay unchanged; remote flags are strictly additive.
- **§14 Generated Files (STABLE):** Additive `.mercato/generated/backup-storage-providers.generated.ts`; existing generators untouched.
- **Template Sync (`create-app`):** `scripts/template-sync.ts` does not automatically track `src/bootstrap-common.ts` or `src/providers/*` today; Phase 1 MUST mirror `apps/mercato/src/providers/backup-storage.ts`, `apps/mercato/src/bootstrap-common.ts`, and `.env.example` into `packages/create-app/template/` AND add a parity check test so drift is caught in CI.

### Risks & Governance

| Risk | Severity | Mitigation | Residual Risk |
|---|---|---|---|
| New production dependency `@azure/storage-blob` (`Ask First` in root `AGENTS.md`) | Medium | Scoped exclusively to optional opt-in `packages/enterprise-backup-storage-azure-blob/package.json` (not installed in `apps/mercato` or `create-app` template by default) and lazily imported inside `create()`; maintainer sign-off requested before Phase 4 PR merges. | Low |
| Arbitrary module execution on recovery host | Critical (mitigated) | No env-var module path loading; bare package lookup validates static `package.json` metadata + commercial-rights gate before `import()`; CLI-flag-only path override requires `0700`/`0600` non-symlink custody validation. | Low |
| Mock-only testing masking real provider quirks | Medium | Each driver package ships both mocked unit tests AND a `test:containers` conformance script (`fake-gcs-server`, Azurite, OpenSSH container, MinIO/R2-compat). Live cloud identity profiles (GCS Workload Identity, Azure Managed Identity, live Cloudflare R2) are documented with an explicit verification-status matrix until live-sandbox runs are recorded. | Low |

## 📋 Phasing (1 independently mergeable PR per phase)

- **Prerequisite:** Merge PR #11884 (`feat/admin-panel-backups`) to `main`.
- **Phase 1 (PR 1) — OSS Driver Contract, Private Kit, Generator & Backups Module Generalization:** Ships `@open-mercato/shared/lib/backups/storage-driver`, `@open-mercato/enterprise-backup-storage-kit`, generator + `dynamicLoader` + `apps/mercato` & `create-app/template` parity, built-in `directory`/`s3` wrappers, `backup_runs.storage_provider_id`, and remote-mode generalization across workers & status API.
- **Phase 2 (PR 2) — Standalone `mercato-backup` CLI Remote Orchestration:** Ships hardened recovery-host provider loader and remote `configure`/`preflight`/`create`/`status`/`verify`/`restore`/`exercise` support (with `downloadFile` lightweight preflight and `--max-download-bytes`).
- **Phase 3 (PR 3) — Cloudflare R2 & Google Cloud Storage Drivers:** Ships `@open-mercato/enterprise-backup-storage-cloudflare-r2` and `@open-mercato/enterprise-backup-storage-gcs` with conformance & emulator (`fake-gcs-server`) suites.
- **Phase 4 (PR 4) — Azure Blob Storage & SSH/SFTP Drivers:** Ships `@open-mercato/enterprise-backup-storage-azure-blob` (after maintainer sign-off on `@azure/storage-blob`) and `@open-mercato/enterprise-backup-storage-ssh` (SFTP-only, `posix-rename@openssh.com`, fail-closed `known_hosts`) with conformance & container (`Azurite`, OpenSSH) suites.
- **Phase 5 (PR 5) — Admin UI Polish, Integration Tests, Official Operator Docs & Delta Archive:** Updates Admin UI provider badges/checklists/restore hints, 5-locale i18n, isolated-fixture Playwright tests, official create/restore operator docs across all 6 targets, extended-spec changelogs, and archives the Delta capability file.

## 📋 Implementation Plan

### Phase 1: OSS Driver Contract, Private Kit, Generator & Module Generalization (PR 1)

1. **1.1 Verify PR #11884 baseline & commit characterization tests:** Confirm PR #11884 is merged on `main`; add characterization assertions in `packages/enterprise/src/modules/backups/__tests__/{config-freshness,storage,run-worker,verify-resume}.test.ts` pinning implicit S3/directory resolution, `backupTargetFingerprint` byte-exactness, `downloadArtifact(prefix, dir, signal)` signature, and `GET /api/backups/status` fields. Run green and commit alone.
2. **1.2 Add OSS driver contract (`@open-mercato/shared/lib/backups/storage-driver`):** Implement contract v1 types, `defineBackupStorageDriver`, `defineBackupStorageProviderRegistration`, `BackupStorageDriverError` (with URL/SAS/Azure connection-string redaction), `BackupStorageDriverLogger`, and manifest loader hooks, plus unit tests in `packages/shared`.
3. **1.3 Create private `@open-mercato/enterprise-backup-storage-kit`:** Scaffold `packages/enterprise-backup-storage-kit/` (`private: true`, `access: restricted`) with reusable `describeBackupStorageDriverContract()` conformance suite, SigV4 streaming client, canonical path containment, streaming SHA-256 verifier, and `0600` non-symlink custody validator. Build & test cleanly.
4. **1.4 Wire CLI generator, `dynamicLoader`, and `apps/mercato` ↔ `create-app/template` parity:** Add `packages/cli/src/lib/generators/backup-storage-providers.ts`, register it in `packages/cli/src/lib/generators/index.ts`, `packages/cli/src/mercato.ts`, `generate-watch-{runner,structure}.ts`, and update `packages/cli/src/__tests__/mercato.test.ts`; add `loadBackupStorageProviderManifestFromAppRoot()` in `packages/shared/src/lib/bootstrap/dynamicLoader.ts`; add `src/providers/backup-storage.ts`, `src/bootstrap-common.ts` loader wiring, and `.env.example` comments in both `apps/mercato/` and `packages/create-app/template/` with a CI parity test.
5. **1.5 Generalize `packages/enterprise/src/modules/backups/` to `BackupStorageDriverInstance`:** Implement `lib/storageHost.ts` (enforcing `OM_ENABLE_ENTERPRISE_MODULES && OM_ENABLE_ENTERPRISE_MODULES_BACKUPS` before loading external drivers; wrapping built-in `open-mercato/directory` and `open-mercato/s3` with identical legacy fingerprints), add `adaptDriverToBackupArtifactStorage()`, add nullable `storage_provider_id` column + migration on `backup_runs`, generalize `'s3'` branches in `runService`, `verifyService`, `deletionService`, and `archiveLock` to `mode === 'remote'` / `descriptor.timeoutMs`, and widen `GET /api/backups/status` additively. Verify all unit tests & `yarn build:app` pass.

### Phase 2: Standalone `mercato-backup` CLI Remote Orchestration (PR 2)

6. **2.1 Implement hardened standalone recovery-host provider loader (`lib/cliRemote.ts`):** Enforce all three commercial-rights gates (`OM_ENABLE_ENTERPRISE_MODULES`, `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS`, `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED`) before external lookup; resolve built-ins, app-checkout manifest, or bare npm package specifiers from `node_modules` (validating static `package.json` metadata before `import()`); gate CLI-flag-only `--storage-provider-module` behind `0700`/`0600` non-symlink custody validation. Test in an isolated temp dir with no app checkout.
7. **2.2 Wire remote orchestration into `mercato-backup` CLI (`lib/engine/cli/main.ts`):** Add `--storage-provider`, `--storage-provider-module`, `--artifact-id`, `--storage-prefix`, and `--max-download-bytes`; implement remote `configure`, `preflight` (lightweight `downloadFile` for `manifest.json` + `index.age`), `create` (workspace staging + `chunkStorage` + manifest last), `create --resume`, `status`, `verify`, `restore`, and `exercise` with `BackupStorageDriverError -> BackupError` exit-code mapping. Verify existing CLI tests + new remote round-trip & limit-enforcement tests pass.

### Phase 3: Cloudflare R2 & Google Cloud Storage Drivers (PR 3)

8. **3.1 Implement `@open-mercato/enterprise-backup-storage-cloudflare-r2`:** Zero-SDK driver using kit's SigV4 client (`region: 'auto'`, account/jurisdiction endpoint builder, 8 MiB multipart, `AbortMultipartUpload` cleanup, `envHints`). Pass `describeBackupStorageDriverContract`, unit tests, and S3-compat container test.
9. **3.2 Implement `@open-mercato/enterprise-backup-storage-gcs`:** Lazy-loaded `@google-cloud/storage` driver supporting ADC/Workload Identity and `0600` non-symlink key file, resumable uploads, `downloadFile`/`downloadArtifact`, streaming SHA-256 verify, and prefix cleanup. Pass `describeBackupStorageDriverContract`, mocked unit tests (including loose-permission & symlink refusal), and `test:containers` against `fake-gcs-server`.

### Phase 4: Azure Blob Storage & SSH/SFTP Drivers (PR 4)

10. **4.1 Implement `@open-mercato/enterprise-backup-storage-azure-blob`:** Obtain maintainer sign-off for `@azure/storage-blob` dependency; implement lazy-loaded `@azure/storage-blob` + `@azure/identity` driver (Managed Identity, SAS, scrubbed connection string, account key; 8 MiB `stageBlock` + `commitBlockList`; `manifest.json` last). Pass `describeBackupStorageDriverContract`, mocked unit tests (including secret-scrubbing assertions), and `test:containers` against Azurite.
11. **4.2 Implement `@open-mercato/enterprise-backup-storage-ssh`:** Implement lazy-loaded `ssh2` SFTP-only driver with raw-key `timingSafeEqual` `known_hosts` verification (`[host]:port`, `|1|` hashes, `@revoked` deny-first), `0600` non-symlink custody checks, `probe()` verifying `posix-rename@openssh.com`, atomic `.tmp.<uuid>` → `ext_openssh_rename`, and `sftp.realpath` + `lstat` remote containment. Pass `describeBackupStorageDriverContract`, unit tests (host-key mismatch, `@revoked`, symlink/path traversal refusal), and `test:containers` against an OpenSSH Docker container.

### Phase 5: Admin UI, Integration Tests, Official Docs & Delta Archive (PR 5)

12. **5.1 Admin UI updates & 5-locale i18n:** Update `BackupKpiRow.tsx`, `BackupDestinationCard.tsx`, `BackupsPageClient.tsx`, `BackupHistoryTable.tsx`, `types.ts`, and `i18n/{en,de,es,ko,pl}.json` to render `target.providerId` badge, provider-specific `missing` env hints, and provider-aware CLI restore hints. Verify `yarn i18n:check-sync`, `yarn i18n:check-usage`, and DS compliance.
13. **5.2 Integration tests (`TC-BACKUPS-PROVIDERS-001..003`):** Add unit/API tests covering provider switching & fingerprint protection plus Playwright integration specs run against an isolated configured-provider fixture server (matching PR #11884's isolated fixture runner) verifying: (a) Target KPI & destination card provider badge + dynamic CLI restore hint, (b) unconfigured external provider dynamic missing-env checklist without secrets, and (c) legacy `directory` backward compatibility.
14. **5.3 Official operator docs for creating & restoring across all providers:** Expand `apps/docs/docs/deployment/enterprise-backup-recovery.mdx` with provider registration instructions (`apps/mercato/src/providers/backup-storage.ts` + `yarn generate`), env-var tables, live-cloud verification status matrix, and step-by-step create/verify/restore runbooks for Directory, AWS S3, Cloudflare R2, Google Cloud Storage, Azure Blob Storage, and SSH/SFTP (both Admin UI and standalone `mercato-backup` CLI).
15. **5.4 Full validation gate, extended-spec changelogs & Delta archive:** Run full `validation.commands` with `OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=true`, verify `apps/mercato` ↔ `create-app/template` parity, append changelog notes to `.ai/specs/enterprise/2026-11-06-cli-backup-restore.md` and `.ai/specs/enterprise/2026-11-25-admin-panel-backups.md`, and archive the Delta section into `.ai/specs/enterprise/capabilities/backup-storage-providers.md`.

## Changelog

- **2026-12-08:** Initial autonomous specification authored via `om-auto-write-spec` extending `2026-11-06-cli-backup-restore.md` and `2026-11-25-admin-panel-backups.md`.
- **2026-12-08:** Addressed fresh-context adversarial spec review: moved zero-dependency contract to `@open-mercato/shared/lib/backups/storage-driver` (eliminating private-package dependency leaks), removed `OM_BACKUP_STORAGE_PROVIDER_MODULE` env-var RCE surface, added explicit `Blocked by: PR #11884`, aligned 3-flag Enterprise CLI rights gating, added `downloadFile` + `--max-download-bytes` + CLI exit-code mapping, hardened SSH driver to SFTP-only with `posix-rename@openssh.com` and raw-key/`@revoked` `known_hosts` validation, added Azure connection-string redaction + canonical fingerprint rules, split into 5 independently mergeable PRs, and added container conformance + template-parity requirements.
