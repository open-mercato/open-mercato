# Reports: Exports at Scale & PDF

> **Status:** Implemented (2026-12-07). Phases 1-3 on PR #1. QA pass 2026-12-07: TC-REPORTS-001..023 pass on an ephemeral app (Postgres, queue workers), including the background CSV export through the queue worker (TC-REPORTS-015, -020) and the builder Export menu (TC-REPORTS-021). 1M-row CSV export: 52 s (budget 2 min); the file is streamed to storage, and a second export on the same worker grows RSS by 3 MB (As-built note 18). The download streams the stored file, or redirects to a pre-signed S3 URL (note 8). XLSX checked in LibreOffice. Spec 4 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on specs 2 and 3. Extended QA 2026-12-08: TC-REPORTS-001..035 pass on an ephemeral app (178 in the full run, TC-REPORTS-028b's 6 against an app restarted with small limits and S3Mock); bugs found in the round were fixed on PR #1 with unit and integration tests.
> **Decisions applied:** D5 (extract the Chromium renderer into a shared `pdfRenderer` service), D8 (per-recipient schedule runs, from spec 1).

## TLDR

- Exports (CSV, XLSX, JSON, PDF) of more than one page run in a background worker with a `ProgressJob`, read rows with keyset pages, write through streaming writers and store the file in the `attachments` module. 1M-row CSV in ≤ 2 min with bounded memory.
- PDF for reports and dashboards: server-side HTML rendered by a shared `pdfRenderer` service (Chromium, extracted from `packages/documents`), charts as static SVG, tables capped with a pointer to XLSX for full data.
- Scheduled emails attach PDF/CSV/XLSX within a correctly computed size limit and link to the stored file above it.

## Overview

PR #1 builds export files in memory inside the request (sync cap 25k rows) or stores async results as one encrypted jsonb value (cap 100k). XLSX is an uncompressed zip. `reports-export-build` exists but nothing enqueues it. There is no PDF.

## Problem Statement

- 1M rows cannot be exported: request timeouts, ~3x data size in memory, jsonb values of hundreds of MB.
- No PDF, which is the most requested format for management reporting and scheduled emails.
- Email attachment size counts raw bytes, not base64; oversized attachments are dropped without a stored file to link to.

## Proposed Solution

### Design Decisions

| Decision | Rationale |
|---|---|
| All exports beyond one page are async | Request threads never hold large files |
| Keyset reads + streaming writers | Constant memory per row; no `OFFSET` |
| Files in `attachments` (private, requester-owned, reports access resolver) | Streaming download, storage backends, pruning, no DB bloat |
| `pdfRenderer` in `@open-mercato/shared` as a DI service (D5) | Reuse the hardened Chromium renderer from `documents` without core depending on `documents` |
| Charts as server-rendered SVG | Renderer runs with JS disabled; deterministic output |

### Alternatives Considered

| Alternative | Why rejected |
|---|---|
| Print the live app page with a logged-in headless browser | Needs JS and an auth token, slow, fragile |
| `@react-pdf/renderer` | No reuse of existing infra; chart support weaker than SVG in HTML |
| Client-side PDF (`jspdf`) | Not usable for schedules; inconsistent output |

## Architecture

### Export pipeline

```
POST /api/reports/reports/:id/export { format, params }
  -> ACL (reports.export + folder + field ACL)
  -> reports_executions (tier async) + ProgressJob
  -> enqueue reports-export-build
worker:
  flat list:  keyset pages (100) -> writer.stream(rows)   progress = rows / estimate
  aggregate:  runAggregate (spec 2) -> writer.write(rows)
  pdf:        render HTML -> pdfRenderer -> buffer (bounded, see limits)
  -> attachments.store(private, owner = requester, resolver = reports)
  -> execution.result_attachment_id, ProgressJob completed, notification reports.export_ready
GET /api/reports/executions/:id/download  (streams from storage; re-checks ACL)
```

Small exports (≤ 1 page and ≤ 1 MB) may still return synchronously to keep one-click CSV snappy.

### Writers

- **CSV:** UTF-8 with BOM, RFC 4180 quoting, header from column labels in the requester's locale, values formatted by kind (dates ISO in report timezone, money as plain decimal plus a currency column). Formula-injection guard prefixes `'` only for cells that start with `= + - @ \t \r` **and** are not valid numbers (fixes corruption of `-12.50`).
- **XLSX:** streaming writer with DEFLATE (replaces the STORED zip in `lib/xlsx.ts`), typed cells (numbers, dates in report timezone, booleans), money number format with precision from the column format, bold frozen header row, auto filter. Above 1 048 575 rows the writer starts a new sheet (`Data (2)`, ...).
- **JSON:** NDJSON stream for flat lists; JSON for aggregates.
- **PDF:** see below.

### `pdfRenderer` service (D5)

- Move `packages/documents/src/modules/documents/lib/pdfRenderer.ts` to `@open-mercato/shared/lib/pdf/renderer.ts` with the same hardening: JS disabled, request interception (no network), 2 concurrent renders with a small queue, 20 s timeout (configurable for reports: `OM_REPORTS_PDF_TIMEOUT_MS`, 60 s), 25 MB output cap, Chromium path from `DOCUMENTS_PDF_CHROMIUM_PATH` (alias `OM_PDF_CHROMIUM_PATH`).
- Registered in DI as `pdfRenderer`; `documents` keeps working through the shared implementation. Reports resolves it soft-optionally; when Chromium is unavailable, reports falls back to a table-only PDF built with `pdf-lib` (already a core dependency) and marks the file "charts unavailable".

### Report PDF template

- Header: report name, description, folder path, run by, "As of" (report timezone), parameters and filters in plain words ("Placed at: last quarter; Status: open, won").
- Body by type: chart (SVG) then table for chart reports; grouped with subtotal rows; pivot with column cap; summary as metric cards; flat list as table.
- Tables capped at `OM_REPORTS_PDF_MAX_ROWS` (2 000) with a footer "Showing 2 000 of 1 000 000 rows. Download XLSX for the full data."
- Page setup: A4 or Letter by locale, landscape for pivots wider than 8 columns, repeated table headers, page numbers.
- Values formatted with `formatReportValue` (locale, timezone, currency, FK labels).

### Charts as SVG

- Render `ReportChart` on the server with `react-dom/server` `renderToStaticMarkup`, fixed width/height (no `ResponsiveContainer`), animations off, DS palette inlined as CSS variables. If a chart kind cannot render server-side, `lib/chart-spec.ts` produces a minimal SVG (bars, lines, pie) as fallback.

### Dashboard PDF

- Runs tiles through the dashboard run path (spec 5) with concurrency 4 in the `async` tier, as the dashboard identity (viewer or specified user, D6).
- Lays tiles on a print CSS grid that follows the stored 12-column layout, page breaks between rows, header with dashboard filters and "As of".

### Schedules

- Formats include `pdf`. Each recipient group (spec 1, F-A5) gets its own files.
- Attachment budget counts base64-encoded size against `OM_REPORTS_EMAIL_ATTACHMENT_MAX_BYTES` (10 MB). Above the budget, the files are stored as attachments and the email links to them (requires `APP_URL`; without it the schedule validation refuses link-only delivery).
- Email preview table uses column labels in the recipient's locale (falls back to default locale).

### Pruning

- `reports-executions-prune` (registered in spec 1) deletes executions older than `OM_REPORTS_EXECUTION_RETENTION_DAYS` (7) together with their attachments.

## Data Models

- `reports_executions.result_attachment_id` (spec 3) is used for every export file; `format` text added.
- No new tables.

## API Contracts

| Method & path | Change |
|---|---|
| `POST /api/reports/reports/:id/export` | new primary export route: `{ format: 'csv' | 'xlsx' | 'json' | 'pdf', params }` -> 202 `{ executionId, progressJobId }` or 200 file for small sync exports; `reports.export` |
| `GET /api/reports/reports/:id/export` | kept for small sync exports (deprecated for large) |
| `POST /api/reports/dashboards/:id/export` | new: `{ format: 'pdf', params, filters?, viewAsUserId?, timeZone? }` -> 202; `reports.export`; 403 `view_as_forbidden` / 409 `run_as_user_invalid`, `run_as_user_missing` when the dashboard identity does not resolve |
| `GET /api/reports/executions/:id/download` | streams from attachments; re-checks ACL |

AI/MCP tools: `reports.export_report` (returns execution id), `reports.export_dashboard` (dashboard PDF, returns execution id), `reports.get_execution`.

## Configuration

| Env | Default |
|---|---|
| `OM_REPORTS_PDF_MAX_ROWS` | 2000 |
| `OM_REPORTS_PDF_TIMEOUT_MS` | 60000 |
| `OM_REPORTS_EXECUTION_RETENTION_DAYS` | 7 |
| `OM_REPORTS_EXPORT_MAX_MB` | 512 (size cap of one stored export file) |
| `OM_PDF_CHROMIUM_PATH` | alias of `DOCUMENTS_PDF_CHROMIUM_PATH` |

## Migration & Compatibility

- `documents` imports the renderer from shared; behaviour unchanged (covered by its existing tests).
- `OM_REPORTS_ASYNC_CAP` removed; exports have no row cap except XLSX sheet splitting and the PDF table cap.
- `reports.export_ready` notification links to the execution download (already the case in PR #1).

## Implementation Plan

### Phase 1: Export pipeline
1. Export route -> execution + `ProgressJob` + worker enqueue; small sync path.
2. Keyset reader for flat lists (spec 3), aggregate writer path.
3. Streaming CSV (BOM, numeric-safe guard), NDJSON, XLSX with DEFLATE and sheet split.
4. Attachments storage + streaming download + prune.

### Phase 2: PDF
1. Extract `pdfRenderer` to shared + DI registration; `documents` switch; tests.
2. Report HTML template + SVG charts + `pdf-lib` fallback.
3. Dashboard PDF.

### Phase 3: Schedules
1. PDF in schedule formats; base64-aware budget; link fallback; recipient locale.

### Testing Strategy
- Unit: CSV guard keeps `-12.50` numeric and prefixes `=1+1`; XLSX opens in LibreOffice headless in CI (zip + XML validity), sheet split at boundary; PDF template snapshot (HTML); budget maths.
- Integration: 100k-row CSV export end to end with progress and download; PDF contains the chart `<svg>` text and the row cap footer; dashboard PDF; schedule email with link fallback.
- Performance: 1M-row CSV ≤ 2 min, RSS growth ≤ 256 MB.

## Implementation Status

| Phase | Item | Status | Where |
|---|---|---|---|
| 1 | `POST /reports/:id/export`: small sync answer or execution + `ProgressJob` + `reports-export-build` | Done | `api/reports/[id]/export/route.ts`, `lib/export-dispatch.ts` |
| 1 | Keyset reader for flat lists (pages of 100), aggregate writer path, cancellation | Done | `lib/export-build.ts`, `lib/export-job.ts` |
| 1 | Streaming CSV (BOM, numeric-safe guard), NDJSON, JSON array, XLSX (DEFLATE, frozen bold header, autofilter, number formats, sheet split) | Done | `lib/export-writers.ts`, `lib/xlsx.ts` |
| 1 | Attachment storage (private partition, `reports:execution` owner), streamed download with re-checks, attachment access resolver, prune with file release | Done | `lib/export-storage.ts`, `lib/export-access.ts`, `api/executions/[id]/download/route.ts`, `data/attachment-access.ts`, `workers/reports-executions-prune.ts` |
| 1 | Migration: `dashboard_id`, `format`, nullable `report_id`, attachment index | Done | `migrations/Migration20261205120000.ts` + snapshot |
| 2 | `pdfRenderer` extracted to `@open-mercato/shared/lib/pdf/renderer`, DI service registered by `documents`, `documents` switched | Done | `packages/shared/src/lib/pdf/renderer.ts`, `packages/documents/.../lib/pdfRenderer.ts`, `.../di.ts` |
| 2 | Report print HTML (header, criteria, as-of, run-by, folder, page numbers, repeated headers, row cap footer), SVG charts, `pdf-lib` fallback | Done | `lib/pdf/{html,report-pdf,chart-svg,render}.ts` |
| 2 | Dashboard PDF (`POST /dashboards/:id/export`, tiles 4 at a time, 12-column print grid) | Done | `api/dashboards/[id]/export/route.ts`, `lib/export-job.ts` |
| 3 | `pdf` schedule format, per-group PDF, base64 budget, stored-file link fallback, labelled preview headers | Done | `workers/reports-schedule-execute.ts`, `lib/schedule-files.ts`, `lib/email-attachments.ts`, `emails/ScheduledReportEmail.tsx` |
| — | AI tools `reports.export_report`, `reports.get_execution` (download URL) | Done | `ai-tools.ts`, `api/executions/[id]/route.ts` |
| — | Builder Export menu uses the POST route (CSV / XLSX / JSON / PDF); XML and Markdown stay on GET | Done | `backend/reports/[id]/page.tsx` |
| - | Integration tests (100k-row CSV end to end, PDF with chart SVG and row cap footer, dashboard PDF, schedule email with link fallback) | Done: TC-REPORTS-003, -015 and -020 pass (QA run 2026-12-07). 2026-12-08: report and dashboard PDF in TC-REPORTS-025; every export format, F-A3 and 409 in TC-REPORTS-029; `OM_REPORTS_EXPORT_MAX_MB` and the S3 302 download in TC-REPORTS-028b | |
| - | Performance check (1M-row CSV ≤ 2 min, RSS growth ≤ 256 MB) | Done (2026-12-07): 52 s; 3 MB RSS growth on a warm worker (As-built note 18) | `bench:seed` data, HTTP bench against the app |
| - | XLSX opened by LibreOffice headless | Done (QA 2026-12-07, manual, not in CI) | 3 files from the app (sync flat list, async streamed flat list, sync grouped) converted with `soffice --headless --convert-to csv` (Debian bookworm, libreoffice-calc-nogui); all open, values and header match |

Verified in this change: the reports Jest suite (49 suites, 782 tests; new: `export-writers`, `report-pdf`, `export-pipeline`, `schedule-pdf`, extended `ai-tools`), the shared renderer tests (`packages/shared/src/lib/pdf/__tests__/renderer.test.ts`), the `documents` `pdfRenderer` and export policy tests, `yarn i18n:check-sync`, and a targeted `tsc` over `packages/core/src/modules/reports/**` (non-test sources), the shared renderer and the touched `documents` files. Not verified: anything that needs Postgres, Chromium or a browser (real PDFs from Chromium, the download in a browser, UI screenshots). `yarn generate` was not run here; `data/attachment-access.ts` is picked up by the attachments generator plugin at the next generate.

## As-built notes

Deviations from the design above, and choices made where the spec was open:

1. **`pdfRenderer` is registered by `documents`.** `@open-mercato/shared` holds the generic renderer (`createPdfRenderer` with an injected browser launcher), the service contract and the Chromium path resolver, but no `puppeteer-core` dependency. `documents`, which already depends on `puppeteer-core`, registers the `pdfRenderer` DI service. Reports resolves it softly; without it (documents disabled, no Chromium) the `pdf-lib` table-only fallback runs and the file says "charts unavailable". `OM_PDF_CHROMIUM_PATH` is read after `DOCUMENTS_PDF_CHROMIUM_PATH` and before `PUPPETEER_EXECUTABLE_PATH`.
2. **Charts use a small server-side SVG renderer** (`lib/pdf/chart-svg.ts`, driven by the same `ChartRenderPlan` as the UI), not recharts `renderToStaticMarkup`. Recharts needs a measured DOM size and client hooks; the custom renderer is deterministic and dependency-free. Colours are print-safe CSS variables (`--report-chart-*`).
3. **PDF is always async**, also for small results (Chromium time is not request-bound). Small CSV / XLSX / JSON answer synchronously when the result is one page (≤ 100 rows) and ≤ 1 MB serialized; a request that times out falls back to the async path. `mode: 'async'` forces the background path.
4. **JSON exports of flat lists are NDJSON** (`.ndjson`, one object per line) so they stream; aggregated reports stay a JSON array.
5. **XML and Markdown** stay on the deprecated GET route only (sync, capped by `OM_REPORTS_INMEMORY_CAP`); the POST route and the background pipeline support CSV, XLSX, JSON and PDF.
6. **`OM_REPORTS_ASYNC_CAP` is kept** for on-screen background runs (spec 3 inline results). Exports no longer use it: flat lists have no row cap except the XLSX sheet split and the PDF table cap.
7. **Export files have their own size cap.** Files are stored with `attachmentService.createScoped`, which now takes `maxBytes`: exports pass `OM_REPORTS_EXPORT_MAX_MB` (default 512 MB) instead of the user upload cap (`OM_ATTACHMENT_MAX_UPLOAD_MB`, 25 MB), which refused a 1M-row CSV (about 60 MB). The tenant quota still applies. A larger file fails with `export_file_too_large` / `export_quota_exceeded` in the execution and the progress job. Exports also pass `skipContentExtraction: true`: the private partition has `requires_ocr`, and text extraction copied the whole CSV into `attachments.content` (65 MB for 1M rows, 3.3 GB RSS growth in the QA run).
8. **Download is streamed.** The route opens the stored file with `attachmentService.readScopedStream` (the same checks as `readScoped`) and passes the stream to the response with `no-store`; closing the response destroys the stream and closes the file. Storage drivers gained an optional `readStream` (local: an open file handle; S3: the `GetObject` body); a driver without it falls back to `read` (`readStoredFileStream`), and so does an attachment service without `readScopedStream`. Next.js 16 drops `content-length` from every route handler response (`FORBIDDEN_HEADERS` in `next/dist/server/send-response.js`), so a streamed download has no size and the browser shows no progress. When the stored file is on S3, the route therefore answers 302 with a pre-signed `GetObject` URL valid for 60 s (`attachmentService.resolveScopedDownloadUrl`, driver `getDownloadUrl`), issued only after every check above; storage then serves the file with `content-length`, the attachment disposition and `cache-control: no-store`, and the app server does not carry the bytes. Whoever holds the URL can read the file until it expires. Local disk storage keeps the streamed response. Checked against S3Mock on 2026-12-08: 302 with `X-Amz-Expires=60`, storage answer 200 with `content-length`; TC-REPORTS-015, -018, -020 and -021 pass with the export partition on S3. Measured on 2026-12-08 with the 1M-row CSV (65.4 MB): one download adds no RSS to the app server, 5 and 10 parallel downloads add 77 MB and 60 MB (buffered reads would hold at least 327 MB and 654 MB). Until 2026-12-08 the route read the whole file into memory and copied it once more.
9. **Download ownership.** The requester, or (for files stored by a scheduled delivery) the recipients listed in `resultMetaJson.recipientUserIds`, may download. Folder ACL and field ACL are re-checked on every download (dashboard files check the dashboard and every rendered tile report). The download route still requires `reports.view` + `reports.export`. The same check runs in the `reports.execution-files` attachment access resolver, so the generic attachment routes cannot bypass it; that resolver allows reads only (deletion belongs to the prune).
10. **Dashboard PDF identity** was the requester until 2026-12-08; it now follows the dashboard identity of spec 5 D6 (note 23). Dashboard criteria show the raw parameter keys and values (dashboards have no parameter definitions yet). Failed or forbidden tiles render an inline notice and are not counted as rendered, so they do not block the download.
11. **Locale and time zone.** There is no stored per-user locale. Exports use the request locale captured at dispatch (`detectLocale`) and the browser time zone sent in the body (`timeZone`, default UTC). Scheduled emails, PDFs and preview tables use the default locale and the schedule time zone (spec: "falls back to default locale").
12. **Link fallback without `APP_URL`.** When files exceed the email budget and `APP_URL` is set, each omitted file is stored on its own completed execution (`format`, `resultMetaJson.recipientUserIds` = the recipient group) and the email links to the download route (sign-in required). External addresses of owner-mode schedules cannot use the links. Without `APP_URL` no file is stored and the email keeps the "open the report in the app" note; schedule validation does not refuse such schedules, because the file size is only known at run time.
13. **Overload.** `pdf_overloaded` (renderer queue full), `pdf_timeout` and `pdf_too_large` fail the execution with that code; there is no automatic requeue.
14. **Retention default is 7 days** (`OM_REPORTS_EXECUTION_RETENTION_DAYS`, was 30). The prune releases at most 2,000 files per run and deletes an execution only after its file was released.
15. **Execution status** (`GET /api/reports/executions/:id`) additively returns `dashboardId`, `format` and `downloadUrl`; `reportId` is nullable for dashboard exports.
16. **Builder Export menu** calls `POST /export` for CSV / XLSX / JSON / PDF: a small result downloads at once, otherwise a flash says the file is being prepared and the `reports.export_ready` notification links to the download.
17. **Schedule delivery groups** gained `userIds` (additive) for the link ownership.

18. **1M-row CSV export (2026-12-07).** Host: Postgres 16.16 in Docker on a colima VM (6 vCPU / 12 GB), app and queue worker on the same laptop. A flat list over 1M orders (1 000 004 rows, 62.4 MB CSV) completes in 52 s. The finished temp file is streamed to storage (`createScoped({ sourcePath })`, driver `storeFromPath`) and removed afterwards, also on failure or cancel. Worker RSS: a second 1M export on the same worker grows it by 3 MB, so memory does not scale with the row count; the first export after a cold worker start peaks at 511 MB (start 145 MB), most of it process warm-up. Before the fixes it took over 10 minutes (keyset `OR` scan, spec 3 As-built note 20), failed with `export_file_too_large` (note 7), grew RSS by 3.3 GB (text extraction, note 7), and then by 263 MB while the attachments API still took the whole file as one `Buffer`.
19. **Temp files.** `discard()` of the CSV / NDJSON / XLSX writers waits for the file stream to close before it removes the temp file, so a cancelled or failed export leaves no file behind.

20. **Dashboard PDF prints the filter-bar selection (QA 2026-12-08).** `POST /api/reports/dashboards/:id/export` takes `filters` (filter id to value, the same shape as the tile run). It travels on the export job; report tiles get the mapped conditions appended (as `runDashboardTile` does) and metric, gauge and record-list tiles run with the selection. Filters left out use their defaults, so the PDF matches the screen; before, report tiles printed unfiltered and the other tiles used only the defaults. The PDF lists each applied filter (`label: value`, static options by their label, date ranges as `from - to`) after the parameters. The dashboard page has an "Export PDF" button (view mode, `reports.export`) that sends the current parameters and filters.
21. **Measure headers and rollup labels (QA 2026-12-08).** A measure without an alias was headed by its key (`count_id`, `sum_amount`) in CSV, XLSX, PDF, the email preview table and the record embed. The column descriptor now carries `sourceLabelKey`, and every surface uses `columnHeaderLabel` (`lib/format.ts`): the column's label key or label first, else `"<AGG> · <field label>"` (for example `SUM · Amount`), else the humanized key. ROLLUP rows used to print an empty first cell; exports and the PDF now write `Grand total` in the first group column of the `_level -1` row and `Subtotal` in the group column at the row's level, only into empty cells.
22. **Dictionary labels for enum values (QA 2026-12-08).** Customer enum fields backed by a tenant dictionary (entity status, lifecycle stage and source; deal status, pipeline stage and source; activity type) printed their stored value. A dataset enum field may declare `labelSource` (`entityType`, `valueField`, `labelField`, optional `where`); `executeReport` resolves the returned values in one batched query per field, in the caller's scope, and adds them to `meta.fkLabels` under `enum:<field>:<value>`. The view, exports, PDF and dashboard filter pickers read them; a missing dictionary entry falls back to the raw value, and a failed lookup never fails the run.
23. **Dashboard PDF runs as the dashboard identity (QA 2026-12-08).** Before, `buildDashboardFile` ran every tile as the requester, so a `specified_user` dashboard printed different numbers than the screen. The export job now resolves the identity live with `resolveDashboardRunIdentity` (spec 5 As-built note 21), using the requester's view-as selection (`viewAsUserId` on the export body, the dispatch and the job payload; part of the execution's params hash). Report tiles: report and folder check as the running user, dataset visible to both, `assertViewerFieldAcl` for the requester, rows read as the running user. Other tiles: `runAccess` = running user, `viewerAccess` = requester. The criteria start with "Run as: <name, else email>" when the running user is someone else; "Run by" stays the requester. An identity that does not resolve fails the execution with `run_as_user_invalid`, `run_as_user_missing` or `view_as_forbidden` (the export route answers it up front with 403 / 409). The file meta gains `runAs: { viewAsUserId }`, and the download (route and the `reports.execution-files` attachment resolver) re-resolves the identity and checks each rendered tile report as the running user, intersected with the requester's dataset visibility and field ACL; without the identity the download is refused.
24. **Export failure reasons in the progress bar (QA 2026-12-08).** A failed export stored its code (`error_text`) and passed the same code to the progress job, which the progress bar printed raw. The job now passes `reports.exports.failureReasons.<code>` in the requester's locale (`exportFailureMessage`); codes without a key (storage, PDF renderer and SQL engine codes) still show the code. `error_text` keeps the stable code. `failure-reason-keys.test.ts` checks a key for every `ExportJobError` code and every dashboard identity code in all locales.

## Risks & Impact Review

#### Chromium unavailable or crashing
- **Severity:** Medium
- **Mitigation:** soft-optional service, `pdf-lib` fallback, concurrency 2, timeout, output cap.

#### Export files leak through storage
- **Scenario:** an attachment URL is guessed or shared.
- **Severity:** High
- **Mitigation:** private attachments, download only through the reports route which re-checks requester + folder + field ACL; no public URLs.

#### Storage growth
- **Severity:** Low
- **Mitigation:** retention prune with attachments.

## Changelog

### 2026-12-02
- Draft created (decision D5).

### 2026-12-03
- Phases 1–3 implemented on PR #1 (async export pipeline with keyset reads, streaming CSV/NDJSON/XLSX writers, attachment storage with live ACL re-checks and prune, shared `pdfRenderer`, report and dashboard PDF with SVG charts and `pdf-lib` fallback, PDF in schedules with stored-file links, AI export tool, builder Export menu on POST). Implementation Status and As-built notes 1–17 added. Integration tests and the performance check remain open.

### 2026-12-07
- QA pass: TC-REPORTS-001..022 pass on an ephemeral app; TC-REPORTS-021 covers the builder Export menu and a CSV download.
- 1M-row CSV benchmark (As-built note 18). Background exports stream the temp file to storage (`attachments` gained `sourcePath` uploads and an optional driver `storeFromPath`; local and S3 drivers implement it). Export files get their own size cap (`OM_REPORTS_EXPORT_MAX_MB`) and skip text extraction (note 7); writer temp files are removed after the stream closes (note 19). XLSX files opened in LibreOffice headless. Status Implemented.

### 2026-12-08
- Exports stored on S3 download through a 60 s pre-signed URL (302), so the browser gets `content-length`, which Next.js strips from route handlers (As-built note 8).
- Download streamed (As-built note 8): `attachments` gained `readScopedStream` and an optional driver `readStream` (local and S3 implement it, other drivers fall back to `read`). 10 parallel downloads of the 1M-row CSV add 60 MB RSS to the app server. TC-REPORTS-001..023 pass.
- Extended QA: TC-REPORTS-025 (PDF), -029 (formats, F-A3, 409) and -028b (export size limit, S3 download) pass. Storage errors map to `export_file_too_large` (413), `export_quota_exceeded` (507, 409) and `export_storage_failed` (unit tests).
- Dashboard PDF honours the filter-bar selection and lists it (As-built note 20); "Export PDF" button on the dashboard page. Covered by TC-REPORTS-040 and `dashboards-v2-lib.test.ts`.
- Measure headers `AGG · Field`, `Subtotal` / `Grand total` labels on ROLLUP rows, and dictionary labels for customer enum fields in every surface (As-built notes 21, 22). Covered by `export-headers.test.ts`, `enum-labels.test.ts` and `dashboards-v2-lib.test.ts`.
- QA 2026-12-08: dashboard PDF runs as the dashboard identity (run-as / view-as, viewer field ACL intersected, "Run as" criterion, identity re-checked on download), replacing note 10 (As-built note 23); translated export failure reasons in the progress bar (note 24); AI tool `reports.export_dashboard`. Covered by `dashboard-pdf-identity.test.ts`, `dashboard-run-route.test.ts`, `ai-tools.test.ts` and `failure-reason-keys.test.ts`.
