# Admin-panel backups: schedule and run now (Enterprise)

> **Tracker:** implementation issue linked from the spec PR · related to open-mercato/open-mercato#8593 (erasure vs backups) and #8910
> **Edition:** Enterprise only (`packages/enterprise/src/modules/backups/`)
> **Depends on:** the resumable encrypted backup engine and CLI from PR #9333 ([spec](2026-11-06-cli-backup-restore.md))
> **Companion:** [Data Exit Kit](2026-11-25-data-exit-kit.md) — a scoped export, not a backup

Extends: .ai/specs/enterprise/2026-11-06-cli-backup-restore.md
Extends: .ai/specs/enterprise/2026-07-08-automated-database-backups.md

## 📝 TLDR

**Proposal, not implementation.** PR #9333 delivers a resumable, age-encrypted, whole-database backup engine driven from the CLI (`mercato-backup create|verify|restore|exercise`); the [automated backups spec](2026-07-08-automated-database-backups.md) promised scheduling and a status page but was written for an older `pg_dump | AES-GCM` pipeline. **Proposed (future):** an instance-level **Backups** page in the admin panel where a superadmin can **run a backup now**, **create/edit/disable schedules**, watch **live per-entity progress**, **verify** an archive, **resume** an interrupted backup and see history and freshness — all executing the #9333 engine facade in a queue worker. Restore stays CLI-only.

## 📝 Problem Statement

- After #9333, backups need an operator shell; nothing runs unattended, and nobody sees freshness without logging into the host.
- The 07-08 spec's pipeline (`OM_BACKUP_ENCRYPTION_KEY`, single stream, `--force` restore) is replaced by the engine (age recipients, chunk journal, empty-target restore) — its 11-06 successor explicitly defers "scheduling, object storage, retention, status UI" back to 07-08, which must be reconciled before implementation (07-08 header note).
- The engine's per-entity progress view is CLI-only in v1 (11-06, *Progress display*).

## 📝 Prior spec drift

| Prior spec section | Says | Reality / this spec |
|---|---|---|
| 07-08 *Workers & Scheduling* | `pg_dump -Fc → AES-256-GCM` stream with `OM_BACKUP_ENCRYPTION_KEY`, uploaded as one object | Engine writes a chunked, age-encrypted artifact directory (`index.age`, `manifest.json`, chunk files) with a journal (#9333). This spec uploads the sealed artifact directory as objects under one prefix. |
| 07-08 *Data Model* `backup_run` | `checksum_sha256`, `encryption_key_fingerprint`, `pg_dump_version` | Replaced by `manifest_sha256`, `recipient_set_fingerprint`, `consistency`, `engine_version`; per-entity `progress` jsonb added. |
| 07-08 *CLI* `restore --force` | live-target restore | Removed; engine restore into empty isolated target only (11-06 Q6). |
| 11-06 *Progress* | per-entity view CLI-only | This spec surfaces it in the UI from the engine's NDJSON progress events. |

## 📝 Proposed Solution

- **Worker** `backups:run` (queue `backups-run`, concurrency 1, `schedulerSafe: true`) calls the engine facade `createBackup({ sourceService, output: workspace, recipients: OM_BACKUP_RECIPIENTS_FILE, signal, progressSink })` (`backups/lib/engine/index.ts` in #9333), then uploads the sealed artifact to the backup target and records the run. Plaintext is never offered from the UI (`OM_BACKUP_REQUIRE_ENCRYPTION` semantics are forced on for UI/scheduled runs).
- **Schedules** live in the existing scheduler (`schedulerService.register`, `scopeType: 'system'`, `targetType: 'queue'`, `targetQueue: 'backups-run'`, `sourceModule: 'backups'`), so cron parsing, enable/disable, BullMQ sync and local execution are reused. The Backups page edits them through a small module API instead of sending operators to the generic scheduler UI; the generic UI still shows them. Default schedule seeded disabled-until-configured: `0 2 * * *`, enabled only when a backup target and recipients are configured (otherwise the page shows setup steps).
- **Verify** worker `backups:verify` runs the engine's offline `verifyBackup` (no DB connection) on a stored artifact; optional "verify after every scheduled backup" flag on the schedule payload.
- **Resume**: a failed run whose engine status is `resumable` shows **Resume**, which enqueues `createBackup({ resume: backupId })` on the owning recovery volume. A single dedicated consumer or worker replicas mounting the same volume consume the queue. The API uses the recorded recovery mode and the worker validates the volume marker and required files before opening the engine.
- **Retention** worker `backups:retention` (daily) deletes artifacts past `OM_BACKUP_RETENTION_DAYS` (default 35, the erasure-durability bound of 07-08), including partial archives and orphaned multipart uploads from failed or interrupted runs. It protects the newest completed backup and skips active execution and verification attempts. Partial cleanup requires the original storage target and recovery volume. Legacy partial runs with a known target and volume but no expiry use their recorded finish time and the configured retention window.
- **Target**: env-only (`OM_BACKUP_S3_*` or `OM_BACKUP_OUTPUT_DIR`), never editable in the UI — unchanged 07-08 decision; the page shows a read-only summary.

### Alternatives considered

- *Generic scheduler UI only* — no freshness, progress or verification; operators need one page. Rejected.
- *HTTP restore* — rejected (instance-wide blast radius), unchanged from both prior specs.

## 📝 Architecture

```mermaid
flowchart LR
  UI[Backups page] --> API[/api/backups/*]
  API -->|run now| Q[(backups-run)]
  SCH[scheduler · system schedule]:::existing --> Q
  Q --> W[backups:run worker]
  W --> E[#9333 engine facade createBackup]:::existing
  E -->|NDJSON progress| PS[progress sink → backup_runs.progress]
  E --> WS[(worker workspace)]
  WS --> UP[artifact uploader → OM_BACKUP target]
  API -->|verify| QV[(backups-verify)] --> V[verifyBackup offline]
  classDef existing stroke-dasharray: 4 2
```

Takeaway: the UI only enqueues and observes; every backup byte goes through the reviewed engine, and restore never leaves the CLI.

Single-flight: a `backup_runs` row in `running` **with `last_heartbeat_at` younger than 10 min** blocks new runs (409) — scheduled jobs that find one no-op with a log line. The single-flight check itself marks an older `running` row `interrupted` (resumable) before admitting the new run, so a crashed worker never blocks backups longer than 10 min. Worker heartbeat every 5 s. A delivery for an existing ledger row claims it by moving it from pending to running within the single-flight transaction. Deliveries for rows outside pending status are skipped. Scheduled firings use a unique delivery key to return the recorded outcome on replay. Backup executions and verification attempts each carry a separate owner ID and heartbeat. Only the current owner can write progress or publish a result. Retention and deletion serialize archive access with verification admission. Sealed S3 uploads and deletion on the recovery volume share a workspace lock.

Workspace and upload use a persistent private worker volume (`OM_BACKUP_WORKSPACE`). For S3, the engine journals the digest and size of each encrypted chunk before uploading it. After S3 acknowledges a successful upload, the engine can remove the local chunk. The encrypted journal and recovery keys stay on the private volume. Resuming verifies evicted chunks by streaming them from S3 and comparing their ciphertext digests and sizes to the authenticated checkpoint. Chunk staging grows with in-flight chunks. The encrypted index and manifest stay local through sealing, and the worker uploads the manifest last. Any worker that mounts the original recovery volume can resume. The database stores the random volume marker ID and the last known recovery mode.

## 📝 Data Model

`backup_runs` (renames 07-08's `backup_run`; instance-scoped, no `tenant_id`/`organization_id` — deviation and compensating controls exactly as 07-08 *Data Model*): `id`, `status` (`pending` | `running` | `completed` | `failed` | `interrupted` | `expired` | `deleted`), `trigger` (`schedule` | `manual` | `cli`), `schedule_id` null, `triggered_by_user_id` null, `engine_backup_id`, `started_at`, `finished_at`, `size_bytes`, `chunk_count`, `manifest_sha256`, `recipient_set_fingerprint`, `consistency` (`single-snapshot` | `quiesced` | `multi-snapshot`), `engine_version`, `storage_prefix`, `progress` jsonb (overall + last N entity states, throttled to 1 write / 2 s), `last_heartbeat_at`, `resumable` bool, `recovery_workspace` jsonb (opaque volume ID and recovery mode), `verify_status` (`none` | `running` | `passed` | `failed`), `verified_at`, `retention_expires_at`, `error_code`, `created_at`, `updated_at`. System-managed rows — exempt from the optimistic-lock UI contract. Indexes per 07-08.

Schedules use system-scoped scheduler rows owned by the backups module. The schedules API returns each row's `updatedAt`. The Backups form submits its complete loaded version snapshot as `expectedVersions` and receives the standard 409 conflict if a schedule was changed, added, or deleted. Legacy API clients may omit the snapshot. Schedule replacements apply the guarded payload and commit registrations and removals in one transaction. Queue synchronization runs after commit.

## 📝 API Contracts

`/api/backups/*`, `requireAuth`, `requireFeatures`, zod, `openApi`, writes via `runMutationGuards`. Features (`acl.ts`): `backups.view`, `backups.manage` (run, resume, verify, delete), `backups.schedule`; `setup.ts` grants `backups.*` to **superadmin only**.

| Method & path | Feature | Contract |
|---|---|---|
| `GET /api/backups/status` | view | `{ freshnessState: 'ok'\|'stale'\|'never', lastCompletedAt, lastStatus, archiveCount, totalSizeBytes, recipientSetFingerprint, recipientCount, target: { kind: 's3'\|'directory', label }, configured: boolean, missing: string[] }` (unchanged shape + additive fields; uptime-monitor target) |
| `GET /api/backups/runs` | view | keyset list, `pageSize ≤ 100`, `status?` |
| `GET /api/backups/runs/:id` | view | run + `progress` (per-entity) |
| `POST /api/backups/runs` | manage | `{ label?: string }` → `202 { runId, progressJobId: null }`; 409 `backup_running`; 412 `backup_not_configured` |
| `POST /api/backups/runs/:id/resume` | manage | only when `resumable` with recovery state recorded or a legacy local workspace present. The worker validates the workspace before execution. |
| `POST /api/backups/runs/:id/verify` | manage | → `202 { runId }` |
| `GET /api/backups/runs/:id/manifest` | view | the artifact's non-secret `manifest.json` (no recipients' private parts, no keys) |
| `DELETE /api/backups/runs/:id` | manage | reserves deletion against resume, then deletes the artifact. Directory deletion returns 200. S3 deletion with local recovery state returns 202 while the worker cleans both locations. The newest completed backup is protected. |
| `GET/PUT /api/backups/schedules` | view / schedule | `{ schedules: [{ id, enabled, preset: 'daily'\|'twice_daily'\|'weekly'\|'custom', cron, timezone: 'UTC', verifyAfter: boolean, nextRunAt }] }` — validated cron (min interval 1 h), stored via `schedulerService` |

Events: `backups.run.started|completed|failed|interrupted|deleted`, `backups.verify.completed|failed` (ids, sizes, status only; `clientBroadcast: true`). Manual runs notify the triggering user. The authorized Backups page polls history while idle so it can observe scheduled runs and refresh freshness without broadcasting installation backup events to tenant users.

## 📝 UI/UX

**Settings → System → Backups** (instance-level, so not under the tenant-level "Data & compliance" section used by Data Exit) (`pageContext: 'settings'`, `requireFeatures: ['backups.view']`):

- KPI row: freshness (`ok`/`stale`/`never` with threshold `OM_BACKUP_FRESHNESS_HOURS`), encryption (age, recipient count, fingerprint), retention + archive count/size, target (read-only).
- **Back up now** primary action (confirmation dialog with expected duration from the last run; `Cmd/Ctrl+Enter`/`Escape`).
- **Schedule** card: enabled toggle, frequency preset or custom cron, time, "verify after each backup", next run preview, Save (`CrudForm`).
- **Current run** card: overall bar + per-entity bars (running entities, last 3 completed, "… N queued"), mirroring the CLI layout.
- **History** `DataTable`: started, trigger, status, consistency, size, verified, actions (verify, resume, download manifest). Restore hint shows the CLI command; no restore button.
- Not configured state: checklist of missing env (`OM_BACKUP_RECIPIENTS_FILE`, target) — values never shown.

| Screen | Image |
|---|---|
| Backups: status, schedule, live run, history | ![backups](assets/data-exit-kit/mockup-05-backups.png) |

Prototype: [`.ai/prototypes/discovery/data-exit-kit/revision-001/index.html#backups`](../../prototypes/discovery/data-exit-kit/revision-001/index.html) (proposal).

## 📝 Edge Cases & Failure Scenarios

| Scenario | Behavior |
|---|---|
| Not configured (no recipients/target) | Run now and schedule disabled; status `configured: false` with missing items. |
| Run already running | 409; button disabled with link to the current run. |
| Worker killed mid-backup | Row `interrupted`, `resumable`; Resume continues from the journal on the same host; on another host Resume disabled and a fresh run suggested. |
| Upload fails after engine success | Chunks not yet uploaded stay in the workspace; resume retries uploads only. |
| Disk full in workspace | Engine exit `refused/failed` mapped to `error_code: workspace_full`, resumable after cleanup. |
| Verification fails | Run keeps `completed`, `verify_status: failed`, freshness `stale` until a verified backup exists (configurable `OM_BACKUP_REQUIRE_VERIFIED_FOR_FRESHNESS`, default false). |
| Scheduler module absent | Schedule card shows "scheduler unavailable"; run now still works. |
| Two worker replicas | Single-flight by DB status + queue concurrency 1. |

## 📝 Risks & Impact Review

- **Heavy job on app workers (Medium):** recommend a dedicated worker deployment via queue routing; doc'd. Concurrency 1.
- **Exposure of backup metadata (Low):** superadmin only; fingerprints, never keys or recipients' private parts.
- **Erasure resurrection (known):** unchanged — bounded retention + erasure manifest from 07-08 / DSR engine.
- **Contracts:** additive routes, features, events; `backup_run` shape differs from unshipped 07-08 — no compatibility bridge needed (nothing shipped).
- **Dependency on #9333 (High for schedule):** cannot start before the engine and its age dependency are approved and merged.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|---|---|---|---|
| Q1 | Where do schedules live? | Scheduler package rows (`sourceModule: 'backups'`), edited from the Backups page. | Reuse; no new table. | reversible |
| Q2 | Restore in the UI? | No — CLI only. | Both prior specs forbid HTTP restore. | reversible |
| Q3 | Who can use the page? | Superadmin only by default. | Instance-wide, cross-tenant data. | reversible |
| Q4 | Plaintext backups from UI? | Never. | 11-06: automated pipeline never offers plaintext. | reversible |
| Q5 | Per-entity progress in UI? | Yes, from engine NDJSON progress, throttled. | Brief asks for visible progress; extends 11-06's CLI-only v1. | reversible |

## 📋 Phasing

1. Entities/migration, status + runs API, run-now worker using the engine, upload, and authorized progress polling.
2. Schedules API on scheduler + seeded default; retention worker.
3. Verify and resume.
4. Backups page + i18n + integration tests; docs update (`apps/docs/docs/deployment/enterprise-backup-recovery.mdx`).

## 📋 Implementation Plan

### Phase 1 — Run now
1. `backup_runs` entity + migration; status endpoint; unit tests for freshness.
2. Worker `backups:run`: engine facade, progress sink, uploader (S3 multipart / directory); failure-injection test (abort → `interrupted`, resumable).
3. `POST /runs` with single-flight 409 and 412 when unconfigured.

### Phase 2 — Schedules & retention
1. `GET/PUT /schedules` via `schedulerService` (soft-optional `hasRegistration`); cron validation tests.
2. Retention tests cover directory recovery files, S3 chunks and multipart uploads, sweeps before the first completed backup, and the newest-completed protection. Scheduler coverage confirms both queues are available to module-owned schedules and excluded from interactive scheduling.

### Phase 3 — Verify & resume
1. Verify worker (offline engine verify) + endpoint; resume endpoint guarded by workspace presence.

### Phase 4 — UI
1. Page with KPI, run-now dialog, schedule form, live progress, history.
2. Integration tests: TC-BACKUPS-UI-001 superadmin runs a backup now and sees it complete (small fixture DB, test recipients); TC-BACKUPS-UI-002 admin without features gets 403/no menu; TC-BACKUPS-UI-003 schedule save + next-run preview; TC-BACKUPS-UI-004 unconfigured state.

## Migration & Backward Compatibility

- The additive Enterprise migrations create the instance-wide `backup_runs` ledger and add nullable recovery, execution, verification, delivery, and deletion metadata. Existing ledger rows remain readable with those fields unset. Tenant exports classify `backup_runs` as global and exclude it.
- Stop workers and drain their queues before rolling back ledger migrations. The recovery and operation-state migrations remove only their additive columns and indexes. Rolling back initial table creation removes the ledger and its history. Retain the encrypted archives and protected recovery material separately before rolling back the initial migration.
- Backup schedules still accept the original PUT body. The Backups editor sends `expectedVersions` and receives the standard 409 conflict when the schedule collection changed.
- Backup run and resume responses retain the nullable `progressJobId` field. Progress is read from the authorized Backups API. Backup events with a staff recipient carry both tenant and recipient IDs. The shared tenant-wide progress feed receives no backup job.
- Directory deletion keeps its existing 200 response. S3 deletion can return 202 when queued. The run is marked deleted only after target and recovery-volume cleanup succeed. Retry deletion if either cleanup fails.
- The CLI and standalone engine retain their local archive behavior. The optional `chunkStorage` adapter enables S3 checkpointing for managed backups without changing the existing CLI arguments or archive schema.
- Each worker records a nullable storage-target fingerprint before writing archive data. Retention and manual deletion keep the run retryable if the target differs or its identity is unknown. A legacy deletion claim cannot establish the archive origin. See the deployment guide for target migration and legacy cleanup.
- Worker consumers need the original private recovery volume and configured S3 target to resume evicted chunks or remove local staging. Use one consumer or mount the same recovery volume on every backup worker. Completed archives retain the existing manifest and verification format.

## Final Compliance Report — 2026-11-25

- Instance-scoped entity deviation inherited from 07-08 with the same compensating controls. ✅
- No restore over HTTP; no secrets in API/UI. ✅
- Reuses scheduler, queue, progress, engine — no parallel mechanisms. ✅

## Changelog

### 2026-12-08
- Document versioned schedule replacement, post-commit queue synchronization, atomic worker claims, and the authorized polling fallback.
- Add PostgreSQL regression coverage for duplicate run delivery and atomic schedule writes. Require a completed archive and successful offline verification in the configured browser lifecycle test.
- Bind resume to the original worker recovery volume and reclaim acknowledged S3 chunks using authenticated journal checkpoints.
- Extended by `.ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md`: generalized target storage beyond S3/directory to pluggable providers (`OM_BACKUP_STORAGE_PROVIDER`), added nullable `backup_runs.storage_provider_id`, widened status API/UI destination & restore hints, and archived Delta into `.ai/specs/enterprise/capabilities/backup-storage-providers.md`.

### 2026-11-25
- Initial spec (autonomous, `om-auto-write-spec`).
- Scope review: heartbeat-based single-flight, persistent workspace + per-chunk upload, manifest/delete routes, naming.
