# Multi-Destination Backups & Per-Destination Scheduling (UI, Workers & CLI)

Extends: .ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md
Extends: .ai/specs/enterprise/2026-11-25-admin-panel-backups.md
Extends: .ai/specs/enterprise/2026-11-06-cli-backup-restore.md
Builds on: PR #11973 (`feat/pluggable-backup-storage-providers`, merged into `main`)

## 📝 TLDR

Enterprise operators running 3-2-1 backup policies need to configure **an arbitrary number of backup storage destinations simultaneously** (for example, local NVMe disk + offsite SSH/SFTP + Cloudflare R2 or AWS S3) and **trigger or schedule backups independently per destination** (e.g., local disk every 12 hours with 7-day retention, offsite SSH once daily with 35-day retention, and R2 weekly with 90-day retention). Today (on PR #11973), `resolveBackupConfig()` resolves only a single active storage target, `BackupScheduleCard` edits only one schedule, manual `Back up now` always targets that single storage, and retention protects only one global newest archive. This specification proposes an additive, env-only **multi-destination registry** (`OM_BACKUP_DESTINATIONS` + scoped `OM_BACKUP_DEST_<KEY>_*` env projection that reuses Contract v1 drivers with zero driver-package changes), **per-destination manual runs & independent schedules** bound via `ScheduledJob.targetPayload.destinationId`, **FIFO sequential worker execution** under the existing single-flight database lock, **per-destination freshness & retention safety floors**, CLI `--destination <id>` selection, and an Open Mercato Design System UI upgrade on `Settings → System → Backups`.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Rationale | Confirm? |
|---|---|---|---|---|
| Q1 | Where should multiple destinations and their credentials be defined — host environment variables or database tables editable in the Admin UI? | **Strictly host environment variables (`OM_BACKUP_DESTINATIONS` + `OM_BACKUP_DEST_<KEY>_*`)**, reusing the app's `src/providers/backup-storage.ts` driver registrations. Zero credentials or connection strings in PostgreSQL or the browser. | Preserves the disaster-recovery isolation invariant from PR #11884 and PR #11973: backups remain verifiable and restorable when PostgreSQL is lost or compromised, and existing Contract v1 drivers work unchanged via scoped env projection. | reversible |
| Q2 | Should concurrent triggers targeting different destinations run parallel `pg_dump`/COPY exports against PostgreSQL or serialize? | **Serialize PostgreSQL exports in FIFO order** using a persisted enqueue order enforced by the database claim under `BACKUP_SINGLE_FLIGHT_LOCK_KEY`, while allowing up to 1 queued `pending` run per distinct destination (returning `409 backup_running` only when the *same* destination already has a `pending` or `running` run). | Prevents overlapping schedules (e.g. `02:00` local + `02:00` SSH) from silently dropping runs or saturating production PostgreSQL I/O and snapshot horizons. Single-dump multi-target fan-out can be added later without changing API or schema contracts. | reversible |
| Q3 | How should retention protection and freshness calculation behave across multiple destinations? | **Per-destination retention safety floor and per-destination freshness.** `executeBackupRetention()` sweeps each configured destination independently using its `retentionDays` override (falling back to `OM_BACKUP_RETENTION_DAYS`) and always protects the newest completed backup **per destination**. `GET /api/backups/status` computes per-destination freshness in `destinations[]` and aggregates top-level `freshnessState` (`ok` only when all monitored destinations are available and fresh, including targets referenced by enabled schedules) so existing uptime monitors remain compatible. | Prevents local-disk backups from causing retention to delete the only offsite SSH archive, and surfaces stale offsite destinations even while frequent local backups succeed. | reversible |
| Q4 | How should multiple schedules bind to destinations without adding a new schedules table? | **Bind each `ScheduledJob` row (`sourceModule: 'backups'`) via `targetPayload.destinationId` and optional `targetPayload.label`**, capping total schedules at 20 and preserving the existing 1-hour minimum cron interval and optimistic locking (`expectedVersions`). Legacy schedules without `destinationId` resolve to `defaultDestinationId`. | Reuses `@open-mercato/scheduler` and existing `GET/PUT /api/backups/schedules` optimistic-locking mechanics with zero new database tables. | reversible |
| Q5 | How should the standalone `mercato-backup` CLI address one of several configured destinations? | **Add optional `--destination <id>` (and `OM_BACKUP_DESTINATION=<id>`)** across `configure`, `preflight`, `create`, `status`, `verify`, `restore`, and `exercise`. `configure --json` statically lists all declared destinations without calling `import()`. Legacy `--storage-provider <id>` remains 100% supported for isolated recovery hosts. | Keeps Web, Workers, and CLI sharing one destination resolution helper while preserving isolated recovery-host ergonomics. | reversible |
| Q6 | Ship multi-destination config, scheduling, worker/retention, CLI, and UI in one phased spec or split? | **One cohesive 4-phase spec** mapped to `om-auto-create-pr` Steps (Phase 1: multi-destination config + migration + CLI `--destination` → Phase 2: per-destination runs, FIFO queue, verify/delete, retention & status → Phase 3: multi-schedule API & `scheduleService` → Phase 4: Admin UI, i18n, integration tests, docs & archive). | Multi-destination config without per-destination retention and scheduling would be unreachable or unsafe; four independently mergeable phases keep each PR small and verifiable. | reversible |

## 📝 Overview & Problem Statement

PR #11973 introduced a pluggable Backup Storage Driver contract (`@open-mercato/shared/lib/backups/storage-driver`) and four Enterprise storage drivers (`cloudflare-r2`, `gcs`, `azure-blob`, `ssh`) alongside built-in `directory` and `s3`. However, every deployment is still limited to **one active backup target at a time**:

1. **Single-target configuration bottleneck**: `resolveBackupConfig()` (`packages/enterprise/src/modules/backups/lib/config.ts`) resolves a single `target: BackupTargetConfig | null` from `OM_BACKUP_STORAGE_PROVIDER` (or legacy `OM_BACKUP_S3_BUCKET` / `OM_BACKUP_OUTPUT_DIR`). Teams implementing a 3-2-1 strategy — fast local disk snapshots twice a day plus offsite SSH/SFTP or object-storage backups nightly — cannot express more than one destination.
2. **Single-schedule UI and destination-blind scheduler**: Although `scheduleService.ts` already persists an array of `ScheduledJob` rows and `PUT /api/backups/schedules` accepts `schedules[]`, `BackupScheduleCard.tsx` exposes only `schedules[0]`, and `ScheduledJob.targetPayload` carries no `destinationId`. Operators cannot schedule `local-disk` every 12 hours and `offsite-ssh` once daily.
3. **Destination-blind manual trigger and global single-flight rejection**: `POST /api/backups/runs` accepts only `{ label }`, and `reconcileStaleAndFindActiveRun` blocks any other trigger with `409 backup_running` instead of queuing a run for another destination.
4. **Global retention floor & single-target status**: `executeBackupRetention()` (`retentionService.ts`) sweeps only one `storageTargetFingerprint` and protects a single global `newestCompleted` row (`{ status: 'completed' }`). When multiple destinations exist, retention must protect the newest completed backup *per destination* and enforce per-destination retention windows (e.g., 7 days locally, 35–90 days offsite).
5. **No multi-destination overview or History filtering in Admin UI**: Operators need to see every configured destination's health, freshness, archive count, and storage usage at a glance, pick one or multiple destinations in **Back up now**, manage independent schedules per destination, filter History by destination, and copy destination-accurate `mercato-backup restore` commands.

## 📝 Prior spec drift

Audited against `origin/main` and prerequisite PR #11973 (`feat/pluggable-backup-storage-providers`):

| Prior spec | Section | What the spec says | Current code state (PR #11973) |
|---|---|---|---|
| `.ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md` | Domain research & alternatives considered | Explicitly deferred multi-target fan-out in v1; single `OM_BACKUP_STORAGE_PROVIDER` active target. | Implemented on PR #11973 (`config.ts`, `storageHost.ts`, `cliRemote.ts`, `BackupDestinationCard.tsx`). Single `target` and `destination` in `GET /api/backups/status`; single `storage_provider_id` column on `backup_runs`. |
| `.ai/specs/enterprise/2026-11-25-admin-panel-backups.md` | Schedule API & UI | `GET/PUT /api/backups/schedules` persists `ScheduledJob[]`; UI renders a single schedule form. | `scheduleService.ts` already handles arrays of `ScheduledJob` rows with `expectedVersions` optimistic locking; `BackupScheduleCard.tsx` preserves `extraSchedules` untouched while editing only `schedules[0]`. |
| `.ai/specs/enterprise/2026-11-06-cli-backup-restore.md` | CLI flags | Local `--output` / `--artifact` paths; PR #11973 added `--storage-provider` + `--artifact-id`. | `cli/main.ts` + `lib/cliRemote.ts` resolve one provider from `--storage-provider` or `OM_BACKUP_STORAGE_PROVIDER`; no `--destination` selector exists yet. |

## 📝 Proposed Solution

### 1. Declarative Env-Only Multi-Destination Configuration (`OM_BACKUP_DESTINATIONS`)

Keep **100% backward compatibility** for single-destination deployments while supporting an arbitrary number of named destinations (default soft cap: 20 destinations per instance to bound UI and status queries):

#### Legacy / Single-Destination Mode (unchanged)
When `OM_BACKUP_DESTINATIONS` is unset or blank:
- Existing `OM_BACKUP_STORAGE_PROVIDER` (or implicit `OM_BACKUP_S3_BUCKET` / `OM_BACKUP_OUTPUT_DIR`) resolves exactly as on PR #11973.
- `resolveBackupConfig()` synthesizes `destinations: [defaultDestination]` with `id: 'default'`, `isDefault: true`, and **byte-for-byte identical `storageTargetFingerprint`**, preserving all existing `backup_runs`, `ScheduledJob` rows, and `GET /api/backups/status` fields.

#### Multi-Destination Mode (`OM_BACKUP_DESTINATIONS`)
Operators declare a comma-separated ordered list of unique destination slugs (`^[a-z0-9][a-z0-9_-]{0,63}$`, reserved literal `'all'` rejected):

```env
# Declare arbitrary named destinations (first entry is default unless OM_BACKUP_DEFAULT_DESTINATION is set)
OM_BACKUP_DESTINATIONS=local-disk,offsite-ssh,r2-dr
OM_BACKUP_DEFAULT_DESTINATION=offsite-ssh

# Destination 1: local-disk (built-in directory driver)
OM_BACKUP_DEST_LOCAL_DISK_PROVIDER=open-mercato/directory
OM_BACKUP_DEST_LOCAL_DISK_LABEL=Local NVMe
OM_BACKUP_DEST_LOCAL_DISK_RETENTION_DAYS=7
OM_BACKUP_DEST_LOCAL_DISK_FRESHNESS_HOURS=14
OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR=/srv/recovery/local-backups

# Destination 2: offsite-ssh (registered Enterprise SSH/SFTP driver)
OM_BACKUP_DEST_OFFSITE_SSH_PROVIDER=open-mercato/ssh
OM_BACKUP_DEST_OFFSITE_SSH_LABEL=EU Offsite SSH
OM_BACKUP_DEST_OFFSITE_SSH_RETENTION_DAYS=35
OM_BACKUP_DEST_OFFSITE_SSH_FRESHNESS_HOURS=26
OM_BACKUP_DEST_OFFSITE_SSH_SSH_HOST=backup-eu.internal
OM_BACKUP_DEST_OFFSITE_SSH_SSH_PORT=2222
OM_BACKUP_DEST_OFFSITE_SSH_SSH_USER=backup
OM_BACKUP_DEST_OFFSITE_SSH_SSH_REMOTE_DIR=/srv/backups
OM_BACKUP_DEST_OFFSITE_SSH_SSH_PRIVATE_KEY_FILE=/srv/recovery/custody/id_ed25519
OM_BACKUP_DEST_OFFSITE_SSH_SSH_KNOWN_HOSTS_FILE=/srv/recovery/custody/known_hosts

# Destination 3: r2-dr (registered Enterprise Cloudflare R2 driver)
OM_BACKUP_DEST_R2_DR_PROVIDER=open-mercato/cloudflare-r2
OM_BACKUP_DEST_R2_DR_LABEL=Cloudflare R2 DR
OM_BACKUP_DEST_R2_DR_RETENTION_DAYS=90
OM_BACKUP_DEST_R2_DR_FRESHNESS_HOURS=170
OM_BACKUP_DEST_R2_DR_R2_ACCOUNT_ID=...
OM_BACKUP_DEST_R2_DR_R2_BUCKET=om-prod-dr
OM_BACKUP_DEST_R2_DR_R2_ACCESS_KEY_ID=...
OM_BACKUP_DEST_R2_DR_R2_SECRET_ACCESS_KEY=...
OM_BACKUP_DEST_R2_DR_R2_JURISDICTION=eu
```

**Scoped Env Projection (Zero Driver Changes):**
- Let `<KEY>` be `id.toUpperCase().replace(/-/g, '_')` (collision check: reject two destination IDs that normalize to the same `<KEY>`, e.g. `local-disk` and `local_disk`, failing closed with `duplicate_destination_key`).
- **Prefix-shadowing prevention**: Reject any destination pair where `<KEY_A>_` is a prefix of `<KEY_B>_` (e.g. `ssh` and `ssh-eu` → `SSH_` is a prefix of `SSH_EU_`, failing closed with `ambiguous_destination_prefix`), AND assign every `OM_BACKUP_DEST_*` variable strictly to the single longest-matching declared `<KEY>`. Also reject reserved suffixes (`STORAGE_PROVIDER`, `DESTINATIONS`, `DEFAULT_DESTINATION`, `DESTINATION`, `RECIPIENTS_FILE`, `IDENTITY_FILE`, `WORKSPACE`, `RECOVERY_ROOT`, `SOURCE_SERVICE`) from ever being projected into `OM_BACKUP_*`.
- `buildScopedDestinationEnv(baseEnv, key)` starts from `baseEnv` (preserving OS/TLS/proxy vars such as `PATH`, `TMPDIR`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`), **strips ALL `OM_BACKUP_*` keys** except the explicit global runtime allowlist (`OM_BACKUP_RESERVE_BYTES`, `OM_BACKUP_WORKSPACE`, `OM_BACKUP_RECIPIENTS_FILE`, `OM_BACKUP_IDENTITY_FILE`, `OM_BACKUP_BINARIES_DIR`, `OM_BACKUP_SOURCE_SERVICE`, `OM_BACKUP_JOBS`, `OM_BACKUP_HEARTBEAT_*`, `OM_BACKUP_PROGRESS_THROTTLE_MS`, `OM_BACKUP_RETENTION_DAYS`, `OM_BACKUP_FRESHNESS_HOURS`, `OM_BACKUP_REQUIRE_VERIFIED_FOR_FRESHNESS`, `OM_BACKUP_CRON`), and projects only this destination's `OM_BACKUP_DEST_<KEY>_<SUFFIX>` keys (excluding metadata keys `PROVIDER`, `LABEL`, `RETENTION_DAYS`, `FRESHNESS_HOURS`) to `OM_BACKUP_<SUFFIX>`. This strips both built-in (`S3_*`, `R2_*`, `GCS_*`, `AZURE_*`, `SSH_*`, `OUTPUT_DIR`) and any third-party custom `OM_BACKUP_<VENDOR>_*` variables so sibling destinations can never bleed credentials into each other.
- **Ambient cloud SDK identity note**: Cloud SDK default credential chains (`DefaultAzureCredential` in `@open-mercato/enterprise-backup-storage-azure-blob` and GCP ADC in `@open-mercato/enterprise-backup-storage-gcs`) read ambient process environment / metadata server identity rather than the projected `env` object. Deployments needing two distinct GCP or Azure accounts in one process MUST supply explicit per-destination credential variables (`OM_BACKUP_DEST_<KEY>_GCS_KEY_FILE`, `OM_BACKUP_DEST_<KEY>_AZURE_CONNECTION_STRING` / `ACCOUNT_KEY` / `SAS_TOKEN`).
- **Workspace resolution for mixed local + remote deployments**: Whenever *any* declared destination has `mode === 'remote'`, `OM_BACKUP_WORKSPACE` or `OM_RECOVERY_ROOT` is required globally (never silently derived from a sibling local directory destination's `outputDir/.workspace`).
- **Read-only descriptor resolution (no driver FD/client leaks)**: The status, runs, and schedules GET handlers resolve backup config with `describeOnly: true`. For plugin destinations, the host validates settings and uses the additive Contract v1 `resolveStaticDescriptor(settings)` hook when present. It provides the canonical fingerprint and non-secret destination summary without constructing SDK/SFTP clients or reading credential files. The first-party Azure Blob, R2, GCS, and SSH packages implement the hook. If an older driver omits it, the host creates the driver, reads its descriptor, and immediately calls `close()` when available. A throwing hook reports invalid settings without falling back to driver creation. CLI `configure --json` keeps using `staticOnly` for metadata-only resolution without loading packages.
- When a required variable is missing for destination `<id>`, `missingHints` rewrites the canonical `OM_BACKUP_<SUFFIX>` env var name back to the exact operator-facing variable `OM_BACKUP_DEST_<KEY>_<SUFFIX>` so the Admin UI setup banner and `mercato-backup configure` show copy-pasteable variable names!
- If any stale top-level single-target storage vars (`OM_BACKUP_STORAGE_PROVIDER`, `OM_BACKUP_S3_*`, `OM_BACKUP_OUTPUT_DIR`, `OM_BACKUP_R2_*`, `OM_BACKUP_GCS_*`, `OM_BACKUP_AZURE_*`, `OM_BACKUP_SSH_*`) are also set alongside `OM_BACKUP_DESTINATIONS`, `OM_BACKUP_DESTINATIONS` wins and `providerWarnings` / `configure` emits non-fatal warnings naming every ignored top-level variable.
- **Duplicate target fingerprint guard**: If two distinct configured destinations resolve to the exact same canonical `storageTargetFingerprint` (e.g. pointing at the same SSH host+port+dir or same local directory), mark the duplicate destination unconfigured with error code `duplicate_target_fingerprint` so two destinations cannot silently overwrite or expire each other's archives.

### 2. Domain Research & Alternatives Considered

Benchmarked against **pgBackRest** (`repo1`, `repo2`, ...), **Autorestic** (multi-backend locations + cron hooks), and **Borgmatic** (multi-repository YAML configs):
- **Adopted:**
  - *pgBackRest multi-repo (`repo1-type`, `repo2-type`, per-repo `retention-full`)*: Named independent repositories with per-repository retention policies, per-repository health/freshness reporting, and explicit `--repo` / `--destination` selection in CLI commands.
  - *Autorestic / Borgmatic*: Independent schedules per destination (e.g. frequent local snapshots + daily offsite archival) with non-destructive isolation when one destination is temporarily unreachable or misconfigured (healthy destinations continue running while the unhealthy destination reports degraded status).
- **Intentionally skipped in v1:**
  - *Single-dump simultaneous multi-target fan-out (teeing one `pg_dump`/COPY stream to N targets in one run)*: Couples slow remote network backpressure (e.g., offsite SSH) to fast local disk writes and complicates partial-run resume journals and per-destination `manifestSha256` custody. Independent per-destination `BackupRun` rows serialized via the FIFO single-flight queue keep resume, verify, manifest download, and retention completely orthogonal and debuggable.
  - *DB-stored destination credentials or UI credential forms*: Violates disaster-recovery isolation (credentials must survive database loss and remain outside SQL dumps and browser memory).
  - *Cross-destination archive replication/copying*: Operators who want bucket-to-bucket replication without a second database read can still use provider-native replication (S3 CRR / R2 / GCS dual-region).

## 📝 Delta

### Capability: multi-destination-backups-and-schedules

#### ADDED Requirement: Declarative Multi-Destination Configuration and Scoped Env Isolation
The system SHALL support declaring an arbitrary number of named backup storage destinations (up to 20) via `OM_BACKUP_DESTINATIONS=<id1>,<id2>,...`, `OM_BACKUP_DEFAULT_DESTINATION=<id>`, and per-destination `OM_BACKUP_DEST_<KEY>_*` environment variables (`PROVIDER`, optional `LABEL`, `RETENTION_DAYS`, `FRESHNESS_HOURS`, and driver-specific env suffixes), projecting each destination into an isolated `OM_BACKUP_*` environment for existing Contract v1 drivers without cross-destination credential leakage, while keeping single-target configurations working unchanged as an implicit `default` destination.

##### Scenario: Configure local disk, SSH/SFTP, and Cloudflare R2 simultaneously
- WHEN `OM_BACKUP_DESTINATIONS=local-disk,offsite-ssh,r2-dr` is set with valid `OM_BACKUP_DEST_<KEY>_PROVIDER` and scoped settings for `open-mercato/directory`, `open-mercato/ssh`, and `open-mercato/cloudflare-r2`
- THEN `resolveBackupConfig()` returns all three resolved destinations in `config.destinations` with distinct `id`, `label`, `providerId`, `fingerprint`, `retentionDays`, and `freshnessHours`, and `GET /api/backups/status` returns `configured: true` with per-destination health in `destinations[]`

##### Scenario: Two destinations of the same provider kind stay strictly isolated
- WHEN `OM_BACKUP_DESTINATIONS=ssh-eu,ssh-us` are both configured with `open-mercato/ssh` and `ssh-us` is missing `OM_BACKUP_DEST_SSH_US_SSH_KNOWN_HOSTS_FILE`
- THEN `ssh-eu` resolves as `configured: true`, `ssh-us` resolves as `configured: false` with `missing: ['OM_BACKUP_DEST_SSH_US_SSH_KNOWN_HOSTS_FILE']` (never falling back to `ssh-eu`'s or top-level `OM_BACKUP_SSH_KNOWN_HOSTS_FILE`), and backups to `ssh-eu` continue unaffected

##### Scenario: Reject duplicate destination keys, ambiguous prefixes, or colliding target fingerprints fail-closed
- WHEN two destination IDs normalize to the same env key (e.g. `local-disk,local_disk`), have a prefix-shadowing relationship (e.g. `ssh,ssh-eu`), or resolve to identical canonical `storageTargetFingerprint` values
- THEN `resolveBackupConfig()` marks the conflicting entry invalid (`duplicate_destination_key` / `ambiguous_destination_prefix` / `duplicate_target_fingerprint`) and refuses to activate it

#### ADDED Requirement: Per-Destination Manual Runs and FIFO Single-Flight Queuing
The system SHALL allow `POST /api/backups/runs` to target a specific `destinationId` (or an array `destinationIds` of 1..N configured destinations, defaulting to `defaultDestinationId` when omitted). It persists the destination ID and fingerprint on insert and rejects a duplicate pending or running run for the same destination with `409 backup_running`. A resume may join the queue while another destination is running.

- Every worker-backed manual, scheduled, or resumed run enters `pending` before its export can be claimed. A scheduler delivery admits a run once per `scheduleDeliveryKey` before attempting a claim. Allocate its database enqueue sequence under `BACKUP_SINGLE_FLIGHT_LOCK_KEY` in the admission transaction, in request order for batches. An explicit resume gets a new sequence. Delivery retries and duplicate deliveries reuse the pending row and its sequence.
- Under the same lock, the claim transaction reconciles stale runs and checks for a live running run. The worker may transition its row to `running` only if no run is live and its row is the oldest eligible pending row. Pending rows remain eligible during delivery backoff. Terminal rows are excluded. Queue delivery order and per-process concurrency do not determine claim order.
- A claim blocked by a live run or an older eligible row must retry without changing its own status or sequence. Reconciliation preserves pending rows waiting on a live heartbeat or FIFO contention. Definitive enqueue failures and unrecoverable abandoned deliveries must reach a terminal state through failure handling or reconciliation so they cannot block the queue indefinitely. Recovery must distinguish abandoned deliveries from live retries and recover the original pending row before declaring a delivery abandoned. The API's queued run list follows the same persisted order.

##### Scenario: Trigger manual backup to a specific destination while another destination is running
- WHEN a backup run for `offsite-ssh` is currently `running` (including runs lasting longer than `heartbeatStaleMs`) and a superadmin submits `POST /api/backups/runs` with `{ "destinationId": "local-disk", "label": "Pre-deploy" }`
- THEN the API creates a `pending` `BackupRun` with `storageDestinationId = 'local-disk'` and its target `storageTargetFingerprint` (`202 Accepted`), enqueues it on `backups-run`, `GET /api/backups/status` does NOT prematurely expire the waiting `pending` run while `offsite-ssh` has a live heartbeat, and the worker executes `local-disk` automatically after `offsite-ssh` finishes without returning `409` or deadlocking

##### Scenario: Reject duplicate concurrent trigger for the same destination
- WHEN `offsite-ssh` already has a `running` or `pending` run and a superadmin submits `POST /api/backups/runs` with `{ "destinationId": "offsite-ssh" }`
- THEN the API refuses with `409` (`code: 'backup_running'`) naming the active/pending run ID

##### Scenario: Fan-out manual trigger for multiple selected destinations
- WHEN a superadmin selects both `local-disk` and `offsite-ssh` in **Back up now** (`POST /api/backups/runs` with `{ "destinationIds": ["local-disk", "offsite-ssh"], "label": "Pre-upgrade" }`)
- THEN the API validates all selected destinations atomically in one transaction, creates and enqueues one independent `BackupRun` per destination in order (`202 Accepted` preserving top-level `{ runId, progressJobId }` and adding `runIds` / `runs`), and if a mid-batch queue enqueue fails, marks only un-enqueued `pending` rows `failed` (`errorCode: 'enqueue_failed'`) and reports the partial failure explicitly

##### Scenario: Preserve FIFO across worker processes, retry and restart
- WHEN worker A runs the first backup, worker B receives the second backup and retries because A is active, and a third destination submits a run while the second delivery is in backoff
- THEN after A finishes, even if a restarted worker receives the third delivery before the second is redelivered, the database claim defers the third until the second has claimed and finished or reached a terminal state. Assert the order of successful claims and that no two exports run concurrently.

#### ADDED Requirement: Multi-Schedule Management Bound to Individual Destinations
The system SHALL allow superadmins with `backups.schedule` permission to create, edit, toggle, and delete multiple backup schedules (up to 20) via `GET/PUT /api/backups/schedules`, each bound to a specific `destinationId` (stored in `ScheduledJob.targetPayload.destinationId`) with its own `label`, `preset`, `cron` (≥ 1 hour interval, UTC), `enabled` flag, and `verifyAfter` flag, protected by optimistic locking (`expectedVersions`).

##### Scenario: Run local disk twice daily and SSH once daily
- WHEN a superadmin saves two schedules via `PUT /api/backups/schedules`: `{ destinationId: "local-disk", preset: "twice_daily", cron: "0 0,12 * * *", enabled: true }` and `{ destinationId: "offsite-ssh", preset: "daily", cron: "0 2 * * *", enabled: true, verifyAfter: true }`
- THEN `@open-mercato/scheduler` registers two distinct system `ScheduledJob` records under `sourceModule: 'backups'`, each fires independently with its own `scheduleDeliveryKey`, enqueues a `BackupRun` bound to its target `destinationId`, and runs `verifyAfter` only on `offsite-ssh`

##### Scenario: Orphaned destination on an existing schedule degrades safely
- WHEN an operator removes `r2-dr` from `OM_BACKUP_DESTINATIONS` while an enabled schedule still references `destinationId: "r2-dr"`
- THEN `GET /api/backups/schedules` returns `destinationConfigured: false` and `destinationMissing: true` for that schedule, the worker logs and skips execution with error code `destination_not_configured` without affecting other destinations' schedules, and `PUT /api/backups/schedules` allows deleting or reassigning the schedule (refusing to enable a schedule targeting an unconfigured destination with `412`)

##### Scenario: A fresh local backup cannot mask an unavailable scheduled offsite target
- WHEN the local destination has a fresh backup and an enabled schedule still targets an offsite destination whose required key file is missing or whose ID was removed from the registry
- THEN `GET /api/backups/status` retains `configured: true` for the working local destination and returns aggregate `freshnessState: 'stale'`. A declared but broken target surfaces its configuration hints in `destinations[]`. A removed target remains visible through the orphaned schedule in `GET /api/backups/schedules`.

#### ADDED Requirement: Per-Destination Retention Safety Floor and Standalone CLI `--destination`
The retention worker (`executeBackupRetention`) SHALL iterate over every configured destination independently, applying each destination's effective `retentionDays` and always protecting the newest completed backup **per destination**; and `mercato-backup` CLI SHALL accept `--destination <id>` (or `OM_BACKUP_DESTINATION=<id>`) across `configure`, `preflight`, `create`, `status`, `verify`, `restore`, and `exercise`.

##### Scenario: Retention protects newest archive on every destination independently
- WHEN `local-disk` has `retentionDays: 7` with completed runs from 2 days ago and 10 days ago, and `offsite-ssh` has `retentionDays: 35` with only one completed run from 40 days ago
- THEN `executeBackupRetention()` expires and deletes only the 10-day-old `local-disk` archive, keeps the 2-day-old `local-disk` archive, and **protects** the 40-day-old `offsite-ssh` archive because it is the newest completed backup for `offsite-ssh`

##### Scenario: Standalone CLI restores from a named multi-destination target
- WHEN `OM_BACKUP_DESTINATIONS=local-disk,offsite-ssh` is set and an operator runs `mercato-backup restore --destination offsite-ssh --artifact-id <BACKUP_ID> --trusted-manifest-sha256 <SHA256> --target-service scratch --confirm-target <CHALLENGE> ...`
- THEN `mercato-backup` resolves `open-mercato/ssh` using the scoped `OM_BACKUP_DEST_OFFSITE_SSH_*` environment, enforces all three Enterprise rights gates, streams and verifies the archive, and restores quarantined without requiring top-level `OM_BACKUP_SSH_*` variables

#### MODIFIED Requirement: Remote-Mode Resolution, Verify/Resume/Delete, and Status API
The system SHALL extend `GET /api/backups/status`, `GET /api/backups/runs`, `verifyService`, `deletionService`, and `runService` so every run resolves its target destination by matching `storageTargetFingerprint` across all configured destinations (falling back to `storageDestinationId` + fingerprint verification), marking a run foreign (`matchesActiveTarget: false`) only when its `storageTargetFingerprint` matches **none** of the currently configured destinations.

##### Scenario: Single-destination legacy configuration remains 100% backward compatible
- WHEN `OM_BACKUP_DESTINATIONS` is unset and legacy `OM_BACKUP_STORAGE_PROVIDER=open-mercato/ssh` (or `OM_BACKUP_S3_BUCKET` / `OM_BACKUP_OUTPUT_DIR`) is configured
- THEN `GET /api/backups/status` returns the exact existing top-level `target`, `destination`, `freshnessState`, `configured`, and `missing` fields plus a 1-element `destinations` array with `id: 'default'`, and all existing `backup_runs` match `matchesActiveTarget: true`

##### Scenario: Verify, manifest download, and delete work for any configured destination
- WHEN both `local-disk` and `offsite-ssh` are configured and completed runs exist on both
- THEN verifying a `local-disk` run verifies in place on local disk, verifying an `offsite-ssh` run streams over SFTP into private staging, and deleting an archive routes directly for `local` destinations or through the worker queue (`202`) for `remote` destinations — even when the other destination is marked default

Frozen by: `packages/enterprise/src/modules/backups/__tests__/config-freshness.test.ts`, `packages/enterprise/src/modules/backups/__tests__/storage.test.ts`, `packages/enterprise/src/modules/backups/__tests__/storage-providers.test.ts`, `packages/enterprise/src/modules/backups/__tests__/run-worker.test.ts`, `packages/enterprise/src/modules/backups/__tests__/verify-resume.test.ts`, `packages/enterprise/src/modules/backups/__tests__/retention.test.ts`, `packages/enterprise/src/modules/backups/__tests__/schedules.test.ts`, `packages/enterprise/src/modules/backups/__tests__/api-runs-status.test.ts`, `packages/enterprise/src/modules/backups/__tests__/cli-remote.test.ts`, `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-DELETE-001.spec.ts`, `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-RUN-CLAIM-001.spec.ts`

#### MODIFIED Requirement: Admin Panel Backups UI for Multiple Destinations and Per-Destination Schedules
The `Settings → System → Backups` page (`/backend/config/backups`) SHALL render a multi-destination overview (`BackupDestinationsGrid` + shared encryption/custody strip), a multi-schedule management panel (`BackupSchedulesPanel` with Add/Edit/Toggle/Delete bound to individual destinations), a destination-selectable `BackupRunNowDialog`, a queue-aware `BackupCurrentRunCard`, and a destination-filterable `BackupHistoryTable` with per-row destination badges and destination-accurate CLI restore commands.

##### Scenario: Admin UI displays arbitrary destinations, independent schedules, and destination filtering
- WHEN `local-disk`, `offsite-ssh`, and `r2-dr` are configured with independent schedules
- THEN `/backend/config/backups` displays one card per destination (with freshness badge, provider badge, retention window, archive count/size, and quick **Back up now** action), lists all schedules with destination pills and toggle switches, lets **Back up now** target one or multiple destinations, and filters History by destination while updating the CLI restore snippet to include `--destination <id>`

Frozen by: `packages/enterprise/src/modules/backups/__tests__/BackupDestinationCard.test.tsx`, `packages/enterprise/src/modules/backups/__tests__/BackupsPageClient.test.tsx`, `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-UI-001.spec.ts`, `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-UI-004.spec.ts`, `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-SCHEDULE-001.spec.ts`, `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-PROVIDERS-001.spec.ts`

## 📝 Architecture

```mermaid
flowchart TD
  subgraph Config["Env & App Manifest (EXISTING + EXTENDED)"]
    Env["EXTENDED: OM_BACKUP_DESTINATIONS + OM_BACKUP_DEST_<KEY>_*<br/>(or legacy OM_BACKUP_STORAGE_PROVIDER / S3 / OUTPUT_DIR)"]
    Manifest["EXISTING (PR #11973): src/providers/backup-storage.ts<br/>-> .mercato/generated/backup-storage-providers.generated.ts"]
    Resolver["EXTENDED: config.ts -> resolveBackupConfig()<br/>+ buildScopedDestinationEnv()"]
    Env --> Resolver
    Manifest --> Resolver
  end

  subgraph Scheduler["Multi-Schedule Layer (EXTENDED)"]
    SchedApi["EXTENDED: GET/PUT /api/backups/schedules"]
    SchedSvc["EXTENDED: scheduleService.ts<br/>ScheduledJob.targetPayload.destinationId"]
    SchedMod["EXISTING: @open-mercato/scheduler"]
    SchedApi --> SchedSvc --> SchedMod
  end

  subgraph Execution["FIFO Queue & Services (EXTENDED)"]
    RunsApi["EXTENDED: POST /api/backups/runs (destinationId / destinationIds)<br/>GET /api/backups/runs?destinationId=..."]
    RunQueue["EXISTING: backups-run queue (concurrency: 1)<br/>FIFO across destinations under BACKUP_SINGLE_FLIGHT_LOCK_KEY"]
    RunSvc["EXTENDED: runService.ts (resolves target by destinationId/fingerprint)"]
    VerifySvc["EXTENDED: verifyService.ts + deletionService.ts<br/>(fingerprint lookup across all configured destinations)"]
    RetSvc["EXTENDED: retentionService.ts<br/>(per-destination sweep + per-destination newest-completed floor)"]
    RunsApi --> RunQueue
    SchedMod --> RunQueue
    RunQueue --> RunSvc
  end

  subgraph Drivers["Contract v1 Drivers (EXISTING — ZERO CHANGES)"]
    Dir["open-mercato/directory"]
    S3["open-mercato/s3"]
    SSH["open-mercato/ssh"]
    R2["open-mercato/cloudflare-r2"]
    GCS["open-mercato/gcs"]
    Az["open-mercato/azure-blob"]
  end

  subgraph UI["Admin UI (EXTENDED)"]
    Page["BackupsPageClient.tsx"]
    DestGrid["NEW: BackupDestinationsGrid.tsx"]
    SchedPanel["NEW: BackupSchedulesPanel.tsx + BackupScheduleDialog.tsx"]
    RunDlg["EXTENDED: BackupRunNowDialog.tsx (multi-destination picker)"]
    Hist["EXTENDED: BackupHistoryTable.tsx (destination filter & column)"]
    Page --> DestGrid
    Page --> SchedPanel
    Page --> RunDlg
    Page --> Hist
  end

  CLI["EXTENDED: mercato-backup CLI (--destination <id>)"]

  Resolver --> RunSvc
  Resolver --> VerifySvc
  Resolver --> RetSvc
  Resolver --> CLI
  RunSvc --> Drivers
  VerifySvc --> Drivers
  RetSvc --> Drivers
  CLI --> Drivers
  UI --> RunsApi
  UI --> SchedApi
```

**Architecture takeaway:** Projecting `OM_BACKUP_DEST_<KEY>_*` into an isolated `OM_BACKUP_*` environment inside `config.ts` / `storageHost.ts` lets every existing built-in, Enterprise, and custom Contract v1 driver support unlimited concurrent definitions with **zero changes to `@open-mercato/shared/lib/backups/storage-driver` or any driver package**. All multi-destination orchestration lives inside `packages/enterprise/src/modules/backups/`.

### Module & File Placement

| Path | Change | Responsibility |
|---|---|---|
| `packages/enterprise/src/modules/backups/lib/config.ts` | Modified | Parse `OM_BACKUP_DESTINATIONS` + `OM_BACKUP_DEFAULT_DESTINATION`, `buildScopedDestinationEnv()`, per-destination `retentionDays`/`freshnessHours`, duplicate key & fingerprint guards, legacy single-target fallback (`id: 'default'`) |
| `packages/enterprise/src/modules/backups/lib/storageTarget.ts` | Modified | Helpers `findDestinationById()`, `findDestinationByFingerprint()`, `resolveRunTargetConfig()` |
| `packages/enterprise/src/modules/backups/lib/cliRemote.ts` & `lib/engine/cli/main.ts` | Modified | `--destination <id>` / `OM_BACKUP_DESTINATION` support across all CLI subcommands; static `destinations[]` output in `configure --json` |
| `packages/enterprise/src/modules/backups/data/entities.ts` & `migrations/` | Modified / New | Additive nullable `storage_destination_id` and `enqueue_sequence` columns + indexes on `backup_runs` |
| `packages/enterprise/src/modules/backups/data/validators.ts` & `lib/apiSchemas.ts` | Modified | Destination ID regex, `destinationId`/`destinationIds` on run create, `destinationId` filter on list, `destinationId`/`label` on schedules, `destinations[]` + `queuedRuns[]` in status |
| `packages/enterprise/src/modules/backups/lib/runService.ts` | Modified | Per-destination trigger validation, FIFO queuing across distinct destinations, `storageDestinationId` persistence, per-destination progress metadata |
| `packages/enterprise/src/modules/backups/lib/verifyService.ts` & `deletionService.ts` | Modified | Resolve run's storage driver by matching `storageTargetFingerprint` across all configured destinations |
| `packages/enterprise/src/modules/backups/lib/retentionService.ts` | Modified | Loop over every configured destination; enforce per-destination `retentionDays` and per-destination newest-completed safety floor |
| `packages/enterprise/src/modules/backups/lib/scheduleService.ts` | Modified | Store/read `destinationId` & `label` in `ScheduledJob.targetPayload`, validate destination configuration, annotate orphaned schedules, enforce max 20 schedules |
| `packages/enterprise/src/modules/backups/api/{status,runs,schedules}/route.ts` | Modified | Expose multi-destination status, destination-scoped run creation/filtering, and multi-schedule CRUD |
| `packages/enterprise/src/modules/backups/components/*` | New / Modified | `BackupDestinationsGrid`, `BackupCustodyBar`, `BackupSchedulesPanel`, `BackupScheduleDialog`, updated `BackupRunNowDialog`, `BackupCurrentRunCard`, `BackupHistoryTable`, `BackupKpiRow`, `BackupsPageClient` |
| `packages/enterprise/src/modules/backups/i18n/{en,pl,de,es,ko}.json` | Modified | Translations for all new destination & schedule UI copy (zero hardcoded strings) |

### Frontend Architecture Contract

- **Server/Client boundary**: `packages/enterprise/src/modules/backups/backend/config/backups/page.tsx` remains a thin Server Component checking RBAC permissions (`backups.view`, `backups.manage`, `backups.schedule`) and rendering `<BackupsPageClient initialPermissions={...} />`.
- **`"use client"` ledger**:
  - `BackupsPageClient.tsx` (existing) — orchestrates API polling, SSE `useAppEvent`, guarded mutations, and destination filter state.
  - `BackupDestinationsGrid.tsx` (new) — interactive destination cards with per-card "Back up now" trigger and filter toggle; existing `BackupDestinationCard.tsx` export is retained and adapted to render a single destination card (keeping existing unit tests and single-destination composition working).
  - `BackupSchedulesPanel.tsx` + `BackupScheduleDialog.tsx` (new, replacing single-schedule `BackupScheduleCard.tsx` while keeping `BackupScheduleCard` re-exported if referenced) — manages N destination-bound schedules via `CrudForm` / `Dialog` with optimistic locking (`expectedVersions`).
  - `BackupRunNowDialog.tsx` (existing, extended) — multi-select destination picker with `accent-indigo` selection state and `Cmd/Ctrl+Enter` submit.
  - `BackupCurrentRunCard.tsx` & `BackupHistoryTable.tsx` (existing, extended) — queue list display + destination filter chips and destination column.
- **Client blob guardrail**: Zero driver code, credentials, `ssh2`, or Node.js modules are ever imported from client components; only sanitized DTOs from `/api/backups/*` cross the wire.
- **Provider/bootstrap scope**: No new React Context providers or root layout wrappers. All state stays local to `BackupsPageClient`.
- **Budgets & evidence**: Zero new frontend npm dependencies; reuses `@open-mercato/ui` (`DataTable`, `CrudForm`, `Dialog`, `StatusBadge`, `Alert`, `Button`, `Switch`, `RowActions`, `EmptyState`, `useConfirmDialog`, `useGuardedMutation`, `apiCall`). Hydration and interactive flows verified via Playwright (`TC-BACKUPS-MULTI-DEST-001.spec.ts`).

## 📝 Data Model

```mermaid
erDiagram
  BACKUP_RUNS {
    uuid id PK
    text status
    text trigger
    uuid schedule_id
    text schedule_delivery_key UK
    text storage_destination_id "NEW nullable (e.g. local-disk, offsite-ssh, default)"
    bigint enqueue_sequence "NEW nullable, assigned at queue admission"
    text storage_provider_id "EXISTING (e.g. open-mercato/ssh)"
    text storage_target_fingerprint "EXISTING canonical sha256 binding"
    text storage_prefix
    timestamp finished_at
    timestamp retention_expires_at
  }

  SCHEDULED_JOBS {
    uuid id PK
    text source_module "backups"
    text schedule_value "5-field UTC cron"
    boolean is_enabled
    jsonb target_payload "EXTENDED: destinationId, label, preset, verifyAfter"
    timestamp updated_at "optimistic lock version"
  }

  SCHEDULED_JOBS ||--o{ BACKUP_RUNS : "triggers (schedule_id)"
```

### Changes to `BackupRun` (`backup_runs`)
- **New column**: `storage_destination_id` (`text`, `nullable: true`) mapped to `storageDestinationId?: string | null`.
- **FIFO migration (Phase 2)**: Add nullable `enqueue_sequence` using a database sequence and index pending runs by enqueue sequence. Drain existing worker-backed pending runs before enabling FIFO admission and claims, so no pending row lacks an order and no old worker bypasses the new claim check. Historical rows can keep a null sequence.
- **New index**: `backup_runs_destination_status_finished_idx` on `(storage_destination_id, status, finished_at)`.
- **Migration**: `packages/enterprise/src/modules/backups/migrations/Migration20261209120000_backup_storage_destination.ts` (strictly additive `ALTER TABLE "backup_runs" ADD COLUMN "storage_destination_id" text null` + index creation; reversible `down()` drops index and column) + `.snapshot-open-mercato.json` update.
- **Backfill**: Not required. Existing rows with `storage_destination_id IS NULL` match any configured destination whose `storageTargetFingerprint` matches `row.storageTargetFingerprint` (displaying that destination's current label/id when matched, or `"Previous target"` when foreign).
- **Sensitive data**: `backup_runs` and `ScheduledJob.targetPayload` store **zero** credentials, hostnames, bucket names, private keys, or PII — only opaque slugs (`storage_destination_id`), provider IDs, and SHA-256 fingerprints. No `encryption.ts` map changes are required.

### `ScheduledJob.targetPayload` Shape (`@open-mercato/scheduler`)
```ts
export interface BackupScheduleTargetPayload {
  trigger: 'schedule'
  scheduleId: string
  destinationId: string        // NEW (defaults to defaultDestinationId on legacy rows)
  label?: string | null        // NEW optional human name (max 80 chars)
  preset: 'daily' | 'twice_daily' | 'weekly' | 'custom'
  verifyAfter: boolean
}
```

## 📝 API Contracts

All changes are **ADDITIVE-ONLY** under `BACKWARD_COMPATIBILITY.md` §7. Existing single-destination API clients and uptime monitors continue working without modification.

### 1. `GET /api/backups/status` (`backups.view`)

Preserves all existing top-level fields (`freshnessState`, `target`, `destination`, `configured`, `missing`, `activeRunId`, `archiveCount`, `foreignArchiveCount`, `totalSizeBytes`, etc.) mapped to the default destination / instance aggregate, with explicit top-level aggregation rules:
- **`configured`**: `true` when global custody (`recipientsFile`, `workspaceDir`, `sourceService`) is valid AND at least one declared destination is configured (partial misconfigurations of sibling destinations surface on that destination's card and in `destinations[i].missing` without disabling healthy destinations).
- **`freshnessState`** in multi-destination mode uses the distinct destination IDs referenced by enabled backup schedules, resolving legacy schedule payloads without an ID to the default destination as the scheduler does. If there are no enabled backup schedules, monitor all declared IDs. Establish this set before resolving current configuration, so a failed resolver or a removed ID referenced by an enabled schedule remains monitored. Apply this precedence:
  1. Any monitored ID is missing from the registry or resolves as unconfigured → `'stale'`, even if no monitored destination has completed a backup.
  2. No monitored destination has completed a backup for its current target → `'never'`.
  3. Any monitored destination is `'stale'` or `'never'` → `'stale'`.
  4. Every monitored destination is `'ok'` → `'ok'`.
  Preserve the existing single-target calculation when multi-destination mode is off. If enabled schedules still carry explicit multi-destination bindings after the registry is removed, continue monitoring those IDs until the schedules are disabled, deleted, or reassigned.

Adds:

```ts
{
  // ...existing top-level fields preserved unchanged...
  multiDestination: boolean,            // true when OM_BACKUP_DESTINATIONS is declared
  defaultDestinationId: string | null,  // e.g. 'offsite-ssh' or 'default'
  queuedRunCount: number,               // count of pending runs waiting for single-flight lock
  queuedRuns: Array<{
    id: string
    destinationId: string | null
    destinationLabel: string | null
    providerId: string | null
    trigger: 'manual' | 'schedule' | 'cli'
    label: string | null
    createdAt: string
  }>,
  destinations: Array<{
    id: string                          // e.g. 'local-disk', 'offsite-ssh', 'default'
    label: string                       // e.g. 'Local NVMe', 'EU Offsite SSH'
    isDefault: boolean
    configured: boolean
    missing: string[]                   // operator-facing OM_BACKUP_DEST_<KEY>_* names
    missingHints: Array<{ envVar: string; hintKey?: string; defaultHint: string }>
    errorCode: string | null
    providerId: string | null
    kind: BackupStorageKind | null
    mode: 'local' | 'remote' | null
    capabilities?: BackupStorageCapabilities
    locationSummary: string | null      // sanitized non-secret summary (host + dir, bucket + region, etc.)
    bucket: string | null
    container: string | null
    host: string | null
    region: string | null
    prefix: string | null
    endpointHost: string | null
    directoryName: string | null
    retentionDays: number
    freshnessHours: number
    freshnessState: 'ok' | 'stale' | 'never'
    lastCompletedAt: string | null
    lastVerifiedAt: string | null
    lastStatus: BackupRunStatus | null
    lastCompletedDurationMs: number | null
    activeRunId: string | null          // currently running run for this destination
    pendingRunId: string | null         // currently queued pending run for this destination
    archiveCount: number
    totalSizeBytes: number
    scheduleCount: number               // enabled schedules targeting this destination
  }>,
  providerWarnings: string[]
}
```

### 2. `POST /api/backups/runs` (`backups.manage`)

Request body (Zod validated):
```ts
const backupCreateRunSchema = z.object({
  label: z.string().trim().max(120).optional(),
  destinationId: backupDestinationIdSchema.optional(),
  destinationIds: z.array(backupDestinationIdSchema).min(1).max(20).optional(),
}).refine(
  (v) => !(v.destinationId && v.destinationIds),
  { message: 'Specify either destinationId or destinationIds, not both.' },
)
```
- **Target resolution**:
  - Neither passed → `[config.defaultDestinationId]` (100% legacy BC).
  - `destinationId` passed → `[destinationId]`.
  - `destinationIds` passed → deduplicated ordered list.
- **Validation & error codes**:
  - Unknown destination → `400 unknown_destination`.
  - Unconfigured destination → `412 backup_not_configured` (with destination-specific `missing[]`).
  - Target destination already has a `pending` or `running` run → `409 backup_running` (with `activeRunId` and `destinationId`).
  - Another destination is currently `running` → **allowed**: creates `status: 'pending'` row(s) and enqueues on `backups-run` for FIFO execution.
- **Response (`202 Accepted`)**:
  ```json
  {
    "runId": "uuid-of-first-created-run",
    "progressJobId": null,
    "runIds": ["uuid-1", "uuid-2"],
    "runs": [
      { "runId": "uuid-1", "destinationId": "local-disk", "progressJobId": null },
      { "runId": "uuid-2", "destinationId": "offsite-ssh", "progressJobId": null }
    ]
  }
  ```
  (Preserving top-level `runId` and `progressJobId` guarantees 100% compatibility with existing `POST /api/backups/runs` callers and OpenAPI schemas; `runIds` and `runs` are strictly additive.)
- **Partial-enqueue handling**: All selected destinations are validated and claimed atomically in one DB transaction (`storageDestinationId` + `storageTargetFingerprint` written on insert). If `enqueueBackupRun()` fails midway through a multi-destination batch, already-enqueued runs remain `pending` while every un-enqueued `pending` row is marked `failed` (`errorCode: 'enqueue_failed'`), and the API returns `503` with `queuedRunIds` and `failedDestinationIds` so the caller has exact state visibility.

### 3. `GET /api/backups/runs` (`backups.view`)

- New optional query param: `?destinationId=<id>` matches runs where `(storage_target_fingerprint = dest.fingerprint OR storage_destination_id = <id>)` (so legacy rows with `storage_destination_id IS NULL` match their configured destination cleanly); `?destinationId=__foreign__` matches runs whose `storage_target_fingerprint` matches no currently configured destination (excluding `pending` runs for configured destinations).
- `isNewestCompleted` on `GET /api/backups/runs`, `GET /api/backups/runs/:id`, and `claimBackupDeletion()` (`deletionService.ts`) is computed **per destination (`storage_target_fingerprint`)** rather than globally, and `archiveLock.ts` (`beginBoundedArchiveDeletion`) + `deletionService.ts` (`lockDirectoryBackupForDeletion`, `prepareWorkerCleanup`, `removeBackupArtifacts`) receive the run's matched destination target config instead of `config.target`.
- Each `BackupRunDto` gains additive fields:
  - `storageDestinationId: string | null`
  - `destinationLabel: string | null` (resolved from current destination matching `storageTargetFingerprint`, falling back to `storageDestinationId`)
  - `matchesActiveTarget: boolean` (true when `storageTargetFingerprint` matches *any* currently configured destination)
  - `matchedDestinationId: string | null` (the currently configured destination ID matched by fingerprint)

### 4. `GET /api/backups/schedules` & `PUT /api/backups/schedules` (`backups.view` / `backups.schedule`)

Each schedule item in `GET` and `PUT` adds optional `destinationId` and `label`:
```ts
export interface BackupScheduleDto {
  id: string
  destinationId: string            // e.g. 'local-disk', 'offsite-ssh', 'default'
  destinationLabel: string | null
  destinationProviderId: string | null
  destinationConfigured: boolean   // false if destination was removed or has missing env
  destinationMissing: boolean      // true if destinationId is not in OM_BACKUP_DESTINATIONS
  label: string | null             // e.g. 'Twice-daily local NVMe'
  enabled: boolean
  preset: 'daily' | 'twice_daily' | 'weekly' | 'custom'
  cron: string
  timezone: 'UTC'
  verifyAfter: boolean
  nextRunAt: string | null
  updatedAt: string
}
```
- `PUT /api/backups/schedules`:
  - Accepts `schedules: BackupScheduleItemInput[]` (0..20 items; omitting `destinationId` defaults to `defaultDestinationId` for BC) + `expectedVersions` for optimistic locking (`409` on concurrent edits).
  - **Empty-list & ID allocation rules**:
    - In single-destination mode (legacy `OM_BACKUP_DESTINATIONS` unset), `listBackupSchedules()` retains the synthetic `BACKUPS_DEFAULT_SCHEDULE_ID` fallback only when no schedules have ever been saved (`schedules` table has 0 backup rows and `seedDefaultBackupSchedules` has not run). In multi-destination mode (`OM_BACKUP_DESTINATIONS` set), `listBackupSchedules()` returns `[]` when 0 schedules exist (rendering an `<EmptyState>` with `+ Add schedule`) so explicitly deleting all schedules never causes a phantom schedule to reappear.
    - New items without `id` always allocate `randomUUID()` (except legacy single-item first save when `BACKUPS_DEFAULT_SCHEDULE_ID` does not exist yet), preventing UUID collisions after deleting the default schedule.
    - `seedDefaultBackupSchedules()` sets `targetPayload.destinationId = config.defaultDestinationId` when seeding the initial default schedule.
  - Refuses enabling a schedule whose `destinationId` is unknown (`400 unknown_destination`) or unconfigured (`412 backup_not_configured`).
  - Allows disabling or deleting an orphaned schedule (`destinationMissing: true`).
  - Uses `pg_advisory_xact_lock(hashtext('backups:schedules'))` inside a single transaction (preserving existing concurrency safety).

### 5. Standalone CLI (`mercato-backup`)

Additive `--destination <id>` flag (and `OM_BACKUP_DESTINATION` env var) on `configure`, `preflight`, `create`, `status`, `verify`, `restore`, and `exercise`:
- **Local directory destinations (`open-mercato/directory`)**: When `--destination <id>` resolves to a local directory destination (`OM_BACKUP_DEST_<KEY>_OUTPUT_DIR`), `cli/main.ts` passes that destination's `outputDir` directly to local create/status/verify/restore/exercise paths (bypassing top-level `resolveRecoveryConfiguration()` `OM_BACKUP_OUTPUT_DIR` fallback).
- **Multi-destination default vs fail-closed restore**: When `OM_BACKUP_DESTINATIONS` declares >1 destination and neither `--destination` nor `--storage-provider` nor `--output`/`--artifact` is provided:
  - `configure` lists all destinations;
  - `create` defaults to `OM_BACKUP_DEFAULT_DESTINATION` (first declared destination if unset);
  - `restore` and `exercise` **fail closed** (`BACKUP_DESTINATION_REQUIRED`, exit code `3`) unless `--destination <id>`, `--storage-provider <id>`, or `--artifact <path>` is explicitly supplied (never guessing which destination to restore from).
- All active CLI commands enforce the 3-flag Enterprise rights gate before driver resolution regardless of whether `--destination` points to a built-in (`directory`/`s3`) or external driver.
- Mutually exclusive with explicit `--storage-provider` when `--destination` resolves a different provider (returns exit-code-3 error `BACKUP_DESTINATION_PROVIDER_CONFLICT`).
- `mercato-backup configure --json` adds `destinations: Array<{ id, label, isDefault, providerId, mode, configured, missingEnv, warnings }>` statically without ever calling `import()` on any driver.
- Example operator commands:
  ```bash
  # Inspect all configured destinations statically
  mercato-backup configure --json

  # Create an encrypted backup directly to offsite-ssh
  mercato-backup create --json --destination offsite-ssh --source-service source

  # Restore from offsite-ssh into an isolated scratch target
  mercato-backup preflight --json --operation restore --destination offsite-ssh \
    --artifact-id <BACKUP_ID> --trusted-manifest-sha256 <SHA256> --target-service scratch
  mercato-backup restore --json --destination offsite-ssh \
    --artifact-id <BACKUP_ID> --trusted-manifest-sha256 <SHA256> \
    --target-service scratch --confirm-target <CHALLENGE>
  ```

## 📝 UI/UX

All proposed UI adheres strictly to `.ai/ds-rules.md` and `.ai/ui-components.md`:
- Semantic tokens only (`bg-card`, `border-border`, `text-foreground`, `text-muted-foreground`, `status-{success,warning,error,neutral}-*`, `accent-indigo` for active selection/toggles — zero hardcoded Tailwind palette colors, zero arbitrary font sizes or spacing).
- Shared primitives: `StatusBadge`, `Alert`, `DataTable`, `CrudForm`, `Dialog`, `Switch`, `Button`, `RowActions`, `EmptyState`, `useConfirmDialog`, `flash()`.
- Keyboard & accessibility: all dialogs support `Cmd/Ctrl+Enter` submit and `Escape` cancel; icon-only buttons carry `aria-label`; destination selector cards use `role="checkbox"` / accessible `<label>` semantics with visible focus rings.
- **Single-destination simplicity preserved**: When only 1 destination is configured, the page remains clean and uncluttered — `BackupDestinationsGrid` renders a single full-width card matching today's layout density, and **Back up now** pre-selects the sole destination automatically.

### Screen Flow & Proposed Visual Mockups (Proposals — Pending Owner Acceptance)

Current live screenshots (baseline from PR #11973 on `/backend/config/backups`):
- Current overview (single SSH destination + single schedule form): [current-01-backups-overview.png](assets/multi-destination-backups-and-schedules/current-01-backups-overview.png)
- Current "Back up now" dialog (no destination picker): [current-02-backups-run-now-dialog.png](assets/multi-destination-backups-and-schedules/current-02-backups-run-now-dialog.png)

Proposed UI mockups (illustrative static HTML proposals rendered in Open Mercato Design System tokens):
1. **Multi-destination overview, schedules list, active queue & filterable history** — [mockup-01-multi-destination-overview.png](assets/multi-destination-backups-and-schedules/mockup-01-multi-destination-overview.png) ([HTML source](assets/multi-destination-backups-and-schedules/mockup-01-multi-destination-overview.html)):
   - **KPI Row (4 cards)**: Overall Freshness (`2/3 fresh · 1 stale`), Encryption (`age · 2 recipients`), Total Archives (`30 archives · 536 MB across 3 destinations`), Destinations (`3 configured · 3 active schedules`).
   - **Destinations Grid (`BackupDestinationsGrid`)**: Responsive 1/2/3-column grid (scales cleanly to arbitrary N destinations, with compact horizontal scroll / collapsible details when N > 6). Each card shows:
     - Storage icon (`HardDrive` / `Server` / `Cloud`), display label (`Local NVMe`, `EU Offsite SSH`, `Cloudflare R2 DR`), slug + `providerId` mono chip, `Local`/`Remote` pill, and `StatusBadge` (`Fresh` / `Stale` / `Never` / `Incomplete`).
     - Non-secret location summary (`127.0.0.1:22222 · /srv/backups`, `om-prod-dr/backups · eu`), per-destination retention window (`7d` / `35d` / `90d`), archive count + size, active schedule summary (`Every 12h · 0 0,12 * * *`), and per-card **Back up now** + **Filter history** quick actions.
   - **Shared Encryption & Custody Strip (`BackupCustodyBar`)**: Compact horizontal bar showing shared `age X25519` recipients + fingerprint, offline verification identity status, bound PostgreSQL service, and `Credentials hidden · env-only` pill (avoiding duplicating custody info on every destination card).
   - **Schedules (`BackupSchedulesPanel`) + Current Run & Queue (`BackupCurrentRunCard`)** (2-column grid):
     - Left: Lists every schedule row with destination pill, label, cadence + UTC cron, next run timestamp, `Verify` badge, inline `Switch` toggle (`accent-indigo`), Edit/Delete icon actions (`aria-label`), orphaned-destination warning badge when applicable, and **`+ Add schedule`** button.
     - Right: Active streaming backup card (destination badge, progress bar, running entities) plus a compact **Queued next** list when additional destination runs are waiting in FIFO order.
   - **History (`BackupHistoryTable`)**: Destination filter chips (`All (30)`, `Local NVMe (14)`, `EU Offsite SSH (12)`, `Cloudflare R2 DR (4)`), **Destination** column showing label + `providerId` (or `"Previous target"` for foreign fingerprints), and row-selected / destination-filtered CLI restore hint using `--destination <id>`.
2. **Destination-selectable "Back up now" dialog** — [mockup-02-run-now-destination-dialog.png](assets/multi-destination-backups-and-schedules/mockup-02-run-now-destination-dialog.png) ([HTML source](assets/multi-destination-backups-and-schedules/mockup-02-run-now-destination-dialog.html)):
   - Multi-select destination list styled with Open Mercato selection accent (`border-accent-indigo bg-accent-indigo/5`), displaying provider ID, mode, last backup time, and disabled state (with reason tooltip) for destinations that are unconfigured or already running/queued.
   - Info alert when >1 destination is selected explaining FIFO sequential execution (`Selected destinations run sequentially to protect database load`).
   - Optional label input + `Start backup (N destinations)` primary button (`Cmd/Ctrl+Enter`).
3. **Add / Edit Backup Schedule dialog** — [mockup-03-schedule-editor-dialog.png](assets/multi-destination-backups-and-schedules/mockup-03-schedule-editor-dialog.png) ([HTML source](assets/multi-destination-backups-and-schedules/mockup-03-schedule-editor-dialog.html)):
   - Destination `<select>` listing every configured destination with provider ID and mode (`Local NVMe · open-mercato/directory`, `EU Offsite SSH · open-mercato/ssh`, `Cloudflare R2 DR · open-mercato/cloudflare-r2`).
   - Optional schedule name, Enabled toggle, Frequency preset (`Daily`, `Every 12 hours`, `Weekly (Sunday)`, `Custom cron`), Time (UTC) / Custom cron field, live Next-run preview banner, `Verify each backup after it completes` checkbox, and subtle non-blocking note when another schedule shares the same UTC minute (explaining automatic FIFO serialization).

## 📝 Edge Cases & Failure Scenarios

| Scenario | Severity | User-Visible Behavior | Mitigation & Rollback / Undo |
|---|---|---|---|
| **Two schedules fire at the exact same UTC minute** (e.g. `02:00` local + `02:00` SSH) | High | Both runs appear in Current run / Queue (`offsite-ssh` running, `local-disk` queued next). Neither fails with `409`. | Each schedule has its own `scheduleId` → distinct `scheduleDeliveryKey`. `backups-run` queue delivers both runs. The database claim under `BACKUP_SINGLE_FLIGHT_LOCK_KEY` enforces persisted FIFO order across worker processes. |
| **One destination is misconfigured or unreachable (e.g. SSH host down)** | High | Only the failing destination's card shows `Failed` / `Incomplete` with its exact `OM_BACKUP_DEST_<KEY>_*` hints; healthy destinations continue backing up and stay `Fresh`. A monitored destination that is missing or unconfigured makes aggregate freshness `stale`. | `resolveBackupConfig()` evaluates each destination independently in `try/catch`; failures are isolated per destination. |
| **Two destinations point to the same physical target** (e.g. same SSH host+port+dir or same local path) | High | Conflicting destination is marked `Setup incomplete` (`duplicate_target_fingerprint`) and cannot be scheduled or triggered. | Canonical `storageTargetFingerprint` uniqueness check across configured destinations prevents cross-destination overwrite or premature retention deletion. |
| **Operator removes a destination from `OM_BACKUP_DESTINATIONS` while runs & schedules exist** | Medium | Existing runs appear in History as `"Previous target"` (`matchesActiveTarget: false`, protected from delete/retention); orphaned schedule shows warning badge and skips execution cleanly. | Re-adding the destination env restores full verify/delete/schedule capability automatically (fingerprint match). Operator can also delete or reassign the orphaned schedule in UI. |
| **Worker crashes mid-run while another destination is queued `pending`** | Medium | Interrupted run transitions to `interrupted` (`resumable: true`) after `heartbeatStaleMs`; queued `pending` run for the next destination proceeds cleanly when picked up. | `reconcileStaleAndFindActiveRun` reconciles stale `running` rows and keeps `pending` rows for other destinations intact; operator can click **Resume** on the interrupted run. |
| **Concurrent schedule edits by two superadmins** | Medium | Second save receives `409 optimistic_lock_conflict` and standard conflict reload prompt. | Preserves existing `expectedVersions` + `pg_advisory_xact_lock('backups:schedules')` transaction in `scheduleService.ts`. |
| **Partial failure on multi-destination manual trigger** | Low | If 1 of 2 selected destinations becomes busy concurrently during `POST /api/backups/runs`, the whole request fails atomically before enqueuing any run (`409`), so the operator never gets a half-queued batch. | Validate all requested `destinationIds` and acquire per-destination duplicate check inside one DB transaction before inserting `BackupRun` rows and enqueuing jobs. |
| **Rollback of the feature** | Low | Reverting `OM_BACKUP_DESTINATIONS` back to single-target `OM_BACKUP_STORAGE_PROVIDER` immediately restores legacy single-destination mode. | Additive nullable column `storage_destination_id` and additive JSON fields require zero destructive rollback; `down()` migration safely drops the column and index. |

## 📝 Risks & Impact Review

- **Backward compatibility (`BACKWARD_COMPATIBILITY.md`)**:
  - **Contract v1 (`@open-mercato/shared/lib/backups/storage-driver`)**: Zero changes (FROZEN/STABLE contract untouched).
  - **REST APIs (`GET /api/backups/status`, `POST/GET /api/backups/runs`, `GET/PUT /api/backups/schedules`)**: Strictly ADDITIVE-ONLY fields and optional parameters. Legacy single-destination clients and uptime monitors work identically.
  - **Database schema**: Strictly additive nullable column `backup_runs.storage_destination_id` + index. Zero destructive changes; zero data migration required.
  - **CLI (`mercato-backup`)**: Strictly additive `--destination` flag and `destinations[]` field in `configure --json`.
- **Security boundaries**:
  - Credentials, SSH private keys, `known_hosts`, and age identities remain **strictly env-only / `0600` host files** — never persisted in PostgreSQL, never returned in API responses, never editable in the browser.
  - Env projection strips all top-level and sibling-destination `OM_BACKUP_*` storage vars to guarantee strict credential isolation between destinations.
  - RBAC unchanged: `backups.view`, `backups.manage`, `backups.schedule` remain superadmin-only. Restore remains strictly CLI-only.
- **Operational risk (Postgres load)**:
  - Allowing arbitrary destinations increases total daily dump frequency if operators schedule many destinations aggressively. Mitigated by (a) FIFO serialization through the database claim, (b) existing 1-hour minimum cron interval per schedule, (c) cap of 20 destinations and 20 schedules, and (d) explicit queue visibility in `BackupCurrentRunCard`.

## 📋 Phasing

- **Phase 1 — Multi-Destination Config, Schema & CLI `--destination`**: Multi-destination env parser with isolated env projection, `storage_destination_id` migration, and standalone CLI `--destination` support. Independently shippable & testable via unit + CLI tests.
- **Phase 2 — Per-Destination Runs, FIFO Queue, Verify/Delete & Retention**: Destination-aware `POST/GET /api/backups/runs`, FIFO queuing across distinct destinations, fingerprint-based multi-destination verify/resume/delete, per-destination retention safety floor, and expanded `GET /api/backups/status`.
- **Phase 3 — Multi-Destination Scheduling API & Service**: Bind `ScheduledJob.targetPayload.destinationId` + `label`, orphaned-destination guards, multi-schedule validation & optimistic locking in `scheduleService.ts` and `api/schedules/route.ts`.
- **Phase 4 — Open Mercato Admin UI, 5-Locale i18n, Integration Tests, Docs & Archive**: `BackupDestinationsGrid`, `BackupCustodyBar`, `BackupSchedulesPanel` + `BackupScheduleDialog`, updated `BackupRunNowDialog`, `BackupCurrentRunCard`, `BackupHistoryTable`, translations (`en`/`pl`/`de`/`es`/`ko`), Playwright integration tests, operator docs, and capability archive.

## 📋 Implementation Plan

> Compatible with `om-auto-create-pr` (`Source doc: .ai/specs/enterprise/2026-12-08-multi-destination-backups-and-schedules.md`). Every Step leaves the application compiling and tests green.

### Phase 1: Multi-Destination Config, Schema & CLI `--destination`

1. **1.1 Characterization tests for existing single-target config & CLI behavior**
   - Verify existing `config-freshness.test.ts`, `storage-providers.test.ts`, and `engine-cli-output.test.ts` pass and add baseline assertions locking legacy `storageTargetFingerprint` and `GET /api/backups/status` shapes when `OM_BACKUP_DESTINATIONS` is unset.
2. **1.2 Implement multi-destination config resolver & scoped env projection (`config.ts`, `storageTarget.ts`)**
   - Add `OM_BACKUP_DESTINATIONS`, `OM_BACKUP_DEFAULT_DESTINATION`, and `OM_BACKUP_DEST_<KEY>_*` parsing (`PROVIDER`, `LABEL`, `RETENTION_DAYS`, `FRESHNESS_HOURS`, scoped driver vars) with isolated `buildScopedDestinationEnv()`, env-hint remapping back to `OM_BACKUP_DEST_<KEY>_*`, duplicate key & duplicate fingerprint rejection, and legacy `'default'` fallback.
   - Add unit tests covering 3 heterogeneous destinations (`directory` + `ssh` + `cloudflare-r2`), two same-provider destinations (`ssh-eu` + `ssh-us`) with zero env leakage, duplicate fingerprint refusal, and legacy parity.
3. **1.3 Add `backup_runs.storage_destination_id` entity field, migration & snapshot**
   - Update `packages/enterprise/src/modules/backups/data/entities.ts` with `storageDestinationId` and composite index; add `Migration20261209120000_backup_storage_destination.ts` and update `migrations/.snapshot-open-mercato.json`.
   - Verify migration round-trip test (`TC-BACKUPS-MIGRATIONS-001` / unit migration test).
4. **1.4 Add `--destination <id>` support to `mercato-backup` CLI (`cliRemote.ts`, `engine/cli/main.ts`)**
   - Support `--destination <id>` / `OM_BACKUP_DESTINATION` across `configure`, `preflight`, `create`, `status`, `verify`, `restore`, and `exercise`.
   - Extend `configure --json` with static `destinations[]` (zero external `import()`).
   - Add unit tests verifying CLI destination resolution, conflict refusal with mismatched `--storage-provider`, and zero dynamic imports during `configure`.

### Phase 2: Per-Destination Runs, FIFO Queue, Verify/Delete, Retention & Status

5. **2.1 Characterization tests for run single-flight, verify/delete, retention & status**
   - Lock existing single-destination tests in `run-worker.test.ts`, `verify-resume.test.ts`, `retention.test.ts`, and `status` API tests.
6. **2.2 Destination-aware `POST /api/backups/runs`, `GET /api/backups/runs` & FIFO worker execution**
   - Update `validators.ts`, `apiSchemas.ts`, `api/runs/route.ts`, and `runService.ts` to accept `destinationId` / `destinationIds`, persist `storageDestinationId`, enforce per-destination duplicate rejection (`409` only on same destination), allow queuing `pending` runs for other destinations, and enforce the persisted FIFO order in the database claim. Include the queue-order migration and worker rollout in this step.
   - Add unit tests for overlapping destinations, same-destination `409`, multi-destination batch atomicity, and `?destinationId=` filtering. Add a database and queue integration test with two worker processes covering a busy retry, restart and delivery of a later destination while the older run is in backoff. Assert persisted order and single-flight execution.
7. **2.3 Multi-destination verify, resume, manifest download & deletion**
   - Update `verifyService.ts`, `deletionService.ts`, and `api/runs/[id]/{verify,resume,manifest,route}.ts` to resolve the matching configured destination by `storageTargetFingerprint` across `config.destinations`, marking `matchesActiveTarget: false` only when no configured destination matches.
   - Add unit tests verifying simultaneous local-disk + remote-SSH verify/delete/manifest operations.
8. **2.4 Per-destination retention safety floor & multi-destination `GET /api/backups/status`**
   - Update `retentionService.ts` to sweep each configured destination independently with its own `retentionDays` and protect the newest completed run **per destination**.
   - Update `api/status/route.ts` to compute per-destination freshness, archive counts, total bytes, `queuedRuns[]`, `destinations[]`, and backward-compatible aggregated top-level `freshnessState`.
   - Add unit tests proving per-destination retention protection and freshness aggregation. Add API integration cases with a fresh local backup and an enabled offsite schedule, first with a missing required key file and then with the destination removed from the registry. Assert `configured: true` and aggregate `freshnessState: 'stale'` in both cases. Read existing backup schedule intent in this step. Extend the cases to the destination-bound schedules introduced in Phase 3.

### Phase 3: Multi-Destination Scheduling API & Service

9. **3.1 Characterization tests for existing schedule optimistic locking & cron validation**
   - Lock existing `schedules.test.ts` behavior for legacy payloads without `destinationId`.
10. **3.2 Bind schedules to `destinationId` & `label` (`scheduleService.ts`, `api/schedules/route.ts`)**
    - Persist `destinationId` and optional `label` in `ScheduledJob.targetPayload`, validate configured destination on enable (`412` if unconfigured, `400` if unknown), flag orphaned schedules (`destinationMissing: true`, safe skip in worker), enforce max 20 schedules, and preserve `expectedVersions` optimistic locking.
    - Update `run.worker.ts` to pass `payload.destinationId` from scheduled triggers into `executeBackupRun()`.
    - Add unit tests covering 2+ schedules on different destinations (e.g. twice-daily local + daily SSH), orphaned destination handling, and concurrent `409` conflict handling.

### Phase 4: Open Mercato Admin UI, i18n, Integration Tests, Docs & Archive

11. **4.1 Build `BackupDestinationsGrid`, `BackupCustodyBar` & update `BackupKpiRow`**
    - Implement DS-compliant destination cards (freshness badge, provider badge, location summary, retention window, archive stats, quick **Back up now** and **Filter history** actions) and shared encryption/custody strip.
12. **4.2 Build `BackupSchedulesPanel` + `BackupScheduleDialog` (multi-schedule UI)**
    - Replace single-schedule editor with multi-schedule list (destination pill, cadence/cron, next run, verify badge, inline `accent-indigo` toggle, Edit/Delete, `+ Add schedule`, orphaned-destination warning) and `CrudForm`/`Dialog` editor preserving optimistic locking.
13. **4.3 Upgrade `BackupRunNowDialog`, `BackupCurrentRunCard` & `BackupHistoryTable`**
    - Add multi-select destination picker to `BackupRunNowDialog` (auto-selecting when only 1 destination exists), show queued runs in `BackupCurrentRunCard`, and add destination filter chips + Destination column + `--destination <id>` CLI restore hint in `BackupHistoryTable`.
    - Update all 5 locale files (`en`, `pl`, `de`, `es`, `ko`) and verify `yarn i18n:check-sync`, `yarn i18n:check-values`, and `yarn lint:ds`.
14. **4.4 Playwright integration tests & operator documentation**
    - Add `packages/enterprise/src/modules/backups/__integration__/TC-BACKUPS-MULTI-DEST-001.spec.ts` covering multi-destination status rendering (local + SSH), creating two independent schedules (`twice_daily` local + `daily` SSH), triggering manual runs for separate destinations, verifying FIFO queue progression, and filtering History by destination.
    - Update `apps/docs/docs/deployment/enterprise-backup-recovery.mdx` with multi-destination env examples (`OM_BACKUP_DESTINATIONS`) and CLI `--destination` usage.
15. **4.5 Archive capability & finalize spec changelog**
    - Write `.ai/specs/enterprise/capabilities/multi-destination-backups-and-schedules.md`, update the changelog of `.ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md`, and run the full validation gate (`yarn build:packages && yarn generate && yarn typecheck && yarn lint:ds && yarn test`).

## ✅ Final Compliance Report

| Check | Status | Notes |
|---|---|---|
| Enterprise spec placement (`.ai/specs/enterprise/`) | Pass | Enterprise-only scope isolated from OSS `.ai/specs/`. |
| Backward compatibility (`BACKWARD_COMPATIBILITY.md`) | Pass | Zero breaking changes to Contract v1, REST routes, DB schema, or CLI; legacy single-target configs map transparently to `default`. |
| Security & credentials boundary | Pass | 100% env-only + `0600` custody files; isolated per-destination env projection prevents credential bleed; restore stays CLI-only. |
| Canonical mechanisms (`CrudForm`, `DataTable`, `apiCall`, `useGuardedMutation`, `@open-mercato/scheduler`) | Pass | Reuses every platform primitive; zero parallel tables or custom fetch wrappers. |
| Design System compliance (`.ai/ds-rules.md`) | Pass | Semantic tokens, `accent-indigo` selections, `StatusBadge`, `Alert`, `Dialog` `Cmd/Ctrl+Enter` + `Escape`, zero hardcoded status colors. |
| Frontend Architecture Contract | Pass | Thin Server Component page, bounded `"use client"` ledger, zero server/driver imports in browser bundle. |
| Delta integrity & `om-auto-create-pr` phasing | Pass | All ADDED/MODIFIED requirements have `WHEN`/`THEN` scenarios and `Frozen by:` characterization tests; 4 phases / 15 testable steps ending in capability archive. |

## Changelog

- **2026-12-08**: Initial specification drafted as follow-up to PR #11973 (`feat/pluggable-backup-storage-providers`), including autonomous defaults, multi-destination env projection, per-destination scheduling/retention, CLI `--destination`, and Open Mercato UI mockups.

- **2026-12-08**: Defined aggregate freshness for unavailable monitored destinations and database-enforced FIFO across worker retries and restarts. Added acceptance and integration coverage requirements for both review findings.
- **2026-12-14**: Implemented Phases 1–4 across `packages/enterprise/src/modules/backups/`, CLI `--destination` resolution, operator docs, 5-locale i18n, PostgreSQL FIFO/schedule/retention integration tests, and capability archive.
- **2026-12-14**: Implemented client-free descriptor and fingerprint resolution for first-party providers. Added an optional Contract v1 hook and preserved the create-and-close path for older drivers. Added first-party parity and status/history/schedules handler regression coverage.

## Implementation Status

| Phase / Step | Status | Summary |
|---|---|---|
| Phase 1 (1.1–1.4) | Done | `OM_BACKUP_DESTINATIONS` registry, isolated scoped env projection, fail-closed guards, additive `storage_destination_id` + `enqueue_sequence` migration & snapshot, additive DTOs/validators, CLI `--destination` resolution & docs |
| Phase 2 (2.1–2.4) | Done | Database-enforced FIFO single-flight runs under `BACKUP_SINGLE_FLIGHT_LOCK_KEY`, multi-destination `POST /api/backups/runs` batching & filtering, per-destination verify/resume/delete, per-destination retention safety floor, fail-closed aggregate freshness |
| Phase 3 (3.1–3.2) | Done | Per-destination schedules (`destinationId`, `label`, up to 20 schedules), orphaned destination detection, optimistic locking (`expectedVersions`), worker scheduled destination propagation |
| Phase 4 (4.1–4.5) | Done | `BackupDestinationsGrid`, `BackupCustodyBar`, `BackupSchedulesPanel`, `BackupScheduleDialog`, upgraded `BackupKpiRow`/`BackupRunNowDialog`/`BackupCurrentRunCard`/`BackupHistoryTable`/`BackupsPageClient`, 5-locale i18n, Playwright integration tests (`TC-BACKUPS-MULTI-DEST-001`, `TC-BACKUPS-RUN-CLAIM-001`, `TC-BACKUPS-MIGRATIONS-001`), operator docs, capability archive |
