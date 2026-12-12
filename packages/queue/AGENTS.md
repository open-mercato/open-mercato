# Queue Package — Agent Guidelines

Use `@open-mercato/queue` for all background job processing. MUST NOT implement custom job queues or polling loops.

## Strategy Selection

| Strategy | When to use | Configuration |
|----------|-------------|---------------|
| Local | Use for development — jobs process from `.mercato/queue/` (or `QUEUE_BASE_DIR`) | `QUEUE_STRATEGY=local` |
| BullMQ | Use for production — Redis-backed with retries and concurrency | `QUEUE_STRATEGY=async` |

## Always

1. **MUST make workers idempotent** — jobs may be retried on failure; duplicate execution MUST NOT corrupt data
2. **MUST export `metadata`** with `{ queue, id?, concurrency? }` from every worker file
3. **MUST test with both strategies** — verify workers process correctly with `local` and `async`
4. **MUST coalesce recompute-from-state jobs** — give the queue a `coalesceBy: (payload) => '<entity>:<id>'` (or pass `{ coalesce: { key } }` per enqueue) for any job that recomputes an aggregate, projection or broadcast, so a burst of triggers runs it once and the last trigger still gets a run that sees it. Prefer `coalesceBy` on the queue: it is declared once and no call site can forget it. MUST NOT hand-roll coalescing inside the worker.
5. **MUST pass BullMQ options through `bullMQOptions(...)`** (`@open-mercato/queue`) whenever code constructs a `bullmq` `Queue`, `Worker` or `QueueEvents` directly, so `REDIS_KEY_PREFIX` namespaces it. `packages/core/src/__tests__/redis-key-prefix-gate.test.ts` fails a file that imports `bullmq` without it.
6. **MUST emit queue execution metrics via `recordJobExecution`** (`@open-mercato/queue-provider-kit/metrics`) in any new driver dispatch path (`om.queue.wait_time`, `om.queue.job.duration`, `om.queue.job.retries`), labeled only by `queue.name` (and `outcome` on duration) — never attach tenant or job IDs to metric labels.
7. **MUST treat `metadata._tenant` as observability-only** — the strategies attribute every attributable job to its tenant (`@open-mercato/queue-provider-kit/attribution`) in any new driver enqueue/dispatch path (`attachTenantMetadata` at enqueue, `runWithJobTenant` around the handler). The value is unverified: never use it for authorization, tenant scoping, job context providers or metric labels; never write the security-bearing `metadata.tenantId` instead.

## Ask First

- Ask before changing queue strategy defaults, retry semantics, or worker concurrency limits.
- Ask before adding a polling loop or long-running process outside the queue worker contract.

## Never

- Never implement custom job queues or polling loops.
- Never exceed worker concurrency 20.
- Never make a worker depend on single-run semantics.

## Validation Commands

```bash
yarn generate
yarn workspace @open-mercato/queue test
yarn workspace @open-mercato/queue build

# Exercise the async strategy against a real BullMQ instead of the mock. Skipped
# unless QUEUE_TEST_REDIS_URL is set; point it at a disposable server. CI sets it on
# the `test` job, where the suite runs as part of the ordinary queue tests.
docker run -d --rm --name om-queue-test-redis -p 6579:6379 redis:7-alpine
QUEUE_TEST_REDIS_URL=redis://127.0.0.1:6579/0 yarn workspace @open-mercato/queue test:redis
```

## Concurrency Guidelines

| Worker type | Recommended concurrency | Rationale |
|-------------|------------------------|-----------|
| I/O-bound (API calls, email) | 5–10 | Network latency allows parallelism |
| CPU-bound (calculations, parsing) | 1–2 | Avoid blocking the event loop |
| Database-heavy (bulk writes) | 3–5 | Balance throughput with connection pool |

## Connection Budget (MUST keep workers within the DB pool)

Since each worker job runs in its own request container (one `EntityManager`, so
one pooled DB connection checked out for the job's duration), the peak DB
connection demand of `worker --all` is **`Σ(per-queue concurrency)`**. That sum
MUST stay within the database's connection budget, or background jobs starve the
connections the request/onboarding path needs — the failure mode behind the
2026-06 onboarding stall.

- **Invariant:** `web_pool_max + worker_pool_max + scheduler/overhead ≤ Postgres max_connections` (leave headroom). `*_pool_max` is each process's `DB_POOL_MAX` (default 20).
- `worker --all` fits `Σconcurrency` to the worker's connection budget at startup and logs the resolved plan (`[worker] DB connection budget: …`). The budget defaults to the resolved `DB_POOL_MAX`; override with `OM_WORKERS_DB_CONNECTION_BUDGET`. Every queue keeps a floor of 1, and no queue exceeds its declared concurrency — so clamping only removes over-subscription, never real throughput.
- When you change a worker's `concurrency`, add a queue, or raise a pool size, re-check the invariant. A change that multiplies per-job resource usage (e.g. moving to per-job containers) MUST state and verify the new connection ceiling.
- Give long-running background processes (the worker) a **smaller** `DB_POOL_MAX` than the web process when they share one database, so a worker storm can never consume the web pool's share of `max_connections`.
- Workers that call external services MUST bound those calls with a timeout (e.g. `VECTOR_EMBEDDING_TIMEOUT_MS` for embeddings) so a dead dependency releases its connection promptly instead of pinning pool capacity.

## Adding a New Worker

1. Create worker file in `src/modules/<module>/workers/<worker-name>.ts`
2. Export `metadata` with `{ queue: '<queue-name>', id: '<worker-id>', concurrency: <n> }`
3. Export default async handler function
4. Ensure handler is idempotent — check state before mutating
5. Run `yarn generate` to register the worker
6. Test with `QUEUE_STRATEGY=local` in development

### Worker Contract

```typescript
export const metadata = { queue: 'my-queue', id: 'my-worker', concurrency: 5 }
export default async function handler(job) { /* ... */ }
```

## Running Workers

```bash
# Start a specific worker (production)
yarn mercato <module> worker <queue-name> --concurrency=5

# Development: local strategy auto-processes from .mercato/queue/
```

## Structure

```
packages/queue/src/
├── strategies/    # Local file-based, BullMQ implementations
├── worker/        # Worker runner infrastructure
└── __tests__/
```
