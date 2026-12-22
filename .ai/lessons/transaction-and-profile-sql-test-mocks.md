---
title: "Keep transaction and profile SQL test mocks distinct"
modules: ["wms","wms_sales"]
areas: ["testing"]
topics: ["sql-mocks","merge-conflicts","negative-controls"]
---

# Keep transaction and profile SQL test mocks distinct

**Context**: Integrating WMS tracking and reservation changes with catalog admission locks combined new profile-query fixtures with existing transactional catalog lookups.

**Problem**: A clean textual merge introduced a duplicate execute property and a duplicate PostgreSQL table declaration. A negative query matcher also supplied only two arguments while production executed the query with four, so it could miss the forbidden call.

**Rule**: Preserve separate EntityManager.execute and getConnection().execute mocks when they represent different query paths. Supply live scoped catalog rows without replacing profile-query expectations. For no-query cases, assert no call or inspect the first SQL argument across all calls; a partial argument tuple is not a wildcard for additional arguments. After merging fixtures, retain one canonical table declaration with the union of required columns and all scoped seed rows.

**Evidence**: PR #13000 current-main integration initially failed26/146 focused WMS cases; corrected fixtures restored146/146. Independent review then identified the duplicate PG declaration and the ineffective two-argument negative controls. Restored no-call controls passed7/7 focused low-stock cases. Real-PG execution remains a separate required gate.
