# Database Read Replicas (`DATABASE_READ_URL`)

> Status: **Draft** (2026-12-08) · Scope: OSS · Owner package: `@open-mercato/shared` (`lib/db`)

## 📝 TLDR

Operators on managed PostgreSQL (Aurora, RDS, Cloud SQL, Azure Flexible Server) cannot move read load off the primary. Every query goes through the single pool built from `DATABASE_URL`. **Proposed (future behavior):** `DATABASE_READ_URL` can list one or more read replicas. Reads that opt in (backoffice list and detail GETs, the query engine, search hydration, dashboards) go to a healthy replica, chosen round-robin. Writes, transactions, locking reads, and every read after the first write in the same request stay on the primary. `DATABASE_READ_SOURCES` sets which execution sources (`api`, `page`, `worker`, …) may use replicas. A failing replica is skipped and its reads fall back to the primary. With `DATABASE_READ_URL` unset, behavior is byte-for-byte what it is today.

## 📝 Overview

- **Who:** self-hosters and hosted deployments with read-heavy backoffice or storefront traffic. The first request comes from an AWS ECS deployment using Aurora PostgreSQL.
- **Today:** one `pg` pool (`DB_POOL_MAX`, default 20) per process carries every read and write.
- **After:** a second set of pools, one per replica URL, serves the reads that opt in. The primary pool is left to writes, transactions and reads that must be fresh.
- **Non-goals:** sharding; multi-primary setups; routing writes; consistency across requests (session stickiness); logical-replication subscribers as replicas (their schema can drift); per-tenant replica assignment.

## 📝 Problem Statement

- `initializeOrm` (`packages/shared/src/lib/db/mikro.ts:404-412`) reads only `DATABASE_URL`. `resolveDatabaseConnectionUrl(purpose, url)` (`packages/shared/src/lib/db/runtime.ts:178`) lets a runtime adapter swap the URL per *purpose* (`runtime` / `maintenance`), not per read or write.
- MikroORM v7.1 does support `replicas`. Used as-is, it is unsafe here:
  1. `preferReadReplicas` defaults to `true`, so *every* read outside a transaction would move at once (`@mikro-orm/sql/AbstractSqlDriver.js` `resolveConnectionType`). That breaks read-your-writes wherever code writes with raw SQL and then reads.
  2. `createReplicas` copies `driverOptions` from the primary when a replica omits them (`@mikro-orm/core/drivers/DatabaseDriver.js:471-500`). That copy includes our `onPoolCreated` hook, so each replica pool would register as `primary`, get primary instrumentation and overwrite `createdPool`.
  3. `DatabaseDriver.connect()` runs `Promise.all(replicas.connect())`, so one replica that is down at boot fails startup for the whole app.
  4. `getConnection('read')` picks a replica at random and has no idea whether it is healthy.
  5. `em.getKysely()` uses the primary unless it is called with `{ type: 'read' }`, and `BasicQueryEngine` (`packages/shared/src/lib/query/engine.ts:408`) calls it without arguments.
- Only one document in the repository mentions replicas: `.ai/analysis/2026-07-06-agent-orchestration-performance-analysis.md:234`.

## 📝 Proposed Solution

### Configuration (all optional, additive)

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_READ_URL` | unset | Comma-separated PostgreSQL URLs of physical streaming replicas or reader endpoints. Entries are trimmed. Empty entries and duplicates are dropped. An entry equal to `DATABASE_URL` is dropped with a warning. With nothing left, the feature is off. |
| `DATABASE_READ_SOURCES` | `api,page,portal,public-token` | Which `DatabaseExecutionSource` values (`packages/shared/src/lib/db/runtime.ts:1`) may route to a replica. Adding `worker`, `event`, `scheduler` or `cli` lets those processes use replicas. `none` keeps the replica pools open but routes nothing to them. |
| `DB_READ_POOL_MIN` / `DB_READ_POOL_MAX` | `0` / primary max | Pool size **per replica**. The minimum defaults to `0`, so a process that never routes a read (such as a worker under the default sources) holds no replica connections. |
| `DATABASE_READ_FAILURE_COOLDOWN_MS` | `30000` | How long a replica stays out of rotation after a connection-class failure. |
| `DATABASE_READ_MAX_LAG_MS` | unset (off) | When set, a probe every 5 s takes a replica out of rotation while its replay lag is above this value. |

**Single replica (one URL in the list):** the round-robin picker is skipped and every eligible read goes to that one replica. While it is cooling down, eligible reads go to the primary, with the same logs and metrics as in the multi-replica case. A list of one is not a special mode: it uses the same code path and the same settings.

**Fail-fast validation:** an entry that does not parse as a `postgres://` or `postgresql://` URL, or an unknown `DATABASE_READ_SOURCES` token, stops startup with a config error. The URL in the message is redacted. The sources `maintenance` and `identity` are always rejected: maintenance must run on the primary, and identity resolution runs before the request has a tenant.

### Routing rules

A read goes to a replica **only when all** of these hold. Otherwise it goes to the primary.

1. The ORM is the `runtime` ORM. The maintenance ORM never gets replicas.
2. The read runs inside a `withReadReplica(…)` scope (the opt-in, see below).
3. The current `DatabaseExecutionContext.source` is in `DATABASE_READ_SOURCES`.
4. No transaction is active. MikroORM already returns `write` whenever a transaction context exists.
5. The request is not *primary-sticky*. A request becomes primary-sticky, for the rest of its scope, on **any `driver.getConnection('write')` call inside the frame**, or when a transaction starts (through the existing `transactionCommitSubscriber` hooks). The driver only ever sees `getConnection(type)`, and every write path asks for `'write'`: QueryBuilder writes, `native*`, `em.getConnection()`, and `getKysely()` with no type. So this one trigger covers them all. It also pins requests that read through an untyped `getKysely()`. That is deliberate: it errs toward the primary. Pessimistic locks require a transaction in MikroORM (`EntityManager.js` `lockAndPopulate`), so condition 4 already covers locking reads.
6. At least one replica is healthy.

The rule fails safe. Code that has not been reviewed for replicas either never enters `withReadReplica` or, if it writes or takes a raw Kysely handle, pins the rest of its request to the primary.

### Opt-in surface (Q1 → a)

- New module `@open-mercato/shared/lib/db/read-routing`:
  - `withReadReplica<T>(callback: () => Promise<T>): Promise<T>` opens a request-scoped `AsyncLocalStorage` frame holding `{ eligible: true, sticky: false }`. Nested calls reuse the outer frame. Calling it inside a transaction is a no-op.
  - `isReadReplicaEligible(): boolean` is for diagnostics and tests.
  - `markPrimarySticky(): void` is for the rare caller that writes through a channel the driver cannot see, such as a separate `pg` client.
- Routes that opt in for the first release:
  - CRUD GET (list and detail) in `makeCrudRoute` (`packages/shared/src/lib/crud/factory.ts`), Phase 1.
  - `BasicQueryEngine` reads: `getKysely({ type: 'read' })` inside `runReadWithFallback` when eligible, otherwise unchanged. Phase 1.
  - Search result hydration and dashboard widget data endpoints, Phase 2.
- Any custom route can opt in by wrapping its handler body. There is no new route-metadata flag in this release; one can be added later if wrappers turn out to be too repetitive.

### Read-your-writes (Q2 → a)

Request-scoped stickiness only (rule 5). There is no stickiness across requests: no cookie and no post-POST window. A list page loaded right after a save is a *new* request and can briefly show stale rows until the replica catches up. The Edge Cases section covers how the UI copes.

### Replica failure and lag (Q3 → a)

- **Connection-class errors** take the replica out of rotation for `DATABASE_READ_FAILURE_COOLDOWN_MS`, and the failed read **is retried once on the primary**. Health is tracked at the replica's `pg` pool, through the pool's `error` event and a wrapper around `pool.query` / `pool.connect` installed in `onPoolCreated`, so ORM and Kysely traffic are observed alike. The retry needs a re-runnable unit, so it lives in two places. (1) A `ReplicaPostgreSqlConnection` (subclass of `PostgreSqlConnection`, used only for replicas) whose `execute` reruns on the primary connection. That covers `em.find` and QueryBuilder. (2) `runReadWithFallback(em, (db) => query(db))` in `read-routing`, which `BasicQueryEngine` uses around its Kysely reads. A Kysely handle taken from a replica cannot be retried transparently; callers outside the engine that take `getKysely({ type: 'read' })` get the error. These are: `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, pool acquire timeout, SQLSTATE `57P01` / `57P02` / `57P03`, `08*`, and `40001` *only when* the message says the statement was canceled because of a conflict with recovery. Retrying is safe because routed statements are reads outside a transaction. SQL errors (syntax, permission, constraint) are not retried and do not affect health.
- **Startup and pools (eager, non-fatal):** MikroORM builds replica connections in the driver constructor. The overridden `connect()` connects each replica with `Promise.allSettled`, and `pg` pools open no sockets until the first query (`DB_READ_POOL_MIN=0`). A replica that cannot connect at boot starts out of rotation. Boot never fails because a replica is *unreachable*. **Exception:** a replica that connects but fails runtime-adapter readiness for a non-connection reason (for example the enterprise tenant-boundary role or table check) **fails boot**. A replica that fails a tenant-isolation check must never serve.
- **Recovery (half-open):** when the cooldown ends, one `SELECT 1` probe must succeed before the replica rejoins the rotation. A failed probe restarts the cooldown, which stops a broken replica from flapping in and out.
- **Lag (optional):** with `DATABASE_READ_MAX_LAG_MS` set, each replica pool runs a probe every 5 s: `SELECT CASE WHEN pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() THEN 0 ELSE EXTRACT(EPOCH FROM now() - pg_last_xact_replay_timestamp()) * 1000 END`. Comparing the LSNs keeps an idle primary from looking like lag. On Aurora, where these functions are unavailable, the probe logs once at `warn` and disables itself; Aurora reader lag is normally below 100 ms.
- **All replicas out:** every read uses the primary. Exactly what happens today.

### Process scope (Q5 → configurable)

`DATABASE_READ_SOURCES` replaces a fixed process list. It reuses the `source` tag every database call already carries, so web, workers, the scheduler and CLI need no separate role detection. The default keeps workers, events, the scheduler and CLI on the primary. Operators opt them in per deployment.

### Alternatives considered

| Option | Why not |
|---|---|
| MikroORM `replicas` with `preferReadReplicas: true` as-is | Every read moves at once. No health awareness. Boot fails if a replica is down. Pool identity is corrupted (Problem Statement 1–4). |
| A second `MikroORM` instance for reads | Doubles metadata and the identity map. Entities loaded from it cannot be flushed through the primary EM. Every call site would have to pick the ORM. |
| External proxy (pgpool-II, Pgcat, RDS Proxy reader endpoint) | Works without app changes, but cannot see request-scoped read-your-writes. Documented as an infrastructure alternative, not built. |
| Hand-picked `connectionType: 'read'` at each call site | Hundreds of call sites. An ALS scope plus the driver gate puts the decision in one place. |

## 📝 Architecture

```mermaid
flowchart LR
  subgraph Request
    R[CRUD GET / query engine / search / dashboards] -->|withReadReplica| ALS[(read-routing ALS frame)]
  end
  EM[EntityManager / Kysely] --> D[ReplicaAwarePostgreSqlDriver<br/>new]
  ALS -. eligible? sticky? .-> D
  CTX[DatabaseExecutionContext.source<br/>existing] -. allowed source? .-> D
  D -->|write · tx · sticky · ineligible| P[(Primary pool<br/>existing)]
  D -->|eligible read| H{Healthy replica<br/>round-robin}
  H --> R1[(Replica pool 1)]
  H --> R2[(Replica pool n)]
  H -->|none healthy| P
```

Every routing decision is made in one new class, `ReplicaAwarePostgreSqlDriver extends PostgreSqlDriver`, in `packages/shared/src/lib/db/replica-driver.ts`:

- `getConnection(type)`: the gate above, with round-robin over healthy replicas.
- `connect()`: connects the primary as today; replica connects are settled individually and never reject init.
- It is registered with `preferReadReplicas: true` so that MikroORM *asks* for `read` on plain reads. The driver then decides. Without an eligible ALS frame the answer is always the primary, which is today's behavior.
- Each `replicas[i]` entry declares its **complete** `driverOptions`. MikroORM `createReplicas` replaces a replica's `driverOptions` instead of merging them (`DatabaseDriver.js:471-500`), so the replica must restate `ssl`, `connectionTimeoutMillis`, `statement_timeout`, `idle_in_transaction_session_timeout`, `lock_timeout` and `options`. A shared `buildDriverOptions(kind)` helper used for both primary and replicas keeps them from drifting apart. For replicas, `options` always appends `-c default_transaction_read_only=on`. That is defense in depth, and it also makes the integration stand-in replica genuinely read-only.
- The replica's `onPoolCreated` calls `attachPoolErrorHandlers` and the health wrapper, then `configureDatabasePool(pool, { id: 'replica:<i>', purpose: 'runtime', tables: 'primary', metadata: () => runtimeTables })`. `metadata` is required: the enterprise tenant-boundary adapter's `verifyPool` throws without it (`packages/enterprise/src/lib/rls/runtime/registration.ts:74-76`). Runtime adapters therefore verify and configure replica connections exactly as primary ones. Replica pools get no primary instrumentation (`instrumentPrimaryPool`, `countPoolStatementsPerRequest`), only their own metrics, listed below.
- The runtime adapter's `connectionUrl(purpose, url)` hook is applied to every replica URL too, so adapters that rewrite credentials (e.g. IAM auth tokens) cover replicas.

**Observability** (`om.*` namespace, through the existing telemetry runtime):
- `om.db.pool.connections{pool="replica:<i>",state}`
- `om.db.read_routing.decisions{target="primary|replica",reason="ineligible|source|transaction|sticky|unhealthy|routed"}` (counter)
- `om.db.replica.healthy{pool}` (gauge)
- `om.db.replica.lag_ms{pool}` (gauge, only while lag probing is on)

Health transitions log at `warn` and report through `reportError` with the code `db.replica.unavailable`.

## 📝 Data Model

No entities, migrations or schema changes. Replicas must be **physical** copies of the primary schema (streaming replication or Aurora readers).

## 📝 API Contracts

No HTTP routes change. Contract surfaces (per `BACKWARD_COMPATIBILITY.md`):

| Surface | Change | Class |
|---|---|---|
| Env vars | `DATABASE_READ_URL`, `DATABASE_READ_SOURCES`, `DB_READ_POOL_MIN/MAX`, `DATABASE_READ_FAILURE_COOLDOWN_MS`, `DATABASE_READ_MAX_LAG_MS` | ADDITIVE |
| Import path | `@open-mercato/shared/lib/db/read-routing` (`withReadReplica`, `isReadReplicaEligible`, `markPrimarySticky`) | ADDITIVE |
| `DatabasePoolDescriptor.id` values seen by runtime adapters | new `replica:<i>` ids | ADDITIVE. Adapters that switch on `id` must treat unknown ids like `primary`. Verified in Phase 1. |
| `getOrm()` / `em` behavior with the variable unset | unchanged | — |

## 📝 Edge Cases & Failure Scenarios

| Scenario | Behavior |
|---|---|
| Save, then redirect to the list (two requests) | The list may come from a replica that is up to the replica lag behind. CrudForm's optimistic update and flash message cover the gap. Documented. Operators who need strict freshness keep `DATABASE_READ_URL` unset or set `DATABASE_READ_MAX_LAG_MS`. |
| CRUD GET list cache (`makeCrudRoute`, `factory.ts` list cache) | A save invalidates the cache. A replica-routed GET right after it could put stale rows back into the cache until the next invalidation or TTL. **Rule:** a list read that was routed to a replica never *writes* to the list cache. Cache hits are served as today. Covered by integration step 6(d). |
| Detail GET for an `updatedAt` optimistic-lock check | The 409 check runs inside the write transaction on the primary. A stale `updatedAt` from a replica only causes an extra 409 the user can retry; it never causes a lost update. |
| Raw `getKysely()` write, then an ORM read in the same request | The `getKysely()` call without `type: 'read'` marks the request sticky (rule 5), so the read goes to the primary. |
| Replica promoted or failed over (Aurora) | Connection errors → cooldown → primary fallback. Recovery is automatic after the cooldown. |
| Replica down at boot | Boot succeeds. The replica starts out of rotation. |
| Replica rejects SET for tenant context | Treated as a connection-class failure for that pool. Reported once with `db.replica.unavailable`. |
| `DATABASE_READ_URL` set in a worker-only container with the default sources | Replica pool objects exist, but with `DB_READ_POOL_MIN=0` and no routed reads they open no connections. |
| Replica dies in the middle of a request | Statements already routed fail with a connection-class error. ORM reads and query-engine reads are retried on the primary. Later reads in the request skip the replica, which is now out of rotation. |
| Hot-standby query canceled (`40001`, conflict with recovery) | Retried once on the primary. Counted under `reason="unhealthy"` without opening the breaker unless it repeats within the cooldown. |
| Integration-test / dev with no replica | Unset means off. Nothing changes. |

## 📝 Risks & Impact Review

| Risk | Severity | Area | Mitigation | Residual |
|---|---|---|---|---|
| Stale reads across requests surprise users | Medium | Backoffice lists right after a write | Opt-in surfaces only; optional lag gate; docs | Lag-length staleness on lists |
| A read path that needs fresh data is wrapped by mistake | Medium | Custom routes | Opt-in is explicit and reviewed. Stickiness fails safe after any write. The code-review checklist gains an item. | Code review dependent |
| Replica pools double total connection count | Medium | DB `max_connections` | Lazy pool creation, `DB_READ_POOL_MAX`, documented sizing formula | Operator sizing |
| RLS / tenant context missing on replica connections | High (tenant isolation) | Enterprise RLS | Replica pools go through `configureDatabasePool`. An integration test asserts tenant scoping on a routed read. | None if the test is green |
| MikroORM internals (`createReplicas` replacing `driverOptions`, `resolveConnectionType`, `PostgreSqlConnection.execute`) change in a minor version | Medium | Upgrades | The subclasses override `getConnection`, `connect` and `execute` only. Unit tests pin each assumption. | Upgrade-time test failure, not silent |
| A replica misses session settings the primary has | Medium | Timeouts, TLS | The shared `buildDriverOptions` is used for both; a unit test asserts parity | None |

**Rollback:** unset `DATABASE_READ_URL` and restart. No data or schema state to undo.

## 📋 Phasing

1. **Phase 1: Replica pools and routing for CRUD and the query engine.** Delivers the main benefit: backoffice lists and details read from replicas.
2. **Phase 2: Remaining surfaces, lag gate, docs.** Search hydration, dashboards, the optional lag probe, deployment docs and template sync.

## 📋 Implementation Plan

### Phase 1: Pools and core routing
1. `packages/shared/src/lib/db/read-replica-config.ts`: parse and validate the variables (list normalization, `DATABASE_URL` de-dup, source tokens, `none`). Unit tests: single entry, list, duplicates, whitespace, invalid URL, forbidden sources.
2. `buildDriverOptions(kind)` extracted from `initializeOrm`. Unit test: primary and replica options match except for the read-only `options` flag and the pool hook.
3. `replica-driver.ts` (`ReplicaAwarePostgreSqlDriver`, `ReplicaPostgreSqlConnection`): health-aware round-robin, `allSettled` connect, half-open recovery, `execute` retry on the primary. Unit tests with fake connections: round-robin, single-entry path, all unhealthy, cooldown flapping, mid-request failure retried.
4. Wire into `initializeOrm`, runtime purpose only. Each replica gets `onPoolCreated` → `configureDatabasePool('replica:<i>', metadata)`, and `resolveDatabaseConnectionUrl` is applied to each URL. Extend `mikro-initialization.test.ts`: the maintenance ORM has no replicas, the primary pool id is unchanged, an unreachable replica does not fail boot, and a readiness rejection that is not a connection failure does. Add an enterprise RLS test (`packages/enterprise/tests/rls`) registering a `replica:0` pool.
5. `read-routing.ts`: ALS frame, `withReadReplica`, stickiness on `getConnection('write')` and transaction start, `runReadWithFallback`. Opt in `makeCrudRoute` GET (list and detail, with no list-cache write on routed reads) and `BasicQueryEngine`. Metrics. Unit tests per routing rule and per sticky trigger.
6. Integration test (`.ai/qa`): with `DATABASE_READ_URL` set to the primary URL as a stand-in replica (the app forces it read-only, step 2), (a) `GET /api/customers/people` succeeds and the routing metric shows `replica`; (b) create-then-read inside one command succeeds, which proves stickiness, because a write routed to the read-only stand-in would fail; (c) a tenant-B user cannot see tenant-A rows on the routed path; (d) after an update, the next list GET returns the updated row and the routed read did not write to the list cache. Fixtures are created and cleaned up in the test.

### Phase 2: Surfaces, lag, docs
7. Opt in search hydration and dashboard widget data routes, with an integration test for one of each.
8. Optional lag probe, with Aurora detection and self-disable. Unit test with a mocked probe result.
9. Docs: `apps/docs/docs/deployment/` page on read replicas (sizing formula, Aurora setup, staleness trade-off, proxy alternative). Add commented variables to `apps/mercato/.env.example`, then run `yarn template:sync:fix`. Add an `UPGRADE_NOTES.md` entry (opt-in, no action needed).

## Final Compliance Report — 2026-12-08

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root AGENTS.md | Never expose cross-tenant data | Compliant | Replica pools are registered through `configureDatabasePool` with `metadata`; a failed tenant-boundary check fails boot; RLS test in step 4, integration test in step 6(c) |
| root AGENTS.md | Changes integrated through real call sites | Compliant | `makeCrudRoute`, `BasicQueryEngine`, search, dashboards |
| root AGENTS.md | Ask before changing public contracts / adding dependencies | Compliant | Additive only; no new dependency (MikroORM `replicas` is built in) |
| root AGENTS.md | Env vars in `apps/mercato/.env.example` mirrored to create-app template | Compliant | Step 9 |
| root AGENTS.md | Integration tests ship with the feature, self-contained | Compliant | Steps 6–7; read-only stand-in replica, no seeded data |
| root AGENTS.md / logging | Catch that records an error also `reportError`s | Compliant | `db.replica.unavailable` |
| root AGENTS.md | `[internal]` prefix on internal errors | Compliant | Config errors are `[internal]` |
| `BACKWARD_COMPATIBILITY.md` | Contract surfaces unchanged or additive | Compliant | See API Contracts table |
| `packages/shared/AGENTS.md` | Utilities live in `shared/lib` | Compliant | `lib/db/*` |

## Changelog

- 2026-12-08: Review fixes: RLS `metadata` on replica pools; retry moved to the connection and the query engine; a single write-connection stickiness trigger; no list-cache writes on routed reads; eager non-fatal pools with `DB_READ_POOL_MIN=0`; full `driverOptions` per replica; half-open recovery; phases merged to 2.
- 2026-12-08: Initial spec. Open questions resolved: opt-in routing; request-scoped stickiness; primary fallback with optional lag gate; URL list with single-entry handling; process scope configurable through `DATABASE_READ_SOURCES`.
