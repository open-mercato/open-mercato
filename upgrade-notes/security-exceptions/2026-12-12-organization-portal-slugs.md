---
pr: 13028
surface: "Public organization portal URLs and organization lookup"
classification: STABLE
waiver_by: pkarw
spec: .ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md
---

## Organization portal slug ownership (2026-12-12)

A shared slug can route a public portal request to another tenant's organization. A bridge that keeps resolving ambiguous slugs would preserve that risk. The oldest organization keeps the slug. Other organizations in the collision receive suffixed slugs, which remain in place after rollback.

Operators must check collisions, refresh domain-routing caches and distribute the corrected URLs. Clients must update links, bookmarks and integrations as described in the [upgrade guide](../unreleased/2026-12-11-organization-portal-slugs.md).

Piotr Karwatka (pkarw) acknowledged the waiver of deprecation steps 1–3 for PR #13158. See the [compatibility record](../compatibility-records/2026-12-11-organization-portal-slugs.md).
