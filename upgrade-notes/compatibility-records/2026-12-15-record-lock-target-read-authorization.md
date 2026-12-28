## Record-lock target read authorization (2026-12-15)

The lock acquisition and validation endpoints check the caller's target read authorization.
The same HTTP 404 response covers an unavailable target and a target outside the caller's read access.
Lock renewal and notification delivery also check current read authorization.

See the [record-lock coverage spec](../../.ai/specs/enterprise/2026-06-09-record-locks-unified-coverage.md#migration--backward-compatibility).
