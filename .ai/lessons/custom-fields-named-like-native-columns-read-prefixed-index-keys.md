---
title: "Custom fields named like native columns read only their prefixed index key"
modules: ["query_index","customers"]
areas: ["module-data","architecture"]
topics: ["query-index","custom-fields","legacy-fallback","native-column-promotion"]
---

# Custom fields named like native columns read only their prefixed index key

**Context**: The CRM relationship health slice (#7700) added a native `relationship_health` column to `customer_entities` while the company custom field `relationship_health` stayed in place during the bridge window. The companies list then returned the native value as `cf_relationship_health`, so the legacy value was invisible and a legacy-only record looked reconciled.

**Problem**: `HybridQueryEngine` reads custom fields as `coalesce(doc->'cf:<key>', doc->'<key>')` to support index documents written before keys were prefixed. Index documents also store base columns under bare keys. When a custom field shares its key with a native column, the bare-key fallback reads the column instead of the custom field. The fallback is skipped only when `authorizedCustomFields` is set, which the CRUD factory does only for requests that filter or sort by `cf_` parameters, so plain list reads were affected.

**Rules**:

- When promoting a custom field to a native column with the same name, check every query-index read path for a bare-key fallback that can resolve to the new column.
- Read a custom field prefixed-only when its key matches a native column of the base table or of the custom-field source table (`readsPrefixedOnly` in `query_index/lib/engine.ts`).
- Cover the collision with a query-engine regression test that filters a `cf:<column>` key and asserts no bare-key read, beside a non-colliding key that keeps the legacy fallback.
- Verify on a live list response, not only through filters: the bug only appears on reads without `cf_` parameters.
