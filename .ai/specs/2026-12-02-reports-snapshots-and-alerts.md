# Reports: Historical Snapshots & Conditional Alerts

> **Status:** Implemented (2026-12-07). Phases 1-3 on PR #1. QA pass 2026-12-07: TC-REPORTS-001..020 ran on an ephemeral app (Postgres, queue workers): 67 passed; 49 bugs found and fixed on PR #1 with unit tests; TC-REPORTS-008 and -017 pass, and a snapshot capture through the scheduler tick and the queue worker was checked live. Still open: UI screenshots. Drafted 2026-12-02. Spec 8 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on specs 3 and 4. Extended QA 2026-12-08: TC-REPORTS-001..035 pass on an ephemeral app (178 in the full run, TC-REPORTS-028b's 6 against an app restarted with small limits and S3Mock); bugs found in the round were fixed on PR #1 with unit and integration tests.

## TLDR

- **Reporting snapshots:** store an aggregate result of a report on a schedule, so users can chart history ("open pipeline per week over the last year") even when source records only hold the current state. Equivalent of Salesforce Reporting Snapshots.
- **Conditional alerts:** schedules that send only when a condition on a summary measure is met (threshold or change), as email or in-app notification. Equivalent of Salesforce report subscriptions with conditions.

## Open Questions

- **Q1 (resolved):** Snapshot retention default: (a) 2 years, (b) unlimited with per-tenant cap. **Decision: (a)** — `retention_days` defaults to 730 (max 3650), plus a per-organization cap on snapshot definitions.
- **Q2 (resolved):** Alert channels in v1: (a) email + in-app, (b) also webhooks. **Decision: (a)** — email and in-app, chosen per schedule (default both).

## Overview

Source tables in Open Mercato hold current state (an order's current status). Trend questions need values as they were at points in time. Alerts turn reports into monitoring without users opening them.

## Proposed Solution

### Snapshots

- A snapshot definition references a grouped or summary report, a cadence (reuses the schedule cadence picker and `lib/schedule-cadence.ts`), an identity (owner, live ACL) and retention.
- The worker runs the report in the `async` tier (spec 3) and writes one row per group into `reports_snapshot_rows` with `snapshot_at`.
- A synthetic dataset per snapshot (`reports.snapshot_<id without dashes>`, see As-built notes) exposes `snapshot_at` + the report's dimensions and measures, so users build trend charts with the normal builder (date bucketing on `snapshot_at`).
- Snapshot datasets inherit the report's folder ACL and field ACL of the stored columns.

### Conditional alerts

- A schedule gains `condition_json`: `{ measure, op: '>' | '>=' | '<' | '<=' | '=' | 'changed_by_pct', value, compareTo?: 'previous_run' }`, evaluated on the summary row (or on any group row, configurable: `any_group | all_groups | total`).
- When the condition is false, nothing is sent; the run is recorded as `skipped`.
- Channels: email (existing pipeline, spec 4 formats) and in-app notification `reports.alert_triggered` with a link to the report.
- Per-recipient execution (D8) applies; each recipient's condition is evaluated on their own result.

## Data Models

### ReportSnapshot (`reports_snapshots`), new
- `id`, `tenant_id`, `organization_id`, `report_id`, `owner_user_id`, `name`, `cadence` (text, the schedule cadence string), `timezone`, `params_json`, `retention_days` (default 730), `enabled`, `next_run_at`, `last_run_at`, `last_row_count`, `last_error`, `failure_count`, `created_at`, `updated_at`, `deleted_at`. Index `(next_run_at) where enabled and deleted_at is null`.

### ReportSnapshotRow (`reports_snapshot_rows`), new
- `id`, `tenant_id`, `organization_id`, `snapshot_id`, `snapshot_at`, `row_json` (encrypted with the same map as executions), `created_at`. Index `(tenant_id, organization_id, snapshot_id, snapshot_at)`.

### ReportSchedule (`reports_schedules`), changed
- `condition_json` jsonb null, `last_condition_value` jsonb null.

## API Contracts

| Method & path | Change |
|---|---|
| `GET/POST/PUT/DELETE /api/reports/snapshots` | new; `reports.schedule` |
| `POST/PUT /api/reports/schedules` | `condition` field |

AI/MCP tools: `reports.list_snapshots`, `reports.create_alert` (write, approval).

## Events & Notifications

- `reports.snapshot.created` / `.updated` / `.deleted` (CRUD), `reports.snapshot.captured`, `reports.alert.triggered` (persistent).
- Notification types `reports.alert_triggered` (link to the report) and `reports.snapshot_failed` (owner, after 3 failed captures; link to the snapshots page).

## Implementation Plan

1. Snapshot entity, worker, scheduler registration, retention prune.
2. Synthetic snapshot datasets in the registry + ACL inheritance.
3. Schedule conditions + evaluation + skipped runs + notification.

## Risks & Impact Review

#### Snapshot storage growth
- **Severity:** Medium
- **Mitigation:** retention, per-tenant cap on snapshot definitions, group cap (10 000 rows per capture).

#### Alert storms
- **Scenario:** a condition flaps every run.
- **Severity:** Low
- **Mitigation:** optional "notify once until the condition clears" flag.

## Implementation Status

| Phase | Scope | Status |
|---|---|---|
| 1 | `ReportSnapshot` / `ReportSnapshotRow` entities + migration `Migration20261208120000` (also adds `reports_schedules.condition_json` / `last_condition_value`), `row_json` encryption map, CRUD commands + `GET/POST/PUT/DELETE /api/reports/snapshots`, capture worker `reports:snapshot-capture` (queue `reports-snapshot-capture`) enqueued by the existing schedule runner tick, retry/backoff/disable + `reports.snapshot_failed` notification, retention prune in `reports-executions-prune` | Done |
| 2 | Synthetic snapshot datasets in `datasets-registry` (`loadDataset` / `listVisibleDatasets` take a `{ em, access }` scope), field-ACL inheritance per stored column, report folder access + source dataset visibility checks, in-memory engine for grouped / chart / summary / flat-list runs over snapshot rows | Done |
| 3 | `condition` on schedule create/update (validated against the report's measures), per-identity evaluation in `reports-schedule-execute`, `skipped` executions, email / in-app channels, notify-once, `reports.alert.triggered` event | Done |
| UI | Snapshots list (`/backend/reports/snapshots`: build trend report, capture now, enable/disable, delete) and create page; alert condition editor on the schedule form; alert summary on the schedules list; builder accepts `?datasetId=` | Done (no edit page for snapshots yet: change cadence/retention by recreating; PUT supports it) |
| AI | `reports.list_snapshots`, `reports.create_alert` (mutation, approval) | Done |
| Tests | Unit: `snapshots.test.ts`, `alert-condition.test.ts`, `snapshot-capture.test.ts` (+ prune), `schedule-execute.test.ts` (conditional alerts), `ai-tools.test.ts`; integration `TC-REPORTS-008.spec.ts` (API) | Unit tests pass; `TC-REPORTS-008` and `-017` pass (QA run 2026-12-07) |
| QA | UI QA with screenshots on a running app | Open |

## As-built notes

- **Dataset id `reports.snapshot_<32 hex>`** instead of `reports.snapshot.<id>`: dataset ids keep the `<module>.<entity>` shape (validators, AI `describe_dataset` regex, URLs), so the snapshot uuid is embedded without dashes after `snapshot_`.
- **`cadence` text instead of `cadence_json`**, matching `reports_schedules.cadence` and reusing `lib/schedule-cadence.ts` and the cadence picker unchanged. Extra columns `name`, `params_json` (report parameters for the capture), `last_row_count` and `failure_count` (retry/backoff and disable after 3 failures, like schedules).
- **Snapshot datasets run in memory, not through the SQL aggregation engine (deviation from D3).** `row_json` is encrypted, so SQL cannot group on it. The rows of one snapshot are bounded (retention × per-capture group cap) and a run reads at most `OM_REPORTS_SNAPSHOT_READ_CAP` rows (default 200 000) — beyond that the run is refused with `snapshot_too_large`, never silently truncated. Filters (incl. filter logic groups, date ranges, relative dates), date buckets on `snapshot_at`, GROUP BY, ROLLUP subtotals / grand total, HAVING, sort and limit are supported; buckets, row formulas, cross filters and the "Other" bucket are refused with `snapshot_unsupported`. Cost estimation returns no estimate for snapshot datasets.
- **Capture runs as the snapshot owner with the background statement timeout** (`readBackgroundAggregateTimeoutMs`) inside the worker rather than through the tier dispatcher — the worker is already async; the same live ACL checks as schedules apply (report access, dataset visibility, field ACL).
- **What is stored:** innermost groups only (ROLLUP subtotals, the grand total and the "Other" row are derivable / not real groups); fk group keys are stored as their display label (ids would be meaningless in history); at most `OM_REPORTS_SNAPSHOT_MAX_ROWS` (default 10 000) rows per capture, beyond that `last_error = 'truncated'`.
- **ACL inheritance:** each stored column keeps the field ACL of its source field; a column derived from two differently-restricted fields cannot be expressed as one any-of list and is not stored; summary formulas are not stored when any measure is ACL-restricted. The dataset requires the source dataset's `requiredFeatures`, and the snapshot's report must still be runnable by the viewer (folder ACL).
- **Limits:** per-organization cap of 50 snapshot definitions (`OM_REPORTS_SNAPSHOT_MAX_PER_ORG`); snapshots of reports over a snapshot dataset are refused; only grouped / chart / summary reports (pivot columns are data-driven) can be snapshotted.
- **Alert condition shape** adds `scope` (`total` default, `any_group`, `all_groups`), `notifyOnce` and `channels` inside `condition_json` (no extra columns). The `total` scope uses the grand-total row when present, the single row of a one-row result, else sums `count`/`sum` and takes min/max of `min`/`max` measures; `avg`, `count_distinct` and formulas over several groups have no total, so such a condition never matches — use a group scope or a summary report.
- **State per run identity:** `last_condition_value` stores, per identity (the owner for run-as-owner / organization-scoped datasets, each recipient otherwise), the observed values per row key and whether the condition held — used by `compareTo: 'previous_run'`, `changed_by_pct` (current vs previous; a previous value of 0 counts any non-zero value as changed) and notify-once. Changing the condition resets the state.
- **Execution status `skipped`** added to `ReportExecution.status` for runs where no identity triggered; no "delivered" notification is sent to the owner for skipped runs. A condition whose measure no longer exists in the report disables the schedule (`alert_measure_missing`).
- **`captureNow`** on `PUT /api/reports/snapshots` sets `next_run_at = now`, so the next runner tick (≤ 1 min) captures; the UI exposes it as "Capture now".

- **Claim matches a millisecond window (QA 2026-12-08).** Postgres stores `next_run_at` in microseconds and a JS date holds milliseconds, so the schedule and snapshot workers' claim `next_run_at = <value read>` never matched a row written with microseconds (by SQL `now()`, for example) and the run never happened. Both claims now match `[value, value + 1 ms)` (`nextRunAtClaimMatch` in `lib/schedule-cadence.ts`). Covered by TC-REPORTS-026 and -034.
- **Every failure reason is translated (QA 2026-12-08).** `reports.notifications.schedule_failed.reasons.*` and `snapshot_failed.reasons.*` cover every code the workers throw, plus `field_acl_denied`, `execution_failed` and the aggregate error codes, in all five locales. `__tests__/failure-reason-keys.test.ts` reads the codes from the worker source and fails on a missing key. Before, seven schedule codes showed raw, e.g. "(report_not_found)". Known limit: the reason is translated in the server's default locale when the notification is created and stored as a variable, so a recipient with another locale reads it in the default language (the notifications module translates keys, not variables).
- **Dictionaries (QA 2026-12-08).** 270 to 390 reports strings per locale in `pl`, `de`, `es` and `ko` were still the English text; they are translated, and TC-REPORTS-034 fails on any English sentence left in those four dictionaries.
- **Snapshot 422 names its reason.** Buckets, row formulas and cross filters on a snapshot dataset answer 422 `dataset_not_aggregatable` with `reason: 'snapshot_unsupported'` (engine spec As-built note 18).

- **Schedules and snapshots are editable in the UI (QA 2026-12-08).** Before, the API's update routes had no screen: a schedule could only be enabled, disabled or deleted, and user or role recipients and report parameters could be set only through the API. Now:
  - `/backend/reports/schedules/[id]` (row click or "Edit") and `/backend/reports/schedules/new` share one form (`ScheduleForm`): name, cadence, timezone, recipient users and roles (from `GET /api/reports/share-principals`), e-mail addresses, report parameter values, formats, alert condition, Enabled (edit only) and "Send as owner" (admins). The report of a schedule is fixed; the form shows it by name. A schedule needs at least one recipient of any kind.
  - `/backend/reports/snapshots/[id]` and `/backend/reports/snapshots/new` share `SnapshotForm`: name, cadence, timezone, retention, report parameter values and Enabled (edit only). The report of a snapshot is fixed, because its history has that report's columns.
  - `GET /api/reports/share-principals` is open to holders of `reports.share` **or** `reports.schedule` (it needs `reports.view` first), so a scheduler without the share right can pick recipients. It lists users and roles of the organization, no more than the share dialog shows.
- **Notification links (QA 2026-12-08).** A notification type's default `linkHref` (`/backend/reports/{sourceEntityId}` and similar) was sent with the placeholder unfilled, so the bell link went nowhere. `lib/notify.ts` fills `{sourceEntityId}` from the notification's source when the caller passes no link.
- **Schedules and notifications QA fixes (2026-12-08):**
  - **Alert measure label.** "Alert triggered" names the measure as the schedules list does (`SUM · Value` or the author's alias), and stores `measureAggregation`, `measureField` and `measureLabelKey` so it can be rebuilt (`lib/notification-copy.ts`).
  - **Reader's language.** Schedule failures, snapshot failures and alerts store `reasonCode`; client renderers rebuild the body in the reader's locale. The default-language `reason` stays for email: the notifications email channel still fills variables in the default language (open, needs a notifications module change).
  - **Owners see their schedules.** A non-admin lists every schedule they own, also when they lost access to its report; the API returns `reportAvailable`, the list shows "Report unavailable" and hides Edit, and no condition label is computed for such a report.
  - **"Report ready" opens the result.** A notification with its own `linkHref` points its actions at it (`withSpecificActionLink`); the card navigates to the link after the action for rows stored before.
  - **Schedules list.** A "Last run" column (outcome and translated failure reason, plus disabled or retrying state) from one `DISTINCT ON` query (`lib/schedule-last-runs.ts`); next and last run in the schedule's timezone.
  - **Re-enable checks the owner.** `enabled: true` checks that the schedule OWNER can still run the report (and is a reports admin for "Send as owner"); 422 `REPORT_SCHEDULE_OWNER_CANNOT_RUN`, `REPORT_SCHEDULE_OWNER_NOT_ADMIN`, `REPORT_SCHEDULE_OWNER_MISSING` or `REPORT_SCHEDULE_REPORT_MISSING`.

## Changelog

### 2026-12-02
- Draft created (proposed).

### 2026-12-04
- Implemented Phases 1–3, the snapshots UI, alert condition editor, AI tools and unit tests on PR #1; Q1/Q2 resolved as recommended (730-day retention, email + in-app). `TC-REPORTS-008` written; live run and UI QA open. Deviations recorded in As-built notes.

### 2026-12-08
- Extended QA: TC-REPORTS-026 (schedules and alerts, 11 tests), -027 (snapshots, 7 tests) and -034 (all six notification types, Polish UI, dictionaries) pass. Fixed: scheduler claim window, untranslated failure reasons, untranslated dictionaries, missing snapshot `reason`.
- Schedule and snapshot edit pages, user and role recipients and report parameters in the schedule form, parameters in the snapshot form; `share-principals` also for `reports.schedule`. Covered by TC-REPORTS-040.
- Notification default links fill `{sourceEntityId}` (As-built notes).
- Alert measure labels, notifications in the reader's language, owner schedule listing, "Report ready" opens the result, Last run column, owner check on re-enable (As-built notes). Covered by TC-REPORTS-037, `notification-locale-and-links.test.tsx` and `schedule-owner-access.test.ts`.
