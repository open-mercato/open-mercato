# @open-mercato/enterprise-rate-limit-kit

Commercial shared runtime kit for the official Open Mercato Enterprise distributed rate-limit providers.

## Subpaths

- **`.` (root, zero `ioredis`):** Dual-flag fail-closed Enterprise activation gate (`OM_ENABLE_ENTERPRISE_MODULES=true` + `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true`), canonical single-key deterministic Lua scripts (`KEYS[1]`, relative `PTTL`/`PEXPIRE`, zero `TIME`) and SHA-1 digests, short-lived cloud credential caching, strict TLS Zod helpers, and secret redaction.
- **`./resp` (optional `ioredis` peer):** Managed standalone `Redis` and `Cluster` client lifecycle with zero-resend mutation safety (`autoResendUnfulfilledCommands: false`, `maxRetriesPerRequest: 0`, `enableOfflineQueue: false` on both `ClusterOptions` and `redisOptions`, `scaleReads: 'master'`), proactive per-connection and per-shard `AUTH` refresh, and `EVALSHA` → one-shot `NOSCRIPT` → `EVAL` execution.

See [`LICENSE.md`](LICENSE.md) for commercial licensing terms.
