---
title: Opt-in persistent cache record sealing on v0.9.x
summary: Adds explicit CACHE_PERSISTENCE_ENCRYPTION_MODE sealing for persistent cache backends without changing defaults on existing v0.9.x deployments.
since: 0.9.x
---

## Summary

Refs #10179. Backports persistent cache record sealing (from #12785 and #12929, matching #13413 on `release/v0.11.x` and #13647 on `release/v0.10.x`) to `release/v0.9.x` behind explicit opt-in configuration: `CACHE_PERSISTENCE_ENCRYPTION_MODE` (`off` by default, `read-only`, `write`).

In-memory caching (`CACHE_STRATEGY=memory`) is unchanged. Existing deployments keep default `off` behavior until opted in.

## Rollout Procedure

1. Upgrade all application, worker, and maintenance processes sharing a persistent cache store (`redis`, `sqlite`, or `jsonfile`) to a release that supports `CACHE_PERSISTENCE_ENCRYPTION_MODE`.
2. Verify `TENANT_DATA_ENCRYPTION` is enabled and KMS/derived tenant keys are reachable by every process.
3. Set `CACHE_PERSISTENCE_ENCRYPTION_MODE=read-only` across all processes so readers accept both sealed and legacy entries while still writing the legacy format.
4. Once all processes are upgraded and healthy, set `CACHE_PERSISTENCE_ENCRYPTION_MODE=write` across all processes. New tenant-scoped entries are sealed with a per-record HKDF-derived AES-256-GCM key (`v2:`) bound to the physical storage key; legacy entries are ignored on read.
5. Separately purge any pre-existing plaintext cache entries and old backups/snapshots from the persistent store.

## v0.9.x Notes

- `release/v0.9.x` `TenantDataEncryptionService` exposes `getDek()` only (no `getReadDeks()` multi-DEK history helper). Retire cached entries when rotating tenant DEKs.
- Unscoped entries remain unsealed in `write` mode only when their logical key matches Core's fixed-prefix allowlist (`domain_routing:*`, `sso:scim-admission:*`, `module-config:*`, `rbac:*`, `customer_rbac:*`, `org-scope:*`, `nav:sidebar:*`, `crud:cf-def-index:*`, `inbox_ops:rate_limit:*`). Note that `module-config:*` callers invoked without an ambient `runWithCacheTenant` (workers, CLI, global superadmins) also land in the global namespace and remain unsealed. Other unscoped writes and writes without an available key are skipped (fail-closed) and read back as cache misses.
- Both app bootstrap and bootstrap-free `yarn generate` structural invalidation resolve tenant DEKs directly from the configured KMS service with a 15-minute TTL cache — neither requires `DATABASE_URL` or opens an ORM connection.
- Post-generation structural cache invalidation (`yarn generate`) sweeps both sealed and legacy entries and deletes unreadable sealed entries so it succeeds even during key outages.
