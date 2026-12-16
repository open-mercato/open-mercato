---
pr: 11933
---

## Optional global Redis key prefix `REDIS_KEY_PREFIX` (#11933)

No database migration. Nothing changes until you set the variable: with it unset, every Redis key name and every option passed to BullMQ stays the same.

- New optional `REDIS_KEY_PREFIX` namespaces BullMQ queues and workers (event bus and search indexing included), the scheduler, the legacy Redis cache strategy, rate limiting, documents collaboration and the enterprise maintenance store: `<prefix>:<existing key>`. Use it when several environments or apps share one Redis.
- Redis-protocol cache providers keep their `om:{<CACHE_PROVIDER_NAMESPACE>}` layout; `CACHE_PROVIDER_NAMESPACE` now defaults from the prefix when unset.
- `DOCUMENTS_COLLAB_REDIS_PREFIX` is no longer required in production when `REDIS_KEY_PREFIX` is set.
- **Behaviour change (prefix set only).** `mercato init --reinstall` deletes only direct `<prefix>:<root>:<leaf>` keys under known single-segment subsystem roots. Deeper keys may belong to nested deployments and require manual ownership checks before cleanup. Without a prefix it still flushes the whole Redis database.
- New exports: `getRedisKeyPrefix` / `prefixRedisKey` (`@open-mercato/cache/redisConnection`, `@open-mercato/shared/lib/redis/connection`, `@open-mercato/shared/lib/redis/keyPrefix`) and `bullMQOptions` / `getBullMQPrefix` (`@open-mercato/queue`). Custom code constructing BullMQ `Queue`/`Worker` objects should wrap its options in `bullMQOptions(...)`.

**Action when turning it on for an existing deployment:** keys are renamed, so drain the queues first and set the variable on every process (web, workers, scheduler, collaboration sidecar, CLI). Do not delete unprefixed keys while another unprefixed environment still uses the same Redis. Runbook: [shared Redis deployment](../../apps/docs/docs/deployment/shared-redis.mdx).
