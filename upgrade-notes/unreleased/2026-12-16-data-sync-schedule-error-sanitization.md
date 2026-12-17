---
pr: 12784
spec: .ai/specs/implemented/SPEC-045b-data-sync-hub.md
---

## Schedule write infrastructure failures return generic 500 errors (#12784)

**STABLE API behavior change; Emergency Security Exception approved by `@pkarw` on 2026-12-16 (supersedes #9969, closes #6001).**

`POST /api/data_sync/schedules` and `PUT`/`DELETE /api/data_sync/schedules/[id]` now return HTTP `500` with a translated generic `error` instead of HTTP `422` with raw driver text for unexpected failures. Typed schedule validation remains `422`; explicit `CrudHttpError` responses and successful responses retain their status and shape.

- **Client migration:** handle `500` as an infrastructure failure, remove comparisons against raw database/driver messages, and check schedule state before retrying a write whose outcome is uncertain. Validation field errors still use the existing `422` response.
- **Operator migration:** diagnose failures through server logs (`createLogger('data_sync')`) and the `data_sync.schedule_write_failed` telemetry code. No startup, configuration, database migration, or data repair change is required.
- **Compatibility:** preserving raw driver text as a bridge would preserve the internal disclosure. Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception. Rolling back restores the disclosure.
