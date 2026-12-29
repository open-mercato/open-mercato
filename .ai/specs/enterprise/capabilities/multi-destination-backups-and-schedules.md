# Capability: multi-destination-backups-and-schedules

Source spec: `.ai/specs/enterprise/2026-12-08-multi-destination-backups-and-schedules.md`
Archived: 2026-12-14

## Capabilities Delivered

1. **Declarative Env-Only Multi-Destination Registry (`lib/config.ts`, `lib/storageTarget.ts`)**:
   - Declares up to 20 named destinations via `OM_BACKUP_DESTINATIONS=<id1>,<id2>,...`, `OM_BACKUP_DEFAULT_DESTINATION=<id>`, and isolated `OM_BACKUP_DEST_<KEY>_*` environment variables (`PROVIDER`, optional `LABEL`, `RETENTION_DAYS`, `FRESHNESS_HOURS`, and driver-specific env suffixes).
   - `buildScopedDestinationEnv()` strips all top-level and sibling `OM_BACKUP_*` storage variables (preserving only global runtime allowlist keys + OS/TLS/proxy vars) and projects only the target destination's variables to `OM_BACKUP_*`, allowing all Contract v1 drivers to run concurrently with zero driver-package changes.
   - Fail-closed guards for invalid slugs, reserved IDs (`all`, `__foreign__`), reserved suffixes, duplicate normalized env keys (`duplicate_destination_key`), prefix-shadowing pairs (`ambiguous_destination_prefix`), duplicate canonical target fingerprints (`duplicate_target_fingerprint`), and explicit global `OM_BACKUP_WORKSPACE` requirement when any remote destination is declared.
   - Full backward compatibility: when `OM_BACKUP_DESTINATIONS` is unset, legacy single-target configuration resolves as an implicit `default` destination with byte-identical target fingerprints.

2. **Database Schema & Persisted FIFO Single-Flight Queuing (`data/entities.ts`, `migrations/Migration20261209120000_backup_storage_destination.ts`, `lib/runService.ts`)**:
   - Strictly additive nullable `storage_destination_id` and `enqueue_sequence` columns, `backup_runs_enqueue_sequence_seq` sequence, and composite/partial indexes on `backup_runs`.
   - `POST /api/backups/runs` supports optional `destinationId` or multi-destination fan-out `destinationIds` (1..20), atomic per-destination duplicate rejection (`409 backup_running` only when the *same* destination already has a `pending`/`running` run), explicit partial-enqueue `503` reporting (`queuedRunIds`, `failedDestinationIds`), and backward-compatible `{ runId, progressJobId, runIds, runs }` `202` payload.
   - Workers enforce persisted FIFO claim order across processes, retries, and restarts under `BACKUP_SINGLE_FLIGHT_LOCK_KEY` via retryable `BackupQueueDeferredError` without mutating deferred rows' status or sequence, while stale reconciliation preserves queued pending runs behind live heartbeats or FIFO contention.

3. **Per-Destination Verify, Resume, Delete, Retention Safety Floor & Aggregate Freshness (`lib/verifyService.ts`, `lib/deletionService.ts`, `lib/retentionService.ts`, `api/status/route.ts`, `api/runs/**`)**:
   - Runs resolve their storage driver by matching `storageTargetFingerprint` across all configured destinations; `matchesActiveTarget: false` applies only when no configured destination matches.
   - `isNewestCompleted` and `executeBackupRetention()` protect the newest completed backup **per destination** and apply each destination's effective `retentionDays`.
   - `GET /api/backups/status` returns `multiDestination`, `defaultDestinationId`, `queuedRunCount`, `queuedRuns[]`, per-destination `destinations[]`, and `providerWarnings[]`, computing fail-closed aggregate `freshnessState` across enabled scheduled destinations (or all declared destinations when no schedules are enabled) so broken or removed scheduled targets surface as `'stale'` without masking healthy sibling destinations.
   - `GET /api/backups/runs` supports `?destinationId=<id>` and `?destinationId=__foreign__`.

4. **Multi-Destination Scheduling (`lib/scheduleService.ts`, `api/schedules/route.ts`)**:
   - Persists up to 20 independent `ScheduledJob` records (`sourceModule: 'backups'`) bound via `targetPayload.destinationId` and optional `targetPayload.label`, preserving the 1-hour minimum cron interval and `expectedVersions` optimistic locking.
   - Annotates orphaned schedules (`destinationMissing: true`, `destinationConfigured: false`), refuses enabling schedules for unknown (`400`) or unconfigured (`412`) destinations, skips orphaned executions safely with `destination_not_configured`, and returns `[]` in multi-destination mode when no schedules exist.

5. **Standalone `mercato-backup` CLI `--destination` & Operator Docs (`lib/cliRemote.ts`, `lib/engine/cli/main.ts`, `apps/docs/docs/deployment/enterprise-backup-recovery.mdx`)**:
   - Additive `--destination <id>` (and `OM_BACKUP_DESTINATION` env fallback) across `configure`, `preflight`, `create`, `status`, `verify`, `restore`, and `exercise`.
   - Strictly static `configure --json` emitting `destinations[]` with zero dynamic `import()`, 3-flag Enterprise rights gate before destination/driver resolution, local directory `outputDir` routing, fail-closed `BACKUP_DESTINATION_REQUIRED` on ambiguous multi-destination `restore`/`exercise`, and `BACKUP_DESTINATION_PROVIDER_CONFLICT` on conflicting `--storage-provider`.

6. **Admin Panel Multi-Destination UI & 5-Locale i18n (`components/*`, `i18n/{en,pl,de,es,ko}.json`)**:
   - `BackupDestinationsGrid`, `BackupCustodyBar`, `BackupSchedulesPanel` + `BackupScheduleDialog`, upgraded `BackupKpiRow`, destination-selectable `BackupRunNowDialog`, queue-aware `BackupCurrentRunCard`, and destination-filterable `BackupHistoryTable` with `--destination <id>` CLI restore hints across `en`, `pl`, `de`, `es`, and `ko`.
