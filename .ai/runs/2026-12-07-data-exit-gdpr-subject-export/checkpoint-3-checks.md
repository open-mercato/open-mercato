# Checkpoint 3 — Phase 3 (Steps 3.1..3.6)

- **Timestamp (UTC):** 2026-12-07T15:25:00Z
- **Step range:** 3.1..3.6 (`95b82eb2f0..2dd4d87073`)
- **Touched areas:** `data_exit` `DataExitRun.kind` + encrypted `subject_request` migration & `encryption.ts`, `data_exit/privacy.ts` + `dataExitPrivacyHandler`, masking/registry/resolver/estimator/DSR audit helpers, `subjectExecutor` + `runWorker` branch (`subject.json` + `modules/<module>/<section>.jsonl` + `files/<attachmentId>`), `/api/data_exit/subjects/{identifier-kinds,resolve,estimate}`, extended `/api/data_exit/runs*` with `data_exit.subject_export` RBAC & `export_plain` exemption, and list/detail page badges & quick link. Baseline shrunk 339 → 335 tables.

## Checks

| Check | Status | Notes |
|---|---|---|
| `yarn workspace @open-mercato/enterprise typecheck` | PASS | 0 errors |
| `yarn workspace @open-mercato/enterprise test src/modules/data_exit/__tests__/` | PASS | 25 suites, 190 passed (1 skipped pre-existing live-PG test) |
| UI verification | SKIP | Phase 3 backend runner + list/detail wiring only; full live browser verification & screenshots land at Checkpoint 4 after `/backend/config/data-exit/subject` and the custom-field injection widget are in place |
