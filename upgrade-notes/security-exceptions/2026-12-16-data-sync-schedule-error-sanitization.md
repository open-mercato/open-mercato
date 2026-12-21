---
pr: 12784
surface: "Data sync schedule write HTTP API error responses (STABLE §7)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/implemented/SPEC-045b-data-sync-hub.md
---

## Data sync schedule write error disclosure correction (2026-12-16, #12784)

STABLE §7: Unexpected `POST /api/data_sync/schedules`, `PUT /api/data_sync/schedules/[id]`, and `DELETE /api/data_sync/schedules/[id]` infrastructure failures now return HTTP `500` with a translated generic `{ error: string }` message instead of HTTP `422` containing raw database/driver error text. Preserving raw driver error responses as a deprecation bridge would preserve internal infrastructure error disclosure; no insecure opt-in is retained. Successful writes, structured `422` schedule validation errors, and explicit `CrudHttpError` responses are unchanged.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #9969, closes #6001). See the [upgrade notes](../unreleased/2026-12-16-data-sync-schedule-error-sanitization.md) and [Data Sync Hub spec](../../.ai/specs/implemented/SPEC-045b-data-sync-hub.md#schedule-write-error-disclosure-correction-6001).
