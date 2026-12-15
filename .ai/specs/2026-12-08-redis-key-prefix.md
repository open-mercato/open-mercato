# Global Redis Key Prefix (`REDIS_KEY_PREFIX`)

> Status: **Draft** (2026-12-08) · Scope: OSS · Owner packages: `@open-mercato/cache` (helper), `@open-mercato/queue`, `queue-provider-bullmq`, `scheduler`, `shared` (rate limit), `documents`, `enterprise` (maintenance store)

## 📝 TLDR

Environments that share one Redis database (dev, staging and preview apps, or several Open Mercato apps on one ElastiCache cluster) collide today. Queue workers in one environment take jobs meant for another environment, which then write to the *wrong* PostgreSQL database. Cache entries, rate-limit counters and maintenance state are shared too. **Proposed (future behavior):** an optional `REDIS_KEY_PREFIX` namespaces every Redis key the framework writes: cache, BullMQ queues and workers (so the event bus and search indexing too), scheduler, rate limiting, document collaboration and the maintenance store. Existing per-feature prefixes nest under it. With the variable unset, every key name stays exactly as it is today.

## 📝 Overview

- **Who:** any deployment where more than one environment or app talks to the same Redis database. The first request comes from an AWS ECS deployment sharing ElastiCache.
- **Today:** per-environment isolation only works with separate Redis instances or DB indexes (`redis://…/2`). Cluster mode and ElastiCache Serverless support only DB 0.
- **After:** one variable per environment, e.g. `REDIS_KEY_PREFIX=om-staging`.
- **Non-goals:** queue backends other than Redis (SQS, Pub/Sub, RabbitMQ, Azure Storage); cache providers other than Redis (Memcached, SQLite, JSON file, Ignite, Infinispan). Those already isolate by their own config (Q5 → a). Also out: moving existing keys automatically (Q3 → a); adding hash-tag braces automatically (Q4 → a).

## 📝 Problem Statement

Redis key producers on `main` (`b52ceaba6d`):

| Subsystem | Where keys are built | Today |
|---|---|---|
| Cache: Redis-protocol providers (`cache-provider-redis`, `-valkey`, `-keydb`, `-aws-elasticache`, …) | `packages/cache-redis-protocol/src/layout.ts:31-35` | `om:{<CACHE_PROVIDER_NAMESPACE>}:v:…` / `…:t:…`. **Already isolated per deployment**: the namespace is required (`packages/cache/src/provider.ts:318-325`). The cache service adds `tenant:<id>:…` (`packages/cache/src/service.ts:77-85`) inside it. |
| Cache: legacy Redis strategy (`cache-provider-redis-legacy`) | `packages/cache-provider-redis-legacy/src/index.ts:226-227` | `cache:…` / `tag:…`, **no namespace**. `clear()` scans `cache:*` (`:513-517`), so one environment's clear deletes every other environment's cache entries. |
| Queues (generic BullMQ strategy; also used by the event bus `packages/events/src/bus.ts:428-445` and search `packages/search/src/queue/vector-indexing.ts`) | `packages/queue-provider-bullmq/src/strategy.ts` (Queue/Worker), `probe.ts:46` | BullMQ default `bull:<queue>:…` |
| Scheduler | `packages/scheduler/src/modules/scheduler/services/bullmqSchedulerService.ts:82`, `lib/bullmqNextRun.ts:80`, `api/jobs/[id]/executions/route.ts:76`, `api/queue-jobs/[jobId]/route.ts:93`, `cli.ts` | `bull:scheduler-execution:…` |
| Rate limiting | `packages/shared/src/lib/ratelimit/config.ts:32` | `RATE_LIMIT_KEY_PREFIX` (default `rl`) |
| Documents collaboration (sidecar) | `packages/documents/server/documents-collab-server.ts:127-135` | `DOCUMENTS_COLLAB_REDIS_PREFIX`, required in production |
| Maintenance store (enterprise) | `packages/enterprise/src/modules/maintenance/lib/store/redis.ts:4-5` | `om:maintenance:state`, `om:maintenance:proc:*` |

Impact of a collision:
- **Queues:** a staging worker consumes a production job and runs it against the *staging* database, or the other way round. Silent data loss or data leaking across environments.
- **Cache:** tag invalidation in one environment wipes the other's cache, and cache reads can serve the other environment's data. Tenant IDs are UUIDs, so this is only a real risk when environments are restored from the same backup, which is a common staging practice.
- **Rate limits** are shared across environments.
- **Maintenance:** one environment's maintenance mode can block another.

## 📝 Proposed Solution

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `REDIS_KEY_PREFIX` | unset | Namespace for every framework Redis key. Validated against `^[A-Za-z0-9{][A-Za-z0-9._:{}-]{0,62}[A-Za-z0-9}]$` (curly braces allowed for Redis Cluster hash tags). One trailing `:` is stripped. An invalid value fails startup with an `[internal]` config error. |

The final key shape is `<REDIS_KEY_PREFIX>:<existing key>`. The value is used **exactly as given** (Q4 → a). Cluster users write `REDIS_KEY_PREFIX={om-prod}` themselves; the docs explain why (BullMQ's multi-key Lua scripts need every key of a queue in one hash slot).

### Single source of truth

New helpers in `@open-mercato/cache/redisConnection` (the lowest package that already owns `getRedisUrl`), re-exported from `@open-mercato/shared/lib/redis/connection` next to the existing re-exports:

```ts
getRedisKeyPrefix(env?: NodeJS.ProcessEnv): string | null    // validated, normalized, memoized per env object
prefixRedisKey(key: string, env?: NodeJS.ProcessEnv): string // `${prefix}:${key}` or key unchanged
```

In `@open-mercato/queue` (`factory.ts`, next to `getQueueRedisConnectionOptions`):

```ts
getBullMQPrefix(env?: NodeJS.ProcessEnv): string | undefined // `${prefix}:bull` or undefined (BullMQ default)
```

`undefined` rather than `'bull'` when unset, so that the options passed to BullMQ stay identical to today's.

### Per subsystem (Q1 → all)

| Subsystem | Change | Key when `REDIS_KEY_PREFIX=om-stg` |
|---|---|---|
| BullMQ strategy (Queue, Worker, QueueEvents, probe) | pass `prefix: getBullMQPrefix()` | `om-stg:bull:<queue>:…` |
| Event bus, search indexing | none: both go through `createQueue` → BullMQ strategy | same as above |
| Scheduler (4 runtime sites + CLI) | pass `prefix: getBullMQPrefix()` | `om-stg:bull:scheduler-execution:…` |
| Cache: Redis-protocol providers | Layout unchanged. They already have a required deployment namespace. **Additive:** when `CACHE_PROVIDER_NAMESPACE` is unset and `REDIS_KEY_PREFIX` is set, the namespace defaults to the prefix with `{}` removed and `:` replaced by `.`; if that fails the namespace pattern, the existing `missing_namespace` error is raised. An explicitly set `CACHE_PROVIDER_NAMESPACE` always wins. | `om:{om-stg}:v:…` |
| Cache: legacy Redis strategy | `keyPrefix` / `tagPrefix` become `prefixRedisKey('cache:')` / `prefixRedisKey('tag:')`. `clear()` and pattern scans use the prefixed root. | `om-stg:cache:…` |
| Rate limiting | `keyPrefix = prefixRedisKey(RATE_LIMIT_KEY_PREFIX ?? 'rl')` (Q2 → a) | `om-stg:rl:login:…` |
| Documents collaboration | `DOCUMENTS_COLLAB_REDIS_PREFIX` is validated against its existing pattern (`documents-collab-server.ts:129`) **before** composition; the composed value is `prefixRedisKey(validated)` and is not re-validated, so a braced global prefix (`{om-prod}`) is allowed. **Additive relaxation:** in production, when `REDIS_KEY_PREFIX` is set, `DOCUMENTS_COLLAB_REDIS_PREFIX` is no longer required and defaults to the legacy `open-mercato:documents:collab` | `om-stg:open-mercato:documents:collab:…` |
| Maintenance store | wrap both key constants via `prefixRedisKey` | `om-stg:om:maintenance:state` |

**Guardrail:** construction goes through one builder, `bullMQOptions(base)` in `@open-mercato/queue`, which returns `{ ...base, prefix: getBullMQPrefix() }` when a prefix is set and leaves `base` unchanged otherwise. A repository test in `packages/core/src/__tests__/redis-key-prefix-gate.test.ts` fails when a non-test source file imports `bullmq`, either statically (`from 'bullmq'`) or dynamically (`import('bullmq')`), but does not import `bullMQOptions`. The check works per file, not by regex on constructor names. It therefore catches aliased constructors (`new BullQueueClass(` at `queue-provider-bullmq/src/strategy.ts:461`) and does not flag `worker_threads` `new Worker(` (`documents/src/modules/documents/lib/docxRenderer.ts`).

### Activation is the last step

Until the final implementation step, `getRedisKeyPrefix()` **returns `null` unconditionally**: consumers are wired to it, but nothing reads the variable. The last step of the plan flips it to read the environment, together with the docs and `.env.example` line. This way no deployment can set the variable and then have its keys renamed again by a later phase (for example, maintenance state silently disappearing when the maintenance store gets wired). All phases can merge independently; the feature turns on all at once.

### Turning it on for an existing deployment (Q3 → a)

There is no key migration tool, because project rules forbid one-off upgrade CLI commands. Runbook for `UPGRADE_NOTES.md` and the docs:

1. Stop new work from being queued: enable maintenance mode, or stop the web app.
2. Let the workers drain the queues. `mercato queue status <queueName>` should show 0 waiting or active jobs for each queue (events, scheduler-execution, vector indexing, module queues).
3. Set `REDIS_KEY_PREFIX` on **every** process: web, workers, scheduler, collaboration sidecar and CLI.
4. Restart. The cache starts cold, which is safe. Rate-limit counters reset, which is acceptable.
5. The scheduler re-registers repeatable jobs under the new prefix through the existing `BullMQSchedulerService.syncAll()` (`bullmqSchedulerService.ts:284`). Phase 3 verifies that it runs on scheduler startup, or documents running the scheduler CLI sync once.
6. **Old keys.** Unprefixed keys (`bull:<queue>:*`, legacy `cache:*`, `om:maintenance:*`, `rl:*`) can belong to *any* environment that has not moved to a prefix yet, because they all share the same names. The runbook therefore says: **do not delete unprefixed keys while any other unprefixed environment uses this Redis.** Once every environment has its own prefix, the leftover keys may be removed by named queue (`bull:events:*`, `bull:scheduler-execution:*`, …), never with a blanket `bull:*`. On Redis Cluster, `SCAN` must be run on every master node. Leaving the old keys in place is safe; they just take up memory.

**Mixed prefixes across processes** (step 3 missed on one process) is the main way this goes wrong. When a prefix is set, workers check at startup whether the *unprefixed* `bull:<queue>:wait` / `:prioritized` keys hold jobs, and log a `warn` if they do. The check runs one way only: a worker without a prefix cannot know which prefix to look for, so the runbook (set it on every process) is the main safeguard. The check is informational and never blocks startup.

### Alternatives considered

| Option | Why not |
|---|---|
| One Redis DB index per environment | Not available on Redis Cluster or ElastiCache Serverless; only 16 indexes by default. Still documented as an option for single-node setups. |
| A per-subsystem variable each (`QUEUE_KEY_PREFIX`, `CACHE_KEY_PREFIX`, …) | Five places to forget. The global variable can still nest per-feature ones (rate limiting and collaboration keep theirs). |
| Backend-neutral `OM_KEY_PREFIX` covering Memcached and SQLite | Q5 → a. Those backends isolate per instance or file. Can be added later as an alias without breaking anything. |

## 📝 Architecture

```mermaid
flowchart LR
  ENV[REDIS_KEY_PREFIX] --> H["getRedisKeyPrefix / prefixRedisKey<br/>@open-mercato/cache (new)"]
  H --> Q["getBullMQPrefix<br/>@open-mercato/queue (new)"]
  Q --> BS[BullMQ strategy] --> EB[Event bus] & SI[Search indexing]
  Q --> SCH[Scheduler]
  H --> C[Cache service]
  H --> RL[Rate limiter]
  H --> DC[Documents collab sidecar]
  H --> MS[Maintenance store]
```

All consumers read from one helper. No subsystem parses the environment variable itself. Modules stay decoupled: each package already depends on `@open-mercato/cache` or `@open-mercato/shared`, so no new package dependency is added.

## 📝 Data Model

No database changes. Redis key names change **only** when the variable is set.

## 📝 API Contracts

| Surface | Change | Class |
|---|---|---|
| Env var `REDIS_KEY_PREFIX` | new | ADDITIVE |
| `DOCUMENTS_COLLAB_REDIS_PREFIX` production requirement | relaxed when `REDIS_KEY_PREFIX` is set | ADDITIVE (fewer errors, same keys when set) |
| Import paths `@open-mercato/cache/redisConnection` (`getRedisKeyPrefix`, `prefixRedisKey`), `@open-mercato/shared/lib/redis/connection` (re-export), `@open-mercato/queue` (`getBullMQPrefix`) | new exports | ADDITIVE |
| Redis key names with the variable unset | unchanged | — |
| HTTP, events, ACL, DB | none | — |

## 📝 Edge Cases & Failure Scenarios

| Scenario | Behavior |
|---|---|
| Variable unset | Identical keys and options to today. Asserted by a snapshot unit test of the BullMQ options and of cache, rate-limit and maintenance keys. |
| Prefix set on web but not on workers | Jobs pile up unprocessed under the new prefix. Workers log the mismatch `warn` described above. The runbook tells operators to set it everywhere. |
| Cluster mode without braces | BullMQ raises `CROSSSLOT` on the first queue operation. The docs and the startup `warn` tell the operator to use `{…}`. The cache and rate limiter work either way. |
| Value with spaces or illegal characters, or longer than 64 | Startup fails with an `[internal]` config error naming the variable (never the Redis URL). |
| Two apps sharing Redis with the same prefix | Same as today. The docs say prefixes must be unique per deployment, as is already documented for `DOCUMENTS_COLLAB_REDIS_PREFIX`. |
| Cache "clear all" / tag scans | Redis-protocol providers already scan only their `om:{ns}:` root. The legacy strategy scans `<prefix>:cache:*` once the prefix is set. With the prefix unset, the legacy strategy behaves exactly as today (it still clears every unprefixed `cache:*` key), which the docs call out. |
| `CACHE_PROVIDER_NAMESPACE` already set | Unchanged; the explicit value wins. The global prefix does not double-namespace Redis-protocol keys. |
| Queue dashboards or tools reading `bull:*` | Must be pointed at the `<prefix>:bull` prefix. Documented. |

## 📝 Risks & Impact Review

| Risk | Severity | Area | Mitigation | Residual |
|---|---|---|---|---|
| Queued jobs stranded when the prefix is turned on | High | Queues, scheduler | Drain-then-switch runbook; startup mismatch warning | Operator error if the runbook is skipped |
| A future Redis feature forgets the helper | Medium | All | Per-file `bullmq` import gate; AGENTS.md note in `cache` and `queue` | Raw `ioredis` keys outside BullMQ (review-time only) |
| Keys renamed again between phases | High if it occurred | Maintenance, cache, rate limit | Activation is the last step; the variable is inert before it | None |
| Old-key cleanup deletes another environment's queues | High | Shared Redis | Runbook forbids deleting unprefixed keys while any unprefixed environment remains; deletion only by named queue | Operator error |
| Rate-limit counters reset when the prefix is switched | Low | Auth endpoints | One-off on switch; documented | Brief window of fresh budgets |
| Behavior changes while unset | High if it occurs | All | `undefined` (not `'bull'`) passed to BullMQ; snapshot tests | None |

**Rollback:** unset the variable on every process and restart. Jobs queued under the prefix stay there until it is set again. The runbook asks operators to drain first.

## 📋 Phasing

The variable has no effect until step 12 (see *Activation is the last step*), so each phase merges safely on its own.

1. **Phase 1: Helper and queues.** Helpers, validation, `bullMQOptions`, BullMQ strategy and probe, scheduler, guardrail test.
2. **Phase 2: Cache, rate limiting, maintenance store, documents collaboration.**
3. **Phase 3: Operability and activation.** Mismatch warning, docs and runbook, `.env.example` and template sync, `UPGRADE_NOTES.md`, activation.

## 📋 Implementation Plan

### Phase 1
1. Add `getRedisKeyPrefix` / `prefixRedisKey` to `packages/cache/src/redisConnection.ts` and re-export them from `packages/shared/src/lib/redis/connection.ts`. Unit tests: unset, trailing colon, braces, invalid characters, length.
2. Add `getBullMQPrefix` to `packages/queue/src/factory.ts` and pass it in `queue-provider-bullmq` (`strategy.ts`: Queue, Worker, QueueEvents; `probe.ts`). Unit test: the unset options snapshot is unchanged; the set prefix lands in every constructor.
3. Scheduler: the 4 runtime sites plus `cli.ts` use `getBullMQPrefix()`. Unit test on `bullmqSchedulerService`.
4. Guardrail test in `packages/core/src/__tests__/redis-key-prefix-gate.test.ts`.
5. Integration tests (`.ai/qa`, async queue strategy, env-gated on `REDIS_URL` like the existing queue tests; while activation is off, the tests set the prefix through an injected `env` object): with two prefixes `itest-a` and `itest-b` on one Redis, (a) a generic queue job enqueued under `itest-a` is processed only by the `itest-a` worker; (b) a persistent event emitted through the event bus under `itest-a` reaches only the `itest-a` subscriber worker; (c) a scheduler schedule registered under `itest-a` appears only under `itest-a:bull:scheduler-execution`. Prefixed keys are deleted in teardown. Redis Cluster `CROSSSLOT` behavior is covered by docs plus a unit test that asserts a braced prefix is passed through verbatim (CI has no cluster).

### Phase 2
6. Cache: legacy Redis strategy key and tag roots plus `clear()`. Redis-protocol providers: namespace defaults from the prefix (`resolveNamespace`, `packages/cache/src/provider.ts:318`). Unit tests: legacy keys prefixed, `clear()` scan pattern prefixed, explicit namespace wins, derived namespace sanitized, memory provider unchanged.
7. Rate limiter key prefix, with a unit test.
8. Maintenance store keys, plus the SCAN pattern. Unit test with a fake client.
9. Documents collaboration prefix and the production-requirement relaxation. Unit tests for the four combinations of {global set or unset} × {collab var set or unset} in production.

### Phase 3
10. Worker startup mismatch warning, with a unit test using a fake Redis.
11. Docs: `apps/docs/docs/deployment/` section "Sharing Redis between environments" (runbook, cluster braces, queue dashboards). Add a commented `REDIS_KEY_PREFIX=` to `apps/mercato/.env.example`, then `yarn template:sync:fix`. Add an `UPGRADE_NOTES.md` entry. Add notes to the `cache` and `queue` AGENTS.md files.
12. **Activation:** `getRedisKeyPrefix()` starts reading `REDIS_KEY_PREFIX`. This ships in the same PR as step 11, after steps 1–10 have merged.

## Final Compliance Report — 2026-12-08

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root AGENTS.md | Cache always via DI, never raw Redis | Compliant | Prefix applied inside the cache service, not at call sites |
| root AGENTS.md | Queue via worker contract, no custom queues | Compliant | Prefix flows through the existing BullMQ strategy |
| root AGENTS.md | Never add one-off upgrade commands to the CLI | Compliant | Runbook instead of a migration command |
| root AGENTS.md | Env vars mirrored into the create-app template | Compliant | Step 11 |
| root AGENTS.md | Integration tests ship with the feature, self-contained | Compliant | Step 5; unique prefixes, teardown deletes keys |
| root AGENTS.md | No cross-module ORM / keep modules independent | Compliant | Helper in the lowest shared package; no new dependencies |
| `BACKWARD_COMPATIBILITY.md` | Contract surfaces additive | Compliant | See API Contracts; unset means identical keys |
| `packages/cache/AGENTS.md`, `packages/queue/AGENTS.md` | Package-local rules | To confirm in Phase 1 | Add the prefix note to both guides |

## Changelog

- 2026-12-08: Review fixes: cache section corrected (Redis-protocol providers already namespaced via `CACHE_PROVIDER_NAMESPACE`; legacy strategy prefixed); activation moved to the last step; per-file `bullmq` import gate; safe old-key cleanup; collaboration validation before composition; event bus and scheduler integration tests.
- 2026-12-08: Initial spec. Open questions resolved: all Redis subsystems in scope; global prefix wraps per-feature prefixes; drain-then-switch runbook; value used verbatim (cluster braces documented); Redis-protocol backends only.
