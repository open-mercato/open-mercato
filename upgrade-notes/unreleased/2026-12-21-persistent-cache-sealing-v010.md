---
issue: 10179
---

## Persistent cache sealing (#10179)

Persistent Redis, SQLite and JSON-file caches can now seal tenant cache values and logical keys before storage (adapted from PR #13413 / #12785 / #12929 for `release/v0.10.x`). In-process memory caches keep their existing behavior.

On v0.10 the default remains `off` for all installations. Persistent cache entries can contain plaintext until the rollout is complete. Use in-process memory caching if a shared store cannot yet be protected. For Compose deployments, pass the mode explicitly to each service that accesses the store.

### Rollout

1. Upgrade every application, worker and maintenance process using the store. Set `CACHE_PERSISTENCE_ENCRYPTION_MODE=read-only` for compatible reads during preparation. This mode still writes the legacy format.
2. Confirm tenant data encryption is enabled and each active tenant has an existing usable data key. Stop all legacy writers before setting `CACHE_PERSISTENCE_ENCRYPTION_MODE=write` for all processes using the store. Verify cache reads and structural invalidation with the new setting.
3. Switch to a fresh cache namespace or purge legacy cache records using the backend's cache-only operations. Include lookup metadata, entries without a TTL, replicas and persisted files. Handle existing snapshots and backups under your retention policy. The mode switch does not remove plaintext left by previous versions.

In write mode, an unavailable key, an unreadable record or an unscoped entry outside Core's non-personal allowlist is a cache miss. Allowlisted unscoped entries (domain routing, SCIM admission, ACL, module configuration, legal-document routing, rate limits and leases; every pattern has a fixed prefix) stay in the legacy format so they keep their hits. Watch `om.cache.sealing_issues` after the cutover; a rising `key_unavailable` count means fills are being skipped. Sealed entries do not shrink under `CACHE_COMPRESSION`: expect about the plaintext JSON size per entry (~1.35× the legacy size uncompressed, ~7× the compressed legacy size) and raise Redis `maxmemory` before the cutover if it runs near its limit. Cache fills require an existing tenant key and never provision one. Expect a cold cache on cutover. The structural purge after `yarn generate` deletes sealed entries it cannot open (for example while keys are unavailable) instead of failing. Physical scope prefixes, key hashes, tag hashes, expiry and ciphertext size are still visible. Storage that requires continued protection during a binary rollback must use a supported sealed fleet or an in-process memory cache. Isolate a rollback fleet from the sealed namespace.

See the [persistent cache sealing specification](https://github.com/open-mercato/open-mercato/blob/00f47923afc2ecf2ec710643e018b942fad1730c/.ai/specs/2026-12-16-persistent-cache-value-sealing.md).
