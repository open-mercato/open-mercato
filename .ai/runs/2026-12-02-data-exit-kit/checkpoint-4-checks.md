# Checkpoint 4 — Steps 4.1..5.3 (Phases 4 and 5 close)

**When:** 2026-12-02T16:22:21Z
**Commits:** 1349e1bc1a..df415ae239
**Touched areas:** enterprise data_exit API (estimate, runs, detail, cancel, resume, part download, options), backend pages (list, new with dry run, detail), i18n (en/de/es/pl/ko), Playwright integration tests, core module declarations (query_index, attachments), docs page, capability spec.

| Check | Result |
|---|---|
| `tsc --noEmit` packages/enterprise, eslint data_exit | ✅ pass |
| jest packages/enterprise data_exit | ✅ 126 passed, 1 skipped (real-PG exporter test) |
| jest packages/core `data-exit-declarations.test.ts` | ✅ 3 passed |
| `yarn generate` + `yarn build:packages` + i18n sync + template sync | ✅ pass |
| TC-DATAEXIT-004 (plain mode needs `export_plain`), TC-DATAEXIT-005 (cancel/resume/run_limit) | ✅ pass (Playwright) |
| TC-DATAEXIT-002 (admin without features gets 403, no settings link) | ✅ pass after raising the first-compile timeout |
| TC-DATAEXIT-001 / 003 | ⚠️ first run failed: org-scope fixtures had no rows and the planner kept `_unmapped` tables despite a module filter. Planner fixed (8afb4f3e28), fixtures switched to a dictionaries fixture; flow verified over HTTP (316 records, 1 part, ZIP contents, audit row, progress job). Full Playwright rerun pending in the final gate (machine load ~70). |
| UI screenshots | ✅ list, new with dry run, plain-mode warning, run detail |

## Findings fixed in this window
- Planner included unmapped tables in a module-filtered run (8afb4f3e28).
- The part size cap was labelled "Archive size" on the list and detail pages; now "Max part size" (df415ae239).
- The spec file was staged by accident in df415ae239; removed from the index in the next commit (it ships via #10669).
