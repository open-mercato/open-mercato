## Staff time entry segment range validation

No database migration.

- `POST /api/staff/timesheets/time-entries/{id}/segments` and `PATCH /api/staff/timesheets/time-entries/{id}/segments/{segmentId}` now reject reversed time ranges (`endedAt < startedAt`) with `400` (`code: "segment_end_before_start"`, translated `error`, and `fieldErrors` targeting `startedAt` or `endedAt`). Previously, reversed ranges were persisted.
- API clients moving a segment past its existing opposite boundary must send both `startedAt` and `endedAt` together in a single `PATCH` request.
- `segmentType`-only `PATCH` requests are not rejected, open/zero-length segments remain valid, and existing reversed rows are not modified.
