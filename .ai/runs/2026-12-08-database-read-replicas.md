# Execution plan — Database read replicas (`DATABASE_READ_URL`)

Source doc: `.ai/specs/2026-12-08-database-read-replicas.md` (design PR #11924)

## Goal

Implement optional PostgreSQL read replicas: with `DATABASE_READ_URL` set, reads that opt in through `withReadReplica` go to a healthy replica; writes, transactions and every read after the first write-connection request stay on the primary. With the variable unset, the ORM is built exactly as today.

## Scope

- `packages/shared/src/lib/db/`: config parsing, shared driver-option builder, the replica-aware driver and connection, the read-routing ALS frame, `initializeOrm` wiring.
- Opt-in call sites: `makeCrudRoute` GET (list + detail, no list-cache write on routed reads), `BasicQueryEngine` read handle, search hydration, dashboard widget data.
- Optional lag probe, docs page, `.env.example` + template sync, `UPGRADE_NOTES.md`.

## Non-goals

Sharding, multi-primary, write routing, cross-request stickiness, logical-replication subscribers as replicas, per-tenant replica assignment, a route-metadata opt-in flag.

## Implementation decisions (deviations from / refinements of the spec)

- **Write stickiness also covers `driver.execute`.** MikroORM's `native*` writes and `em.execute` call `this.connection.execute` directly and never call `getConnection('write')`, so the driver's `execute` override also marks the frame sticky. The spec's single-trigger claim missed this path.
- **Read-only rejection is a fallback trigger.** A statement routed to a replica that fails with SQLSTATE `25006` (read-only transaction) is retried on the primary and pins the request, without opening the breaker. Defense in depth for any write that slips through.
- **Source fallback.** `DatabaseExecutionContext.source` is only available when a runtime adapter (enterprise tenant boundary) is registered. `withReadReplica(cb, { source })` takes an optional hint used only when no execution context exists; `makeCrudRoute` passes `'api'`. With neither, the read is ineligible (fails safe to the primary).
- **Recovery re-verifies readiness.** A replica whose runtime-adapter readiness failed for a connection reason at boot is re-registered and re-verified by the half-open probe before it can serve; a non-connection readiness failure at boot fails boot, and one discovered later keeps the replica permanently out of rotation.
- **Real-database test instead of an app-level Playwright test.** The `.ai/qa` suite runs against an app whose env the test cannot change, so routing, stickiness, read-only rejection and unreachable-replica fallback run as a Jest suite against real PostgreSQL (`replica-routing.pg.test.ts`, gated on `OM_READ_REPLICA_PG_URL` like the other `.pg.test.ts` suites) with a forced read-only stand-in replica. List-cache freshness and tenant-boundary verification of replica pools are covered by unit tests; a routed read under live RLS was not exercised.
- **Routing is active at driver construction.** The real-database run showed MikroORM v7 never calls `driver.connect()` on `init` (connections open lazily), so the router registers in the driver constructor and boot readiness creates each replica pool itself.
- **HybridQueryEngine opts in too.** With `query_index` enabled (the default app), CRUD lists run through `HybridQueryEngine`, not `BasicQueryEngine`; it gets the same read handle + primary fallback, otherwise its untyped `getKysely()` would pin every CRUD list to the primary.
- **Dashboard widget data uses `getConnection('read')`.** The service ran aggregations through `em.getConnection()` (a write-connection request). `getConnection('read')` is the primary unless the request is replica-eligible, so behavior without replicas is unchanged. A replica-served widget result is not cached, mirroring the list-cache rule.
- **No `packages/shared/AGENTS.md` row.** The shared instruction chain is over budget and may only shrink; guidance lives in the docs page and `UPGRADE_NOTES.md`.

- **Scope extension (requested by the PR owner on 2026-12-10): per-module read replicas.** `DATABASE_READ_URL__<MODULE_ID>` gives a module its own replica set. It is not part of spec #11924. Per-module *write* databases were explicitly left out: modules share FKs, the query engines join shared tables (custom fields, query index, search tokens), and one EntityManager/transaction spans modules.
- **Post-review fixes** (independent review: 3 majors): ACL/org-scope lookups stay on the primary, probes run detached from the request context, ping failures only restart the cooldown, re-verification recycles the pool — `75afaaca4b`.

## Risks

- MikroORM internals (`createReplicas`, `resolveConnectionType`, `AbstractSqlConnection.execute`) may change in a minor version — unit tests pin each assumption.
- Replica pools add connections — `DB_READ_POOL_MIN=0` and documented sizing.
- The real-PostgreSQL suite is gated on `OM_READ_REPLICA_PG_URL`, so CI skips it unless that variable is provided; it passed locally against PostgreSQL on localhost.

## Implementation Plan

### Phase 1: Configuration and driver options

1. `read-replica-config.ts` — parse/validate `DATABASE_READ_URL`, `DATABASE_READ_SOURCES`, `DB_READ_POOL_MIN/MAX`, `DATABASE_READ_FAILURE_COOLDOWN_MS`, `DATABASE_READ_MAX_LAG_MS`; unit tests.
2. `buildDriverOptions(kind)` shared by the primary and replicas; parity unit test.

### Phase 2: Routing core

1. `read-routing.ts` — ALS frame, `withReadReplica`, `isReadReplicaEligible`, `markPrimarySticky`, `runReadWithFallback`; unit tests per rule.
2. `replica-driver.ts` — `ReplicaAwarePostgreSqlDriver` + `ReplicaPostgreSqlConnection` + health (round-robin, `allSettled` connect, half-open recovery, primary retry); unit tests.
3. Wire into `initializeOrm` (runtime ORM only, pool registration via `configureDatabasePool`, readiness semantics); extend `mikro-initialization.test.ts`.
4. Enterprise tenant-boundary adapter test for a `replica:0` runtime pool.

### Phase 3: Opt-in surfaces

1. `makeCrudRoute` GET opt-in, no list-cache write on routed reads; tests.
2. `BasicQueryEngine` read handle inside `runReadWithFallback`; tests.
3. Search hydration and dashboard widget data opt-in; tests.

### Phase 4: Lag gate and real-database verification

1. Optional lag probe with self-disable; unit tests.
2. Real-PostgreSQL integration test (read-only stand-in replica): routing, stickiness, fallback, list-cache freshness.

### Phase 5: Docs

1. Deployment docs page, `.env.example` + template sync, `UPGRADE_NOTES.md`, shared `AGENTS.md` row.

## Progress

PR: #11935

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Configuration and driver options

- [x] 1.1 Read-replica config parsing and validation — 647ab157e0
- [x] 1.2 Shared buildDriverOptions for primary and replicas — b563eca023

### Phase 2: Routing core

- [x] 2.1 Read-routing ALS frame and public helpers — f3a0a9e5d1
- [x] 2.2 Replica-aware driver, connection and health — 9e56c68b4c
- [x] 2.3 Wire replicas into initializeOrm — d3ab11c47d
- [x] 2.4 Enterprise tenant-boundary test for replica pools — 4633fa5690

### Phase 3: Opt-in surfaces

- [x] 3.1 makeCrudRoute GET opt-in without list-cache writes — 9a5e79664f
- [x] 3.2 BasicQueryEngine read handle with primary fallback — 8628d860e3
- [x] 3.3 Search hydration and dashboard widget data opt-in — 1a356c03a8

### Phase 4: Lag gate and real-database verification

- [x] 4.1 Optional replica lag probe — 9e56c68b4c
- [x] 4.2 Real-PostgreSQL integration test — 952aec5163

### Phase 5: Docs

- [x] 5.1 Deployment docs, env example, template sync, upgrade notes — f2aa66df7b

### Phase 6: Per-module read replicas (scope extension)

- [x] 6.1 Per-module replica config, driver groups and call-site module ids — f55e3d737b
- [x] 6.2 Per-module replica docs, env examples and upgrade note — 0df3008bd8
- [x] Post-review fix: per-module replica review findings (unconfigured reason, declared-empty modules, duplicate keys, case-insensitive ids, docs) — 1448f9d636
