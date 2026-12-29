# Execution Plan: Tenant-Aware RBAC User Cache Invalidation

## Goal

Pass target `tenantId` when invalidating per-user RBAC cache entries so cross-tenant ACL/user mutations (such as a superadmin updating a user's ACL in another tenant via `PUT /api/auth/users/acl`) evict cached ACL records stored under that target tenant's cache namespace after `#14363` (`a163c209821`).

## Scope

- **Primary area:** `packages/core/src/modules/auth/services/rbacService.ts` (`invalidateUserCache`, `invalidateOrganizationCache`) and auth/core/enterprise callers that already hold the target `tenantId`:
  - `packages/core/src/modules/auth/commands/acl.ts` (`updateUserAclCommand.invalidate`, `updateRoleAclCommand.invalidate`, `deleteCacheTags`)
  - `packages/core/src/modules/auth/commands/users.ts` (`invalidateUserCache` helper)
  - `packages/core/src/modules/directory/services/organizationScopeService.ts` (`resolveFresh`)
  - `packages/core/src/modules/api_keys/services/apiKeyService.ts` (`createApiKey`, `deleteApiKey`)
  - `packages/enterprise/src/modules/sso/services/ssoService.ts` (`handleCallback`, `issueLinkedAccountSession`)
- **Tests:** Unit tests verifying cross-tenant RBAC cache eviction with a tenant-isolated cache service (mirroring the `runWithCacheTenant` binding introduced in `#14363`) and verifying `updateUserAclCommand` forwards `input.tenantId`.
- **Non-goals:** Changing RBAC evaluation semantics, cache key format, `checkAuthorization` tenant binding, or unrelated modules.

## Implementation Plan

### Phase 1: Add optional tenant hint to RBAC cache invalidation and wire callers

- **1.1** Add an optional `tenantId?: string | null` parameter to `RbacService.invalidateUserCache` (and `invalidateOrganizationCache`) and forward it as `tenantHints` to `deleteCacheByTags`, preserving full backward compatibility for existing 1-arg callers.
- **1.2** Forward target `tenantId` from cross-tenant-capable callers (`auth/commands/acl.ts`, `auth/commands/users.ts`, `directory/services/organizationScopeService.ts`, `api_keys/services/apiKeyService.ts`, `sso/services/ssoService.ts`) and ensure direct `cache.deleteByTags` helpers in `acl.ts` / `users.ts` run under the target cache tenant when supplied.

### Phase 2: Regression tests and validation

- **2.1** Add unit tests in `packages/core/src/modules/auth/services/__tests__/` and `packages/core/src/modules/auth/commands/__tests__/` proving that a cache entry populated under `tenantB` (via `runWithCacheTenant`) is evicted when `invalidateUserCache(userId, tenantB)` or `updateUserAclCommand` runs under `tenantA` (superadmin's tenant).
- **2.2** Run the configured validation gate and verify zero regressions.

## Risks

- **Backward compatibility:** `invalidateUserCache(userId, tenantId?)` is purely additive; callers omitting `tenantId` keep existing `{ currentCacheTenant, null }` invalidation behavior.
- **Cross-module boundaries:** `organizationScopeService.ts` and `ssoService.ts` use narrowed structural interfaces or DI types; updating optional signatures keeps all external implementations compatible.

## Progress

PR: #14715

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Add optional tenant hint to RBAC cache invalidation and wire callers

- [x] 1.1 Add optional tenantId parameter to RbacService.invalidateUserCache and invalidateOrganizationCache — 5f852d6fead
- [x] 1.2 Forward target tenantId in auth, directory, api_keys, and sso cache invalidation callers — 518da9e1e16

### Phase 2: Regression tests and validation

- [x] 2.1 Add cross-tenant RBAC cache invalidation unit tests — 2b9cef63c47
- [x] 2.2 Run validation gate — local scoped gate passed (build:packages, generate, core/enterprise build + typecheck, 93 suites / 1196 tests, eslint)
