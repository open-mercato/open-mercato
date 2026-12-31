# Reports: PR #1 Fix-Forward

> **Status:** Implemented (2026-12-07), F-A14 included: QA pass 2026-12-07: TC-REPORTS-001..020 ran on an ephemeral app (Postgres, queue workers): 67 passed; 49 bugs found and fixed on PR #1 with unit tests. See [Implementation Status](#implementation-status-2026-12-03). Spec 1 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Extended QA 2026-12-08: TC-REPORTS-001..035 pass on an ephemeral app (178 in the full run, TC-REPORTS-028b's 6 against an app restarted with small limits and S3Mock); bugs found in the round were fixed on PR #1 with unit and integration tests.
> **Applies to:** PR maciejsimm/open-mercato-core#1 (`feat/reports-analytics-functional-reqs`). Must land before that PR merges.

## TLDR

The 2026-12-02 review of PR #1 found defects that make the module unsafe or non-functional regardless of scale: schedules never fire, dashboard tiles bypass folder ACL, `reports.export` is never enforced, an empty embed binding widens the query to the whole tenant, schedule recipients receive the owner's data, aggregates are silently truncated at 10 000 rows, several user errors surface as 500, async runs render as "no rows", and FK values show as UUIDs. This spec fixes them in place without the larger redesigns of specs 2-8.

## Overview

Every item below was verified in the code on 2026-12-02. Paths are relative to `packages/core/src/modules/reports/`.

## Problem Statement & Proposed Fixes

### F-A1 Schedules and prune never run (High)
- **Problem:** nothing enqueues `reports-schedule-runner` or registers it with the scheduler (`setup.ts:34` seeds only the public root folder). `reports-executions-prune` has the same gap. `OM_REPORTS_SCHEDULE_TICK_S` is documented in the parent spec but not read anywhere.
- **Fix:** in `setup.ts` `seedDefaults`, register both through `schedulerService.register` with stable ids (pattern: `push_notifications/setup.ts`). Runner every minute, prune daily. On first registration, set `next_run_at` of existing enabled schedules to their next future occurrence (no catch-up burst).

### F-A2 Dashboard tiles bypass folder ACL (High)
- **Problem:** `api/dashboards/[id]/run/route.ts:167` loads each tile report by tenant/org only. A viewer of a dashboard (or of an embedded dashboard) sees results of reports in folders they cannot open. `commands/dashboard.ts:107` accepts any `reportId` on save.
- **Fix:** per tile, resolve the report folder and apply `canViewFolder` / `resolveArtifactPermission` for the viewer; return a per-tile `forbidden` error. On dashboard create/update, reject tile report ids the author cannot view.

### F-A3 `reports.export` never enforced (High)
- **Problem:** declared in `acl.ts:6`, granted in `setup.ts:41,49`, checked nowhere. Export and download require only `reports.view`.
- **Fix:** require `reports.export` on `api/reports/[id]/export`, `api/executions/[id]/download`, and schedule create/update.

### F-A4 Empty embed binding drops the filter (High)
- **Problem:** `lib/embed-spots.ts:243` omits a parameter whose record field is empty; `lib/parameters.ts:94,135` then drops the optional filter, so the record page shows tenant-wide data.
- **Fix:** an embed whose bound field resolves empty renders an empty state and does not run. The server rejects a run for an embed context with a missing bound parameter (`400 embed_binding_missing`).

### F-A5 Recipients receive the owner's view (High)
- **Problem:** `lib/recipients.ts:34-84` resolves users and roles to addresses without checking `reports.view`, folder access or field ACL; attachments carry the owner's data.
- **Fix (decision D8):** the schedule runs once per recipient identity with that user's live ACL (role recipients expand to users). Recipients without access are skipped and listed in the owner's delivery notification. External email recipients are allowed only for `reports.admin` with an explicit `runAs: 'owner'` flag on the schedule; new column `run_as text not null default 'recipient'`.

### F-A6 Schedule list exposes every schedule (Medium)
- **Problem:** `api/schedules/route.ts:84-115` returns all schedules of the organization (incl. recipient emails, private reports) to any `reports.schedule` holder.
- **Fix:** list only schedules the caller owns, plus all for `reports.admin`; filter out schedules whose report the caller cannot view.

### F-A7 Aggregates silently truncated at 10 000 rows (High, interim)
- **Problem:** `lib/execute.ts:255-276` stops when `page * pageSize >= total`, and `total` is capped at `OM_LIST_COUNT_CAP` (10 000) with `meta.listCountCapWarning`. `truncated` stays `false`; the row probe never exceeds 10 000, so async never triggers.
- **Fix (interim until spec 2):** ignore `total` when `meta.listCountCapWarning` is present and page until a short page or the cap; set `truncated` when the cap is hit; show a truncation banner in builder, dashboards and embeds ("Totals cover the first 25 000 records"). Spec 2 replaces this path.

### F-A8 User errors return 500 (Medium)
- **Problem:** OR filter groups pass the validator (`data/validators.ts:133-137`) but `lib/query-translator.ts:64-69` throws `UnsupportedFilterError`; a missing required parameter throws `ParameterError` (`lib/parameters.ts:91-93`); neither is caught in preview/run/export. The builder's Run sends no params (`backend/reports/[id]/page.tsx:856`).
- **Fix:** reject OR groups in the validator until spec 7; map `ParameterError` to `400 parameter_required`; add a parameter bar to Run.

### F-A9 Async run renders as "no rows" (Medium)
- **Problem:** `page.tsx:3333-3374` treats a 202 body as an empty result; there is no polling and no way to see async results in the UI.
- **Fix:** handle `mode: 'async'`: poll `GET /api/reports/executions/:id` with backoff (2 s rising to 10 s), show progress, load the stored result when done. (Spec 3 moves this to `ProgressJob`.)

### F-A10 Viewers get a preview error on open (Medium)
- **Problem:** the report page opens in edit mode for everyone (`page.tsx:576`) and fires preview, which needs `reports.author`.
- **Fix:** open in run mode when the user cannot edit; never call preview without `reports.author`.

### F-A11 FK values shown as UUIDs (Medium)
- **Problem:** `lib/format.ts:189` reads `ctx.fkLabels`, which nothing sets. The parent spec marks this done (spec drift).
- **Fix:** datasets declare `labelField` on joins (`customers.people` -> `display_name`). After execution, resolve labels in one batched lookup per FK target over the returned values only, with tenant/org scope and the viewer's ACL; return `meta.fkLabels`. Correct the parent spec status.

### F-A12 flat_list Run ignores `limit` (Low)
- **Problem:** `ctx.pageSize` (100) wins over `definition.limit` (`execute.ts:150`, `query-translator.ts:150-152`).
- **Fix:** `pageSize = min(100, limit)` and stop paging at `limit`.

### F-A13 Data model hygiene (Low)
- Add `(tenant_id, organization_id)` indexes on `reports_reports`, `reports_dashboards`, `reports_folder_shares`, `reports_schedules`.
- Freeze the encryption map inline in `Migration20261123120000` instead of importing the live `encryption.ts`.
- Write `last_executed_at` on dashboards without bumping `updated_at` (`entities.ts:122`).
- Edit-share holders must not add or remove shares made by the owner (`lib/folder-acl.ts:110-117`); validate `principalId` belongs to the tenant (`commands/folder.ts:198`).
- Base64 overhead counted in the email attachment limit (`lib/email-attachments.ts:33-41`).
- CSV export: do not prefix numeric strings such as `-12.50`; add a UTF-8 BOM.

### F-A14 Verification gap
- Run TC-REPORTS-001..003 against a live app with a database and fix failures; add Playwright coverage for F-A2, F-A3, F-A4, F-A5.

## Data Models

- `reports_schedules.run_as` text not null default `'recipient'` (`'recipient' | 'owner'`).
- New indexes from F-A13. Migration hand-written with snapshot update.

## API Contracts

| Route | Change |
|---|---|
| `POST /api/reports/dashboards/:id/run` | per-tile `forbidden` result |
| `GET /api/reports/reports/:id/export`, `GET /api/reports/executions/:id/download` | require `reports.export` |
| `POST/PUT /api/reports/schedules` | require `reports.export`; `runAs` field; external emails need `reports.admin` + `runAs: 'owner'` |
| `GET /api/reports/schedules` | owner-scoped unless `reports.admin` |
| run / preview / export | `400 parameter_required`, `400 embed_binding_missing`, `400 unsupported_filter` instead of 500 |
| `POST /api/reports/reports/:id/run`, `POST /api/reports/dashboards/:id/run` | optional `embedId` in the body (as built) |
| `GET /api/reports/executions/:id?include=rows` | additive `rows` when completed (as built, F-A9) |
| run / preview / tile results | additive `meta.fkLabels` (`id → label`) (as built, F-A11) |

## Migration & Compatibility

- Roles without `reports.export` lose export; default author/admin roles already have it.
- Existing schedules default to `run_as = 'recipient'`; schedules with external emails created by non-admins are disabled with an owner notification.
- Reports totals above 10 000 rows change (they become correct up to the cap, and flagged above it).

## Implementation Plan

1. F-A1 scheduler registration + test that a due schedule fires once.
2. F-A2, F-A3, F-A6 ACL fixes + route tests.
3. F-A4 embed binding + test.
4. F-A5 per-recipient execution + `run_as` migration + tests.
5. F-A7 interim truncation fix + banner.
6. F-A8, F-A9, F-A10, F-A12 UX and error mapping.
7. F-A11 FK labels.
8. F-A13 hygiene, F-A14 live verification.

## Implementation Status (2026-12-03)

| Item | Status | Where |
|---|---|---|
| F-A1 | Done | `setup.ts` `seedDefaults` registers `reports-schedule-runner` (interval `OM_REPORTS_SCHEDULE_TICK_S`, default 60 s, min 30 s) and `reports-executions-prune` (daily cron `17 3 * * *`) per tenant via `schedulerService.register` with hashed stable uuids; `advanceStaleSchedules` moves overdue enabled schedules to their next future occurrence; runner and prune scope to the job's tenant (`lib/queues.ts` `readJobTenantId`) |
| F-A2 | Done | `api/dashboards/[id]/run` re-checks `canRunReport` per tile (`error.code: 'forbidden'`); `commands/shared.ts` `assertTileReportsViewable` on dashboard create/update |
| F-A3 | Done | `reports.export` required on report export, execution download, schedule POST/PUT (route metadata) and in the schedule commands; UI hides Export / New schedule without it |
| F-A4 | Done | `lib/embed-spots.ts` `findMissingEmbedBindings` (client empty state, no run) and `findMissingBoundParams` (server); run bodies accept `embedId` → `400 embed_binding_missing` |
| F-A5 | Done | `reports_schedules.run_as`; `lib/recipients.ts` `resolveScheduleRecipients`; `lib/schedule-delivery.ts` `planRecipientDelivery`; worker runs per recipient identity, skipped recipients in the delivery notification; `runAs: 'owner'` admin-only; "Send as owner" toggle (admins) in the schedule form |
| F-A6 | Done | `GET /api/reports/schedules` owner-scoped + report-viewable filter; `reports.admin` sees all |
| F-A7 | Done | `lib/execute.ts` `readPagesUntilCap` ignores a count-capped `total`, pages to a short page or the cap, `hitCap` probe sets `meta.truncated`; `widgets/TruncationNotice.tsx` banner in builder, dashboard tiles, embeds, home widget |
| F-A8 | Done | OR groups rejected by `reportDefinitionSchema`; `lib/run-errors.ts` maps `ParameterError` → `400 parameter_required` / `parameter_invalid` and `UnsupportedFilterError` → `400 unsupported_filter` in run, preview, export and per dashboard tile; parameter bar on Run |
| F-A9 | Done | `widgets/run-result.ts` polling (2/4/6/8/10 s) of `GET /api/reports/executions/:id?include=rows` in builder, embeds and home widget |
| F-A10 | Done | Report page opens in run mode without folder edit + `reports.author`; preview only with `reports.author` (`widgets/useReportsFeatures.ts`) |
| F-A11 | Done | `DatasetJoin.labelField` + fk `joinTo` declared on sales, catalog, customers, staff and wms datasets; `lib/fk-labels.ts` batched, scoped, ACL-checked lookup → `meta.fkLabels` from `executeReport`; UI formats with it; parent spec status corrected |
| F-A12 | Done | flat_list `pageSize = min(100, cap, limit)`; pages past `limit` return no rows |
| F-A13 | Done | `Migration20261203120000` (`run_as` + four `(tenant_id, organization_id)` indexes, snapshot updated); frozen encryption map in `Migration20261123120000`; `last_executed_at` via native update (`markArtifactExecuted`); `canManageShare` + principal validation + duplicate check in folder shares; base64 size counted in attachments; reports CSV with BOM and unprefixed numeric strings |
| F-A14 | Done 2026-12-07 (TC-REPORTS-001..020 pass on an ephemeral app; earlier note kept below) | No database/app available in the implementing environment; TC-REPORTS-001..003 not re-run and no new Playwright specs. Unit coverage for F-A2..F-A5 logic is in `__tests__/fix-forward.test.ts`, `schedule-execute.test.ts`, `fk-labels.test.ts`, `execute.test.ts`, `run-result.test.ts`, `embed-card-run.test.tsx` |

### As-built notes (deviations and choices)

- **F-A1 scope:** registrations are per tenant (`scopeType: 'tenant'`), like `push_notifications`, so the runner/prune filter by the scheduler-injected tenant. "First registration" catch-up prevention runs on every `seedDefaults` (idempotent: only overdue schedules move).
- **F-A2 update:** on dashboard update only tiles added by that save are checked, so a co-editor is not blocked by tiles someone else placed; existing tiles stay ACL-checked at run time.
- **F-A5 runAs owner:** `runAs: 'owner'` itself (not only with external emails) requires `reports.admin`, otherwise it would reintroduce the owner-view leak for internal recipients.
- **F-A5 email recipients:** an `email` recipient that belongs to a user of the organization (matched by `email_hash`) is treated as that user and delivered with their own ACL; only addresses without a user count as external. Without this, the existing email-only schedule form would block every non-admin.
- **F-A5 legacy schedules:** a recipient-mode schedule of a non-admin owner that still lists external addresses is disabled on its next run (not at deploy) with a `schedule_failed` notification, reason `external_recipients_not_allowed` (translated). For admin owners in recipient mode, external addresses are skipped and listed. The owner must still be able to run the report, otherwise the run fails closed as before.
- **F-A5 grouping:** new optional `Dataset.rowScope` (`'organization' | 'user'`, default `'user'`). No dataset declares `'organization'` yet, so every recipient runs alone until datasets opt in (conservative: row-level RBAC subscribers may differ per user).
- **F-A6:** non-admin listing scans up to 500 owned schedules and pages in memory (owner-scoped sets are small).
- **F-A8:** invalid (not missing) parameters return `400 parameter_invalid`.
- **F-A9:** results come from `GET /api/reports/executions/:id?include=rows` (additive field `rows`); stored results carry no `meta`, so headers come from the definition / row keys. `ProgressJob` migration stays in spec 3.
- **F-A11:** labels are a flat `id → label` map (UUIDs are unique). Lookups go through `QueryEngine.query` on the target dataset entity with the viewer's features and user id; targets the viewer cannot see, or a field-ACL-protected label field, keep the raw id. Lookups cover the returned values only (max 1 000 per target). **Exports keep raw ids** (machine-readable); labels in exports are left to spec 4. Spec example `customers.people` maps to the existing `customers.entities` dataset.
- **F-A13 CSV:** implemented as a reports-local serializer (`serializeReportCsv`) so platform CRUD exports keep their behaviour.
- **F-A13 shares:** edit-share holders may remove only shares not granted by the folder owner; adding a share for a principal that already has one returns `409 share_exists`.

- **Undo (QA 2026-12-08):** report create / update / delete / move, folder create / update and share add / remove, dashboard create / update / delete / move and schedule create / update / delete record a before / after row snapshot and are undoable (`commands/row-undo.ts`, `createRowUndo`). Undo of a create soft-deletes the row (or removes it where the table has no `deleted_at`); undo of a change or delete writes the before snapshot back under the same id, never across tenant or organization, and emits the CRUD undo side effects; report undo also drops the report's result cache. Before, only embeds were undoable, so a deleted report offered no Undo. Covered by TC-REPORTS-032 and `__tests__/row-undo.test.ts`.
- **Folder delete (QA 2026-12-08):** soft-deletes the sub-folders, the reports and dashboards inside them and the schedules and snapshot captures of those reports with one timestamp (`lib/folder-cascade.ts`). It answers 409 `folder_has_active_schedules` (with `activeSchedules` and `activeSnapshots`) while any of them is enabled, unless `withSchedules=true`. The command result is `{ folderId, deletedItemCount, cascade, deletedAt }`, not the parent spec's `movedItemCount`: there is no trash bucket. Undo restores exactly the rows deleted at that timestamp. Before, the delete ignored schedules and removed only the folder row. Covered by TC-REPORTS-030 and `__tests__/folder-cascade.test.ts`.
- **List paging (QA 2026-12-08):** `GET /api/reports/reports` and `/dashboards` filter `folder_id in` the visible folders and page in SQL instead of loading the organization's rows into memory (`lib/visible-folders.ts`).

- **Folder management in the navigator (QA 2026-12-08).** The folder tree shows sub-folders indented under their parent (`lib/folder-tree.ts`; a folder whose parent the user cannot see becomes a top-level node). Folders the user may edit have a menu with Rename (Enter saves, Escape cancels), Move… and Delete. Move offers the top level and folders of the same kind the user may edit, never the folder itself, its descendants or its current parent. Delete asks once; when the folder holds reports with active schedules or snapshot captures, the API's 409 `folder_has_active_schedules` turns into a second confirmation that names the counts, and "Delete with schedules" retries with `withSchedules=true`. Report rows gained Move…, Duplicate (a copy named "Copy of …" in the same folder, or in the user's own folder when the source folder is read-only; it opens in the builder) and Schedule… (opens the new-schedule form with the report chosen). Covered by TC-REPORTS-039.
- **Dataset catalogue is read with `reports.view` (QA 2026-12-08).** `GET /api/reports/datasets` and `/datasets/:id` required `reports.author`, so a viewer opening a report or the reports home got a 403 and the report page showed the raw error text. Both routes now need `reports.view`; field ACLs still trim what a caller sees, so a viewer learns no field they could not read in a result. The home page ignores a failed dataset-label call and the report page shows the translated load error.
- **Other users' private folders name their owner (QA 2026-12-08).** An administrator sees every user's private root, and each is called "My Reports": the navigator, the Move dialogs, the dashboard Folder column and the folder selects showed several identical entries. `GET /api/reports/folders` returns `ownerLabel` (name, else email, one batched lookup) for another user's private folder, and `folderDisplayName` (`lib/folder-tree.ts`) shows such a root as "My Reports (owner)". The same suffix marks a folder another user shared with the viewer under "Shared with me", so the viewer sees who shared it. When the owner no longer exists (a removed user), the label is the translated "removed user", so the folder never passes for the viewer's own "My Reports".

- **Text filters match `%` and `_` literally (QA 2026-12-08).** `contains`, `starts_with` and `ends_with` filters and the `q` search of `GET /api/reports/reports` and `/dashboards` passed the user's text into ILIKE unescaped, so `50%` matched every name starting with `50` and `a_b` matched `axb`. They now build the pattern with the shared `buildIlikeTerm` (backslash escape, the Postgres default). Encrypted text columns, matched in memory, read the same pattern through `likePatternText`. Covered by `__tests__/query-translator.test.ts` and `sql-aggregate.test.ts`.
- **Chart axis titles (QA 2026-12-08).** `chart.xAxisLabel` and `chart.yAxisLabel` were accepted by the validator and kept by the builder but drawn nowhere. The builder chart panel has "X axis title" and "Y axis title" inputs (120 characters), the Recharts view draws them under the X axis and rotated beside the Y axis, and the PDF SVG reserves room for them. No title is drawn when the field is empty. Covered by `__tests__/report-pdf.test.ts` and TC-REPORTS-011.
- **Content Security Policy console errors (QA 2026-12-08).** With the production CSP (`style-src 'self' 'nonce-...'`) two things logged violations on every backend page with a select: the Radix Select and ScrollArea viewports render a `<style>` element without the nonce, and zod v4 probes `new Function` to decide whether it may JIT-compile parsers. `SelectContent` and `ScrollAreaViewport` now pass the document nonce, and `ContentSecurityPolicyProvider` sets `z.config({ jitless: true })` when a nonce is present. Covered by `packages/ui/src/theme/__tests__/ContentSecurityPolicyProvider.test.tsx`.
- **Notification email language (decision, QA 2026-12-08).** Notification emails (schedule delivered or failed, alert fired) are written in the platform default locale, because the notifications module resolves the copy without a recipient (`resolveNotificationCopy` in `notifications/subscribers/deliver-notification.ts`) and the platform stores no per-user language. The in-app notification follows the viewer's language. Sending each recipient an email in their own language needs a per-user locale preference in the platform; it is out of scope for this PR and is listed as a follow-up.

- **Chart rendering fixes (QA 2026-12-09).** A pie report rendered as a donut (the shared `PieChart` defaults to `variant: 'donut'` and the report chart did not pass the variant). The donut total sat below the ring: Recharts 3 centres a `position="center"` label on the plot box, not the ring, while the ring was drawn at `cy="40%"`; the ring is now centred and the total is drawn in the middle of the hole, its font shrunk to fit (`donutCenterFontSize`). A scatter over grouped rows was always empty, because its X had to be a group key (a category or a date, never a number); a scatter may now put a measure on X (`deals` vs `value` per `source`), each group is one series named by its label, the X axis and tooltip use the X column's format, and the axis titles and a bottom legend are drawn. The gauge tile now reads like a CRM dial: the arc is split into its bands (`gaugeSegments`, additive `segments` in the gauge result), a needle points at the value (pinned to the end when out of range, with an "Above the dial maximum" / "Below the dial minimum" note) and the band limits are printed around the arc. A combo whose measures are formatted differently (an amount and a count) draws its line and area series against a second Y axis on the right (`comboSecondaryAxisKeys`), so the smaller measure is no longer flat at zero; the PDF combo keeps one axis. Without explicit series labels (dashboard tiles, embeds) a legend names a series by its column header ("Avg Value"), not its alias (`avg_value`). Covered by `chart-spec.test.ts`, `validators.test.ts`, `gauge-segments.test.ts`, `dashboard-tile-run.test.ts` and `packages/ui/src/backend/charts/__tests__/PieChartImpl.test.tsx`.
- **Totals in compact views and the truncation flag (QA 2026-12-09).** A dashboard tile or record embed of a grouped report showed its subtotal and grand total rows as plain rows with an empty ("-") group cell. `ReportResultView` now labels them "Subtotal" / "Grand total" with `rollupCellLabel` (as the PDF already did) and emphasises them. When the table is cut at `maxRows`, the grand total stays as the last row (`visibleRows`), and a "Showing N of M rows." line (`reports.embed.rowsShown`) says the table is cut. `meta.truncated` of an aggregated run was true whenever there were more groups than the request's limit, so a top-N report and every builder preview (limited to 10 groups) said "Totals cover the first 10,000 records", skipped the result cache, and marked a snapshot `lastError = 'truncated'`. `truncated` now means only that the max-groups cap (`readMaxGroups`) cut the result: a limit the report or the preview asks for is not a truncation. Covered by `builder-qa-execute.test.ts`, `execute.test.ts` and `authoring-ui-results.test.tsx`.
- **Date grouping in the builder (QA 2026-12-09).** `granularity` (day / week / month / quarter / year per date group key) existed in the definition, the API and the AI tools, but the builder had no control for it: a date field dropped into Group by grouped by the exact timestamp, and a saved "by month" report showed no sign of its bucket. A date or datetime chip (not encrypted) in grouped and chart Group by, pivot Rows and Columns, and the chart X axis without explicit Group by now carries a picker (`DateGranularitySelect`: Exact value, Day, Week, Month, Quarter, Year). Every builder edit runs `pruneGranularity` (`lib/definition-migrate.ts`), so removing a date chip or changing the chart X field also drops its bucket, which the validator would otherwise reject on save. `formatReportValue` now labels a bucket by its granularity ("2024", "Q4 2024", "Oct 2024", "Week of Oct 7, 2024", the day) instead of the bucket start date, in the result table, tiles, embeds, chart axes and PDF; exports keep the raw `YYYY-MM-DD`. Covered by `builder-granularity.test.tsx`, `definition-migrate.test.ts` and `format.test.ts`.
- **Snapshot totals match the SQL engine (QA 2026-12-09).** On a snapshot dataset (in-memory engine) the subtotals and the grand total of a ROLLUP aggregated only the groups left after HAVING and the limit, so a top-N or preview of a snapshot report showed a grand total of the shown rows, while the SQL engine totals every row. `rollupSnapshotRows` (`lib/snapshot-query.ts`) now follows the SQL shape: subtotals and the grand total aggregate every filtered row, HAVING applies to every row, rows come group by group (a subtotal after its groups, the grand total last; a sort only sets each group key's direction), the limit counts detail rows only, and a subtotal stays when one of its detail rows stays. Covered by `snapshots.test.ts` ("rollup matches the SQL engine").
- **Report first, configuration in a tab (QA 2026-12-09).** An author opening a report landed on the builder and had to scroll past the configuration to see the result. The report page now has two tabs, Report and Configure (authors only; viewers see the report alone). A saved report that can run opens on Report and runs once (not when a deep link such as `?execution=` or a drill-down runs it, and not while a required parameter has no value). A report that cannot run yet, and `?view=configure` (used after New report and Duplicate), open on Configure; `?view=report` forces Report. Run from Configure switches to Report; going back to Report runs again only when there is no result and nothing is unsaved. Save and Settings stay in the header on both tabs. `initialViewMode(canEdit, runnable, requested)` and `hasRunDeepLink` (`components/builder-helpers.ts`) hold the rules. Covered by `builder-helpers.test.ts`, `builder-page.test.tsx` and the updated TC-REPORTS-011, 021, 032, 036, 039.

## Risks & Impact Review

#### Per-recipient execution multiplies load
- **Scenario:** a schedule to a role with 200 users runs 200 times.
- **Severity:** Medium
- **Affected area:** schedule worker, DB
- **Mitigation:** group recipients by visibility fingerprint (same features, `rowScope: 'organization'` dataset) and run once per group; cap recipients at 200 (existing).
- **Residual risk:** datasets with `rowScope: 'user'` still run per user.

#### Disabling schedules surprises owners
- **Scenario:** external-email schedules of non-admins get disabled at deploy.
- **Severity:** Low
- **Mitigation:** owner notification with the reason and a link.

## Changelog

### 2026-12-02
- Draft created from the PR #1 review.

### 2026-12-03
- Implemented F-A1..F-A13 on PR #1 (see Implementation Status and As-built notes). F-A14 (live run of TC-REPORTS-001..003, Playwright for F-A2..F-A5) remains open.

### 2026-12-08
- Extended QA round (TC-REPORTS-024..035): undo for report, folder, share, dashboard and schedule commands; folder delete refuses active schedules and cascades with undo; list routes page in SQL. TC-REPORTS-030 (folders, sharing, permissions) and -033 (all 11 AI tools over the tools route and MCP) pass.
- Folder navigator: sub-folder tree, Rename / Move / Delete with the active-schedule confirmation; report row Move…, Duplicate, Schedule… (TC-REPORTS-039).
- Dataset routes open to `reports.view` (As-built notes); TC-REPORTS-036 and -038 run as a viewer without the `reports.author` workaround.
- Another user's private root shows its owner: "My Reports (anna@acme.com)" (As-built notes).
- Remaining QA items fixed: literal `%` and `_` in text filters and `q`, chart axis titles in the builder, chart and PDF, CSP nonce on select viewports and zod jitless mode; notification email language recorded as a platform follow-up (As-built notes).

- **Reviewer feedback round (doc "Reports module feedback", 2026-12-09).** Fifteen points from a product review of the builder, dashboards and lists:
  - *Blank filters no longer hide rows.* A new filter started with an empty value (or `0` for numbers, `false` for booleans), which ran as `field = null` / `= 0` and emptied the preview while the author was still choosing. A literal filter with no value yet (empty text, empty list, a `between` with a missing bound; `is_null` / `is_not_null` excepted) is now dropped at bind time like a missing parameter (`isBlankLiteralFilter`, `lib/filter-blank.ts`, used by `bindFiltersToParameters`), and the row says "Not applied until a value is set". New filters start empty.
  - *Enum filters pick values.* An enum filter opens as "is any of" (`in`) with a checkbox list (`components/ValuesMultiSelect.tsx`): inline dataset options, else the field's distinct values from `GET /api/reports/datasets/:id/values`. `=` / `≠` show a single select from the same list; an encrypted field or one without values falls back to typing. Switching between a list and a single operator keeps the picked value. Cross filter conditions list the related dataset's values the same way. The dashboard filter bar uses the same component. `in` / `nin` read "is any of" / "is none of".
  - *Joined fields are readable.* A many-to-one join can name itself (`DatasetJoin.labelKey`, e.g. "Customer", "Contact person"); before, both sales joins to `customers.entities` were labelled with the dataset name "Customer entities (people + companies)". `GET /api/reports/datasets/:id` returns the join's own label and falls back to the dataset label. In the field list a joined field shows its own name under the join's heading; chips and headers keep "Customer › Display name".
  - *Encrypted joined field in a flat list.* `runDetail` guarded every joined column as a grouping column, so a flat list with `customer_entity.display_name` (encrypted) failed with "cannot be grouped, aggregated or range-filtered". The SQL now selects the join key for such a column and `readDeferredJoinColumns` (`lib/deferred-join-columns.ts`) reads the values through the joined entity's QueryEngine (decryption, tenant, organization and row scope), one read per join per page. Grouping, aggregating, value filters and sorting on encrypted joined fields stay refused.
  - *Parameters.* Typing in a parameter Key lost focus after every keystroke (the row's React key was the parameter key); rows are keyed by position. The Parameters tab explains what a parameter is and how it is used (three steps), each field has a hint, and each parameter says how many filters use it, or warns that it changes nothing until a parameter filter uses it.
  - *Builder tabs per report type.* Totals (grouped only) and Computed fields are tabs next to Fields, Filters & Sorting and Parameters instead of stacked sections. "Add computed field" next to every zone's "Add field" asks Bucket or Formula, opens the editor and adds the new field to that zone; the editors live in `ComputedFieldEditorsProvider` (`components/ComputedFieldEditors.tsx`).
  - *Navigation and header.* The report and dashboard headers use the framework `FormHeader` (detail mode): an arrow back link, no "Back to reports" text button. A report opened or drilled into from a dashboard tile carries `returnTo=/backend/reports/dashboards/<id>` and its arrow goes back to that dashboard (`reportBackTarget` accepts only that path). Export is shown on the Report tab only.
  - *Dashboards.* In edit mode the grid cells show behind the tiles and the cells a dragged tile will take are highlighted; the resize handle is a visible button with a size label and arrow-key resizing. Gauge bands: a band's number is its upper limit ("up to"), so "300,000 Critical, 600,000 Good" leaves everything above 600,000 uncoloured, which is why 816,000 drew grey. The band editor now labels the column "Up to", lists the resulting ranges with their colours and warns when the top range has no colour (leave the last "Up to" empty to colour it).
  - *Lists.* The Folders panel collapses to a rail like the builder's field list (saved per browser). Technical names in monospace (field keys, parameter keys) are smaller.
  - Date buckets in Group by were already done (see "Date grouping in the builder").
  - Covered by `builder-feedback.test.tsx`, `parameters.test.ts`, `builder-helpers.test.ts`, `authoring-ui-*.test.tsx`, `encrypted-join-columns.test.ts`, `folder-navigator.test.tsx`, `gauge-segments.test.ts`, `gauge-tile-view.test.tsx`, `dashboard-grid-editor.test.tsx`, `dashboard-drill-href.test.ts`, and the updated TC-REPORTS-011, 032 (cross filter condition as a pick list), 036.

### 2026-12-09
- Chart rendering: pie is a pie, donut total centred and fitted, scatter with a measure on X, gauge with bands and a needle, combo second Y axis, legend labels from column headers (As-built notes).
- Subtotal and grand total rows labelled in dashboard tiles and record embeds; `meta.truncated` set only by the max-groups cap, not by a top-N or preview limit (As-built notes).
- Builder: date granularity picker on date group keys, granularity pruned on edits, date buckets labelled by granularity (QA).
- Snapshot datasets: ROLLUP subtotals and grand total cover every row, same order and limit rules as the SQL engine (QA).
- Report page: Report and Configure tabs, a saved report opens on its result and runs once (QA).
- Reviewer feedback round: blank filters not applied, enum multi-select, join labels, encrypted joined fields in flat lists, parameter focus and help, builder tabs per type with Add computed field, back arrows and return to dashboard, Export on the Report tab, dashboard grid and resize, gauge band ranges, collapsible folders, smaller technical names (As-built notes).
