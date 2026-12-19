---
pr: 11942
surface: "Private attachment read, metadata, and mutation APIs/services (STABLE §7)"
classification: STABLE
waiver_by: pkarw
spec: .ai/specs/2026-10-01-attachment-access-resolvers.md
---

## 2026-12-08 — Private attachment parent authorization (#11942)

STABLE HTTP and service behavior. Generic private attachment reads, metadata and mutations require the relevant parent permission or a registered owner policy. Generic library, search and service result sets can omit inaccessible rows. The former behavior let attachment permissions alone reach files owned by records the caller could not access. Keeping that behavior through a bridge would preserve the disclosure and unauthorized mutations. See the [client and operator migration](../unreleased/2026-12-08-private-attachment-parent-authorization.md) and [attachment access specification](../../.ai/specs/2026-10-01-attachment-access-resolvers.md#migration--backward-compatibility). The Emergency Security Exception requires named core-team acknowledgment before merge. Piotr Karwatka (pkarw) acknowledged the waiver for PR #13158.
