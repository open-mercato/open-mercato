---
pr: 12250
surface: "Customer attachment read APIs (STABLE §7)"
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-10-01-attachment-access-resolvers.md
---

## Customer attachment owner access (2026-12-11, #12250)

STABLE §7: Customer contact and deal attachment reads require existing read permissions for the owning record within the attachment's tenant and organization, returning the existing not-found response when the owner is denied or missing. A deprecation bridge would keep exposing customer files without owner grants.

Named human maintainer waiver of deprecation steps 1–3 is pending. See the [upgrade guide](../unreleased/2026-12-11-customer-attachment-owner-access.md) and [compatibility rationale](../../.ai/specs/2026-10-01-attachment-access-resolvers.md#migration--backward-compatibility).
