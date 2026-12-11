# Execution Plan: Admin-Panel Backups (Enterprise)

Source doc: `.ai/specs/enterprise/2026-11-25-admin-panel-backups.md`
Issue: #10672
Spec PR: #10669
Owner: `pkarw`
Branch: `feat/admin-panel-backups`
Engine: `om-auto-create-pr` (steps: 12, --loop: no)

## Goal

Deliver the Enterprise-only instance-level **Backups** admin panel (`Settings → System → Backups`) for superadmins — Back up now, scheduled backups via `schedulerService`, live per-entity progress, offline verify, resume, retention, history, freshness status, integration tests (`TC-BACKUPS-UI-001`..`004`), and operator documentation — running through the shipped `#9333` encrypted backup engine facade in queue workers without exposing HTTP restore or plaintext backups.

## Scope

- Enterprise-only code inside `packages/enterprise/src/modules/backups/` (zero commercial behavior in OSS packages).
- Operator documentation update in `apps/docs/docs/deployment/enterprise-backup-recovery.mdx`.
- Non-goals: HTTP restore (CLI-only), plaintext UI backups, editing backup target/custody secrets in the UI, or changing the shipped `#9333` engine artifact format.

## Risks

- `ProgressJob.tenantId` is non-null: manual runs attach `ProgressJob` under the triggering superadmin's `tenantId` (`organizationId: null`); unattended scheduled runs omit `ProgressJob` and report live state via `backup_runs.progress` and `backups.run.*` SSE events.
- Zero new production dependencies: S3 upload/list/download/delete uses a minimal AWS SigV4 HTTP client built on Node `crypto` + `fetch`, and cron validation reuses `@open-mercato/scheduler`.
- `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS` defaults to `false`; all typechecks, generation, and integration tests must verify with the backups module enabled.

## Progress

PR: #11884

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Run now

- [x] 1.1 Module metadata, ACL, events, backup_runs entity and migration — fbab057d09
- [x] 1.2 Environment configuration, freshness calculation, and S3/directory artifact storage with unit tests — a58924505a
- [x] 1.3 Run worker with engine facade, heartbeat single-flight, throttled progress sink, ProgressJob, and per-chunk uploader — 0219ed6776
- [x] 1.4 Authorization helper and status/runs/detail/manifest/delete API routes with unit tests — e55ee2e0f9

### Phase 2: Schedules & retention

- [x] 2.1 Schedules API via soft-optional schedulerService, cron validation, and setup.ts default seeding with unit tests — 58f4ddd6c1
- [x] 2.2 Retention worker (never deletes newest completed backup) with unit tests — 13f252eb8f

### Phase 3: Verify & resume

- [x] 3.1 Verify worker (offline verifyBackup) and verify/resume API endpoints with unit tests — b26c5aa82d

### Phase 4: UI, docs, tests & verification

- [x] 4.1 Settings Backups page, components, and i18n across all 5 locales — 165fecf28b
- [x] 4.2 Operator docs update for admin-panel backups — 4001e26889
- [x] 4.3 Integration tests TC-BACKUPS-UI-001 through TC-BACKUPS-UI-004 — cab85b4d98
- [x] 4.4 Full validation gate — d88bacea0c
- [x] 4.5 Code review autofix loop and browser QA with PR screenshots — d88bacea0c
