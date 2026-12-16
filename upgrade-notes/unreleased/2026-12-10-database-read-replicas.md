---
pr: 11935
---

## Optional database read replicas (`DATABASE_READ_URL`) (#11935)

No database migration. No action needed: with `DATABASE_READ_URL` unset the application connects exactly as before.

<<<<<<< HEAD
- New optional variables `DATABASE_READ_URL`, `DATABASE_READ_SOURCES`, `DB_READ_POOL_MIN`, `DB_READ_POOL_MAX`, `DATABASE_READ_FAILURE_COOLDOWN_MS` and `DATABASE_READ_MAX_LAG_MS`. Setting `DATABASE_READ_URL` routes opted-in reads (CRUD `GET`, the query engines, search, dashboard widget data) to healthy replicas. See [`apps/docs/docs/deployment/read-replicas.mdx`](../../apps/docs/docs/deployment/read-replicas.mdx).
=======
- New optional variables `DATABASE_READ_URL`, `DATABASE_READ_SOURCES`, `DB_READ_POOL_MIN`, `DB_READ_POOL_MAX`, `DATABASE_READ_FAILURE_COOLDOWN_MS` and `DATABASE_READ_MAX_LAG_MS`. Setting `DATABASE_READ_URL` routes opted-in reads (CRUD `GET`, the query engines, search, dashboard widget data) to healthy replicas. See [`apps/docs/docs/deployment/read-replicas.mdx`](apps/docs/docs/deployment/read-replicas.mdx).
>>>>>>> 0a6ac01fd6 (feat(db): optional database read replicas, global and per module (#11935))
- Optional per-module replicas: `DATABASE_READ_URL__<MODULE_ID>` (e.g. `DATABASE_READ_URL__CATALOG`) gives one module its own replica set; that module then reads only from it. Writes always stay on `DATABASE_URL`.
- New import path `@open-mercato/shared/lib/db/read-routing` (`withReadReplica`, `isReadReplicaEligible`, `markPrimarySticky`, `runReadWithFallback`, `hasRoutedReadsInScope`) for custom routes that want to opt in.
- Runtime adapters (`registerDatabaseRuntimeAdapter`) may now see `configurePool` calls with pool ids `replica:<i>` and `replica:<module>:<i>` (purpose `runtime`, tables `primary`). Treat unknown ids like `primary`. Adapters may implement the new optional `runDetached(callback)` so replica health probes run outside a request's execution context.
- A stale replica read is never written to the CRUD list cache or the dashboard widget cache.
