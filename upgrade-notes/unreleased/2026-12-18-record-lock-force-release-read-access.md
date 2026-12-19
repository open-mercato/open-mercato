---
spec: .ai/specs/enterprise/2026-06-09-record-locks-unified-coverage.md
---

## Record-lock force-release requires target read access and redacts queue metadata (follow-up to #12984)

`POST /api/record_locks/force-release` and `RecordLockService.forceRelease` now enforce the target record's
read policy and reject requests with an invalid/rejected organization scope (`404 record_not_found`),
preventing callers holding only `record_locks.force_release` from unlocking or probing unreadable records.
Returned `nextInQueue` lock metadata now redacts IP, name, and email (masking email on lookup and falling back
to `null` if enrichment fails) while preserving the required `lockedByUserId` UUID from the published
`recordLockForceReleaseResponseSchema`. `POST /api/record_locks/release` also returns `403` when the selected
organization scope is rejected.

No data migration is required. Operators with custom roles that grant `record_locks.force_release` should
ensure those roles also carry the target record's read permission.
