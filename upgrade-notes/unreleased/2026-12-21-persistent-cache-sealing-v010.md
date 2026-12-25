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

In write mode, an unavailable key, an unreadable record or an unscoped entry outside Core's fixed-prefix allowlist is a cache miss. Allowlisted unscoped prefixes (`domain_routing:*`, `sso:scim-admission:*`, `module-config:*`, `rbac:*`, `customer_rbac:*`, `org-scope:*`, `nav:sidebar:*`, `crud:cf-def-index:*`, `inbox_ops:rate_limit:*`, plus reserved prefixes shared with v0.11/official modules: `content:legal-documents:*`, `content:legal-document-domains:*`, `database_usage:*`, `query_index:cf-defs:*`, `query_index:cf-kinds:*`, `communication_channels:poll-lease:*`) stay in the legacy format so they keep their hits. On v0.10.x, global-scope users with `auth.tenantId === null` (for example superadmins switching tenants via scope parameters) write `nav:sidebar:*` and ambient `rbac:*` entries under the global namespace, so those entries remain unsealed even in `write` mode; tenant-scoped users are sealed. Watch both `reason=key_unavailable` and `reason=error` on `om.cache.sealing_issues` after the cutover: `seal` reports resolver outages as `error` while `open` reports them as `key_unavailable`. Sealed entries do not shrink under `CACHE_COMPRESSION`: expect about the plaintext JSON size per entry (~1.35× the legacy size uncompressed, ~7× the compressed legacy size) and raise Redis `maxmemory` before the cutover if it runs near its limit. Cache fills require an existing tenant key and never provision one. Expect a cold cache on cutover. During pattern-scoped structural purges (such as after `yarn generate`), sealed entries whose logical key cannot be established—due to unavailable keys (`key_unavailable`), sealer errors (`error`), or corrupted envelopes (`unreadable`)—are skipped and reported rather than blindly deleted across unrelated namespaces. Physical scope prefixes, key hashes, tag hashes, expiry and ciphertext size are still visible. Storage that requires continued protection during a binary rollback must use a supported sealed fleet or an in-process memory cache. Isolate a rollback fleet from the sealed namespace.

See the [persistent cache sealing specification](https://github.com/open-mercato/open-mercato/blob/00f47923afc2ecf2ec710643e018b942fad1730c/.ai/specs/2026-12-16-persistent-cache-value-sealing.md).
