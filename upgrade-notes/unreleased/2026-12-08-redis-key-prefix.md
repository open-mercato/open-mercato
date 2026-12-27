---
pr: 11933
---

## Optional global Redis key prefix `REDIS_KEY_PREFIX` (#11933)

No database migration. Nothing changes until you set the variable: with it unset, every Redis key name and every option passed to BullMQ stays the same.

- New optional `REDIS_KEY_PREFIX` namespaces BullMQ queues and workers (event bus and search indexing included), the scheduler, the legacy Redis cache strategy, rate limiting, documents collaboration and the enterprise maintenance store: `<prefix>:<existing key>`. Use it when several environments or apps share one Redis.
- Redis-protocol cache providers keep their `om:{<CACHE_PROVIDER_NAMESPACE>}` layout; `CACHE_PROVIDER_NAMESPACE` now defaults from the prefix when unset.
- `DOCUMENTS_COLLAB_REDIS_PREFIX` is no longer required in production when `REDIS_KEY_PREFIX` is set.
- **Behaviour change (prefix set only).** `mercato init --reinstall` deletes every key under this deployment's subsystem roots (`<prefix>:bull:*`, `cache:*`, `tag:*`, the rate-limit root, the documents collaboration root and `om:maintenance:*`) instead of running `FLUSHALL`. Other keys under `<prefix>:` are left alone. Without a prefix it still flushes the whole Redis database.
- No segment of `REDIS_KEY_PREFIX` may be `bull`, `cache`, `tag` or `rl` (for example `om-stg:bull` is rejected), so a nested deployment never overlaps its parent's subsystem keys.
- New exports: `getRedisKeyPrefix` / `prefixRedisKey` (`@open-mercato/cache/redisConnection`, `@open-mercato/shared/lib/redis/connection`, `@open-mercato/shared/lib/redis/keyPrefix`) and `bullMQOptions` / `getBullMQPrefix` (`@open-mercato/queue`). Custom code constructing BullMQ `Queue`/`Worker` objects should wrap its options in `bullMQOptions(...)`.

**Action when turning it on for an existing deployment:** keys are renamed, so drain the queues first and set the variable on every process (web, workers, scheduler, collaboration sidecar, CLI). Do not delete unprefixed keys while another unprefixed environment still uses the same Redis. Runbook: [shared Redis deployment](../../apps/docs/docs/deployment/shared-redis.mdx).
