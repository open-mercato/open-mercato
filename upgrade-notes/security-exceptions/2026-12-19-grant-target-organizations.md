---
pr: 13398
surface: "Staff role, ACL and API-key grant authorization (STABLE §7)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-11-26-auth-current-grant-ceilings.md
---

## Grant checks cover the target organizations (2026-12-19)

Grants that reach an organization where the administrator lacks the feature return HTTP 403. Request and response shapes are unchanged. A bridge would keep accepting grants the administrator is not authorized to make. A named acknowledgment is pending. See the [upgrade instructions](../unreleased/2026-12-19-grant-target-organizations.md).
