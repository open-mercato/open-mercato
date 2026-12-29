---
pr: 12786
surface: "WMS inventory commands (receive, adjust, cycle_count, move, asn, putaway) balance & catalog variant org scoping (STABLE §7)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-04-15-wms-roadmap.md
---

## WMS inventory balance and catalog variant organization scoping (GHSA-vcgm-vwq6-v4ff, 2026-12-16)

Previously, `findExactBalanceForUpdate`, `requireWarehouse`, `requireLocation`, ASN/putaway balance queries, and new balance-bucket creation did not filter by both `tenantId` and `organizationId` at the database query boundary or validate that a newly created balance's `catalogVariantId` belonged to the target stock `(tenantId, organizationId)` scope. A deprecation bridge that preserved cross-organization balance or variant acceptance would leave GHSA-vcgm-vwq6-v4ff exploitable during the deprecation window.

WMS inventory writes now fail closed: warehouse, location, balance, and putaway lookups include both `tenantId` and `organizationId` predicates, advisory bucket locks include `(tenantId, organizationId)`, and new balance creation requires a matching live catalog variant in the same `(tenantId, organizationId)` scope (`422` otherwise). Relocation of existing scoped stock (`wms.inventory.move`) remains supported when a historical variant has been deleted.

Maintainer waiver approved by `@pkarw` on 2026-12-16. See the [upgrade note](../unreleased/2026-12-16-wms-inventory-balance-org-scope.md).
