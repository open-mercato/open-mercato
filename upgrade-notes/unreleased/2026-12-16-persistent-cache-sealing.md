# Persistent cache sealing

Persistent Redis, SQLite, JSON-file and registered provider caches can now seal tenant cache values and logical keys before storage. In-process memory caches keep their existing behavior.

1. Upgrade every application, worker and maintenance process using the store. Set `CACHE_PERSISTENCE_ENCRYPTION_MODE=read-only` for compatible reads during preparation. This mode still writes the legacy format.
2. Confirm tenant data encryption is enabled and each active tenant has an existing usable data key. Stop all legacy writers before setting `CACHE_PERSISTENCE_ENCRYPTION_MODE=write` for all processes using the store. Verify cache reads and structural invalidation with the new setting.
3. Switch to a fresh cache namespace or purge legacy cache records using the backend's cache-only operations. Include lookup metadata, entries without a TTL, replicas and persisted files. Handle existing snapshots and backups under your retention policy. The mode switch does not remove plaintext left by previous versions.

In write mode, an unscoped entry, unavailable key or unreadable record is a cache miss. Cache fills require an existing tenant key and never provision one. Expect a cold cache on cutover. Physical scope prefixes, key hashes, tag hashes, expiry and ciphertext size are still visible. Storage that requires continued protection during a binary rollback must use a supported sealed fleet or an in-process memory cache. Isolate a rollback fleet from the sealed namespace.

See the [persistent cache sealing specification](../../.ai/specs/2026-12-16-persistent-cache-value-sealing.md).
