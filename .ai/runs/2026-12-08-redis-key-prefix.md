# Execution plan — Global Redis key prefix (`REDIS_KEY_PREFIX`)

Source doc: `.ai/specs/2026-12-08-redis-key-prefix.md` (design-only spec PR #11925)

## Goal

Ship the optional `REDIS_KEY_PREFIX` so several environments or apps can share one Redis without their queues, cache, rate limits, collaboration state or maintenance state colliding. With the variable unset, every key name and every option passed to BullMQ stays exactly as it is today.

## Scope

- `@open-mercato/cache-provider-kit` (re-exported by `@open-mercato/cache/redisConnection` and `@open-mercato/shared/lib/redis/connection`): `getRedisKeyPrefix`, `prefixRedisKey`.
- `queue-provider-bullmq` + `@open-mercato/queue`: `getBullMQPrefix`, `bullMQOptions`, Queue/Worker/probe wiring, worker mismatch warning.
- `scheduler`: the four runtime `new Queue(...)` sites.
- `events`: shared-producer registry key includes the prefix.
- Cache: legacy Redis strategy prefixed; Redis-protocol providers default their namespace from the prefix.
- Rate limiter, documents collaboration sidecar, enterprise maintenance store.
- Guardrail test, docs, `.env.example` + template sync, `UPGRADE_NOTES.md`, AGENTS.md notes.

### Non-goals

- Non-Redis queue/cache backends (spec Q5 → a); automatic key migration (Q3 → a); automatic hash-tag braces (Q4 → a).
- No CLI migration command (AGENTS.md forbids one-off upgrade commands).

### Deviations from the spec (recorded decisions)

- **Helper location.** `getRedisUrl` actually lives in `@open-mercato/cache-provider-kit/redisConnection` (re-exported by `@open-mercato/cache/redisConnection`), so the helpers live there too; the legacy Redis cache strategy depends only on the kit.
- **`bullMQOptions` / `getBullMQPrefix` location.** `@open-mercato/queue` already depends on `queue-provider-bullmq`, so the BullMQ strategy cannot import from `@open-mercato/queue` without a cycle. The builders live in `@open-mercato/queue-provider-bullmq` and are re-exported from `@open-mercato/queue` (the import path the spec names).
- **Single PR, no inert phase.** All phases land together in this PR, so no deployment can see keys renamed between phases; `getRedisKeyPrefix()` reads `REDIS_KEY_PREFIX` from step 1.1 and the spec's separate activation step (12) is folded in.
- **Scheduler `cli.ts`.** Its only BullMQ use goes through `createQueue`, which is already prefixed by the strategy; no direct change needed.

## Implementation Plan

### Phase 1: Helper and queues

1. Add `getRedisKeyPrefix` / `prefixRedisKey` (validation, trailing-colon strip, memoized per env) with unit tests; re-export from cache and shared.
2. Add `getBullMQPrefix` / `bullMQOptions` in `queue-provider-bullmq`, re-export from `@open-mercato/queue`; wire Queue, Worker, probe, resource identity; events shared-producer key. Unit tests (unset snapshot, set prefix in every constructor, braces verbatim).
3. Scheduler: the four runtime `Queue` construction sites use `bullMQOptions`. Unit test.
4. Guardrail test `packages/core/src/__tests__/redis-key-prefix-gate.test.ts`.
5. Two-prefix Redis-gated test (`QUEUE_TEST_REDIS_URL`): generic queue, event-bus queue and scheduler-execution queue isolation.

### Phase 2: Cache, rate limiting, maintenance, collaboration

6. Legacy Redis cache strategy prefixed roots; Redis-protocol namespace defaults from the prefix. Unit tests.
7. Rate limiter key prefix. Unit test.
8. Maintenance store keys + SCAN pattern. Unit test.
9. Documents collaboration prefix composition and production relaxation. Unit tests.

### Phase 3: Operability and docs

10. Worker startup mismatch warning. Unit test.
11. Docs, `.env.example` + template sync, `UPGRADE_NOTES.md`, cache/queue AGENTS.md notes.

## Review fixes

- `om-auto-review-pr` pass (independent reviewer) found 1 major + 3 minor + 3 nits; all fixed in 62708fab94: prefix-scoped `mercato init --reinstall` reset (was `FLUSHALL` across a shared Redis), stricter prefix validation (balanced hash tag, reserved roots `bull`/`cache`/`tag`/`rl`), `delayed` included in the backlog warning, maintenance store honours the passed `env`, empty `RATE_LIMIT_KEY_PREFIX` handling, tighter gate test.

## Risks

- Mixed prefixes across processes strand jobs — mitigated by the runbook and the worker mismatch warning.
- No local Redis in the authoring environment; the two-prefix live test runs in CI where `QUEUE_TEST_REDIS_URL` is supplied.

## Progress

PR: #11933

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Helper and queues

- [x] 1.1 Redis key prefix helpers — 6f4fdb1d67
- [x] 1.2 BullMQ prefix builder and strategy wiring — ea0150e797
- [x] 1.3 Scheduler BullMQ sites — bc513cee03
- [x] 1.4 bullmq import guardrail test — 2413334ecd
- [x] 1.5 Two-prefix Redis isolation test — fc7659fd49

### Phase 2: Cache, rate limiting, maintenance, collaboration

- [x] 2.1 Cache prefix and namespace default — c38b37128c
- [x] 2.2 Rate limiter prefix — 32deca824c
- [x] 2.3 Maintenance store prefix — 3045ee542d
- [x] 2.4 Documents collaboration prefix — 3bc4fa04e6

### Phase 3: Operability and docs

- [x] 3.1 Worker prefix mismatch warning — 7705fb5dfc
- [x] 3.2 Docs, env example, upgrade notes — 2a22674d81
