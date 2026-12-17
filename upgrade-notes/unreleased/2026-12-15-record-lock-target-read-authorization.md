---
pr: 12984
spec: .ai/specs/enterprise/2026-06-09-record-locks-unified-coverage.md
---

## Record locks require target read access (#12984, originally #10626 / #12677)

Clients that acquire or validate record locks should handle `record_not_found` as an unavailable target.
Use a staff session with `record_locks.view` and the target record's read permission in the selected tenant
and organization. Operators can review custom roles against those permissions before upgrading.

The change requires no data migration.
