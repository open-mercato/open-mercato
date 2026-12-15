# Execution Plan: Optimize `auth sync-role-acls` startup performance (#12435)

Issue: #12435
Branch: `fix/auth-sync-role-acls-perf`
Engine: `om-auto-create-pr` (steps: 6, --loop: no)

## Goal

Eliminate the unconditional `O(T)` startup cost of `yarn mercato auth sync-role-acls` on steady-state container boots via `--if-changed` fingerprinting, and accelerate multi-tenant sync runs via precomputed feature maps, reduced per-tenant logging, conditional cache invalidation, and bounded concurrent `em.fork()` execution.

## Scope

- **`packages/core/src/modules/auth/lib/setup-app.ts`**: Add `mergeDefaultRoleFeatures()`, return `Promise<boolean>` (modified) from `ensureRoleAclFor()`, `ensureDefaultRoleAcls()`, and `ensureCustomRoleAcls()`, fix unconditional flush on unchanged `superadmin` ACL rows, accept optional precomputed features, and demote per-tenant `Seeded default role features` and `Seeded custom role ACLs` logs to `debug`.
- **`packages/core/src/modules/customer_accounts/lib/customerRoleAcls.ts`**: Accept optional precomputed `defaultCustomerRoleFeatures` map and skip `em.flush()` when no rows changed.
- **`packages/core/src/modules/auth/lib/moduleRoleFeatureLedger.ts`**: Demote per-tenant `Recorded modules already in use without granting` log to `debug` and emit a concise `info` summary after processing all tenants.
- **`packages/core/src/modules/auth/lib/roleAclSyncFingerprint.ts`**: Add deterministic canonical SHA-256 fingerprint builder over sorted module IDs, sorted `defaultRoleFeatures`, sorted `defaultCustomerRoleFeatures`, and `includeSuperadminRole`, plus optional DI-backed global `module_configs` state store helpers.
- **`packages/core/src/modules/auth/cli.ts`**: Add `--if-changed` and `--concurrency <n>` (default `8`, clamped `1..16`, `1` with `--tenant`), run tenants in a bounded worker pool with isolated `em.fork()` per tenant, precompute staff/customer feature maps once before the loop, call `invalidateSyncedRoleAclCaches()` only when staff, custom, or portal ACL rows changed, and persist the global fingerprint only after a zero-failure full sync.
- **`docker/scripts/init-or-migrate.sh` & `packages/create-app/template/docker/scripts/init-or-migrate.sh`**: Default `SYNC_ROLE_ACLS_COMMAND` to `yarn mercato auth sync-role-acls --if-changed`.
- **Docs & tests**: Update `docker/tests/storage-init-smoke.mjs`, `scripts/__tests__/init-or-migrate.test.mjs`, `packages/core/src/modules/auth/README.md`, `apps/docs/docs/cli/auth-sync-role-acls.mdx`, unit tests, and `packages/core/src/modules/auth/__integration__/TC-AUTH-033.spec.ts`.

### Non-goals

- Changing additive, idempotent ACL merge semantics or weakening manual recovery (`yarn mercato auth sync-role-acls [--tenant <id>]` without `--if-changed` remains unconditional).
- Changing `encryption-preflight.mjs`.
- Adding a new database migration (reuses existing global `module_configs` storage via DI `moduleConfigService`).

## Implementation Plan

### Phase 1: Precomputed role-feature merging, change tracking, and log demotion

- `1.1`: Add `mergeDefaultRoleFeatures()`, return `boolean` from `ensureRoleAclFor()` / `ensureDefaultRoleAcls()` / `ensureCustomRoleAcls()`, fix unchanged `superadmin` flush, accept optional precomputed features, and demote per-tenant seed logs to `debug` in `setup-app.ts`.
- `1.2`: Accept optional precomputed customer features and guard `em.flush()` in `customerRoleAcls.ts`; demote per-tenant baselined-modules log to `debug` and add concise summary log in `moduleRoleFeatureLedger.ts`.

### Phase 2: Fingerprint persistence, bounded concurrency, and conditional cache invalidation

- `2.1`: Add canonical SHA-256 fingerprint and global config store helpers in `roleAclSyncFingerprint.ts`.
- `2.2`: Wire `--if-changed`, `--concurrency <n>`, worker pool with `em.fork()`, precomputed maps, and conditional `invalidateSyncedRoleAclCaches()` into `sync-role-acls` in `cli.ts`.

### Phase 3: Container boot scripts, docs, and test coverage

- `3.1`: Update `docker/scripts/init-or-migrate.sh`, `packages/create-app/template/docker/scripts/init-or-migrate.sh`, `docker/tests/storage-init-smoke.mjs`, `scripts/__tests__/init-or-migrate.test.mjs`, and CLI docs.
- `3.2`: Add unit tests for fingerprint computation, `--if-changed`, no-op cache invalidation skip, `--concurrency` isolation, and integration cases in `TC-AUTH-033.spec.ts`.

## Risks

- **Cache staleness on fingerprint read**: Mitigated by invalidating the single `auth.role_acl_sync_fingerprint` cache key before reading from `moduleConfigService` so PostgreSQL is authoritative.
- **Database connection pool saturation**: Mitigated by clamping `--concurrency` to `1..16` (default `8`) and forcing `1` when `--tenant` is specified.
- **Backward compatibility**: All added parameters on `ensureDefaultRoleAcls`, `ensureCustomRoleAcls`, and `ensureDefaultCustomerRoleAcls` are optional; return value upgrades from `Promise<void>` to `Promise<boolean>` remain assignable for existing callers.

## Progress

PR: #12438

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Precomputed role-feature merging, change tracking, and log demotion

- [x] 1.1 Add precomputed role-feature merging, change tracking, and debug log demotion in setup-app — 9a2c5a16448
- [x] 1.2 Add precomputed customer features, guarded flush, and ledger log demotion — da2ba6ffd7a

### Phase 2: Fingerprint persistence, bounded concurrency, and conditional cache invalidation

- [x] 2.1 Implement canonical role ACL sync fingerprint and config state helpers — 2e8a80487fd
- [x] 2.2 Wire --if-changed, --concurrency worker pool, and conditional cache invalidation in auth CLI — b0e7f4a4c82

### Phase 3: Container boot scripts, docs, and test coverage

- [x] 3.1 Update init-or-migrate scripts, smoke/script tests, and CLI documentation — c3756f40c45
- [x] 3.2 Add unit and integration tests for fingerprint skip, no-op cache skip, and concurrency isolation — 6bc2862f061
- [x] Post-review fix: report fingerprint cache invalidation errors and document em.fork() rationale — c58cf98142c
