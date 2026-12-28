---
pr: 12984
spec: .ai/specs/enterprise/2026-06-09-record-locks-unified-coverage.md
---

## Record locks require target read access (#12984, originally #10626 / #12677)

Clients that acquire or validate record locks should handle `record_not_found` as an unavailable target.
Use a staff session with `record_locks.view` and the target record's read permission in the selected tenant
and organization. Operators can review custom roles against those permissions before upgrading.

The change requires no data migration.


Lock-only roles that cannot read the target stop receiving lock, validation and conflict-history access.
Clients must handle the generic 404 without displaying cached conflict details or retrying under a broader identity;
heartbeat expiry is absent after access revocation. Notification recipients are checked again at delivery.
Operators should audit custom lock-only roles and grant only intended target read, organization and row access,
then exercise narrow roles and queued revocation after rollout. Existing tokens/credentials need no format migration;
previously disclosed information cannot be recalled and should be assessed under incident-response procedures.

The protected authorization change requests an [Emergency Security Exception](../security-exceptions/2026-12-17-record-lock-target-read-authorization.md).
**Named human core-member acknowledgment is pending; this fragment records no waiver.** Retaining the old lock-only path would retain the vulnerability.
