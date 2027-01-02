import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import type { AwilixContainer } from 'awilix'
import { z } from 'zod'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { isSessionBoundApiKey } from '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
import {
  SELECTED_ORGANIZATION_COOKIE,
  SELECTED_TENANT_COOKIE,
  isAllOrganizationsSelection,
} from '@open-mercato/core/modules/directory/constants'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import {
  isExplicitlyEmptyOrganizationScope,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { getCurrentCacheTenant, runWithCacheTenant, type CacheStrategy } from '@open-mercato/cache'
import { parseSelectedOrganizationCookie, parseSelectedTenantCookie } from './scopeCookies'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { runOnPrimary } from '@open-mercato/shared/lib/db/read-routing'
import { isTransientDbError } from '@open-mercato/shared/lib/db/pg-errors'
import {
  parseEffectiveOrganizationHeader,
  type EffectiveOrganizationResolution,
  type ResolveEffectiveOrganizationInput,
} from '@open-mercato/shared/lib/access/effectiveOrganization'
import { readLegacyFeatureSets } from '@open-mercato/shared/security/featurePolicy'

const organizationIdSchema = z.guid()

const logger = createLogger('directory').child({ component: 'org-scope-cache' })

export { parseSelectedOrganizationCookie, parseSelectedTenantCookie }

export type { OrganizationScope }

// Phase 4 — short-TTL cache for resolveOrganizationScopeForRequest.
// OrganizationScope is a pure function of (userId, tenantId, selectedOrgId,
// requestedTenant) between membership changes; caching it bypasses 1
// SELECT on `organizations` per CRUD request. TTL is short (60s default)
// to keep staleness bounded as a backstop. Tag-based invalidation also fires
// eagerly: per-user entries are dropped by RbacService.invalidateUserCache
// (every ACL/role grant change goes through it — see buildOrgScopeUserCacheTag)
// and per-tenant entries by the directory.organization.* subscriber plus
// RbacService.invalidateTenantCache (role-ACL changes).
const ORG_SCOPE_CACHE_KEY_PREFIX = 'org-scope:v3'
const ORG_SCOPE_CACHE_TAG_PREFIX = 'org-scope:v2'
// Phase 4 default-off until the same readiness probe (`GET /api/customers/people`)
// stays green with the cache layer engaged. Set `OM_ORG_SCOPE_CACHE_TTL_MS=60000`
// (or any positive integer) to opt in once cross-request safety is re-verified.
const ORG_SCOPE_DEFAULT_TTL_MS = 0

function resolveOrgScopeTtlMs(): number {
  const raw = process.env.OM_ORG_SCOPE_CACHE_TTL_MS
  if (raw === undefined) return ORG_SCOPE_DEFAULT_TTL_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return ORG_SCOPE_DEFAULT_TTL_MS
  return parsed
}

function buildOrgScopeCacheKey(parts: {
  userId: string
  effectiveTenantId: string
  selectedOrgId: string | null
  requestedTenantId: string | null
}): string {
  const selected = parts.selectedOrgId ?? 'none'
  const requested = parts.requestedTenantId ?? 'none'
  const namespace = parts.userId.startsWith('api_key:') ? `${ORG_SCOPE_CACHE_KEY_PREFIX}:delegated-v1` : ORG_SCOPE_CACHE_KEY_PREFIX
  return `${namespace}:${parts.userId}:${parts.effectiveTenantId}:${selected}:${requested}`
}

// Tag builders are exported so the modules that own the "this user's scope
// changed" / "this tenant's org tree changed" signals (auth RBAC invalidation,
// the directory.organization.* subscriber) can drop the matching cross-request
// cache entries without re-deriving the tag format. Keeping the format in one
// place is what lets the TTL be enabled safely (issue #2259).
export function buildOrgScopeUserCacheTag(userId: string): string {
  return `${ORG_SCOPE_CACHE_TAG_PREFIX}:user:${userId}`
}

export function buildOrgScopeTenantCacheTag(tenantId: string): string {
  return `${ORG_SCOPE_CACHE_TAG_PREFIX}:tenant:${tenantId}`
}

function buildOrgScopeCacheTags(parts: { userId: string; effectiveTenantId: string; ownerUserId: string | null }): string[] {
  return [
    buildOrgScopeUserCacheTag(parts.userId),
    buildOrgScopeTenantCacheTag(parts.effectiveTenantId),
    ...(parts.ownerUserId ? [buildOrgScopeUserCacheTag(parts.ownerUserId)] : []),
  ]
}

function isValidCachedScope(value: unknown): value is OrganizationScope {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<OrganizationScope>
  const idOk = (v: unknown) => v === null || typeof v === 'string'
  const arrOk = (v: unknown) => v === null || (Array.isArray(v) && v.every((entry) => typeof entry === 'string'))
  const flagOk = record.selectionRejected === undefined || typeof record.selectionRejected === 'boolean'
  return idOk(record.selectedId) && idOk(record.tenantId) && arrOk(record.filterIds) && arrOk(record.allowedIds) && flagOk
}

function resolveCacheFromContainer(container: AwilixContainer | null | undefined): CacheStrategy | null {
  if (!container) return null
  try {
    const c = container.resolve('cache') as CacheStrategy | undefined
    if (c && typeof c.get === 'function' && typeof c.set === 'function') return c
  } catch {
    return null
  }
  return null
}

export async function invalidateOrganizationScopeCacheForUser(
  container: AwilixContainer,
  userId: string,
  tenantId?: string | null,
): Promise<void> {
  const cache = resolveCacheFromContainer(container)
  if (!cache?.deleteByTags) return
  try {
    const cacheTenantId = tenantId === undefined ? getCurrentCacheTenant() : tenantId
    await runWithCacheTenant(cacheTenantId, () =>
      cache.deleteByTags([buildOrgScopeUserCacheTag(userId)]),
    )
  } catch (err) {
    logger.warn('Cache invalidate user failed', { err })
  }
}

export async function invalidateOrganizationScopeCacheForTenant(
  container: AwilixContainer,
  tenantId: string,
): Promise<void> {
  const cache = resolveCacheFromContainer(container)
  if (!cache?.deleteByTags) return
  try {
    await runWithCacheTenant(tenantId, () =>
      cache.deleteByTags([buildOrgScopeTenantCacheTag(tenantId)]),
    )
  } catch (err) {
    logger.warn('Cache invalidate tenant failed', { err })
  }
}

// Issue #2259 — per-request memoization. resolveOrganizationScopeForRequest
// runs at least twice per CRUD request: once for the route-level feature check
// (resolveFeatureCheckContext) and once inside the shared factory's withCtx.
// Those two call sites use different request-scoped DI containers but are handed
// the SAME Request instance, so memoizing the resolved scope on a WeakMap keyed
// by that request collapses the duplicate work — and the duplicate
// `organizations` SELECT — into a single resolution. The inner map is keyed by
// the same identity tuple as the cross-request cache key, so distinct explicit
// selectedId/tenant overrides on one request stay independent. There is no
// staleness risk: the memo lives only for the lifetime of one request and is
// dropped with the request object by the GC.
const ORG_SCOPE_REQUEST_MEMO_SYMBOL = Symbol.for('@open-mercato/core/directory/orgScopeRequestMemo')
const FEATURE_SCOPE_REQUEST_MEMO_SYMBOL = Symbol.for('@open-mercato/core/directory/featureScopeRequestMemo')
const FEATURE_REJECTED_SCOPES_SYMBOL = Symbol.for('@open-mercato/core/directory/featureRejectedScopes')

function getGlobalRequestWeakMap<V>(symbol: symbol): WeakMap<object, V> {
  const store = globalThis as Record<symbol, WeakMap<object, V> | undefined>
  let map = store[symbol]
  if (!map) {
    map = new WeakMap<object, V>()
    store[symbol] = map
  }
  return map
}

function getGlobalWeakSet<T extends object>(symbol: symbol): WeakSet<T> {
  const store = globalThis as Record<symbol, WeakSet<T> | undefined>
  let set = store[symbol]
  if (!set) {
    set = new WeakSet<T>()
    store[symbol] = set
  }
  return set
}

// Keep per-request WeakMaps/WeakSets on globalThis via Symbol.for so bindings
// written by one bundled Next.js/Turbopack server chunk (e.g. DI
// `organizationScopeService`) are visible to `resolveOrganizationScopeForRequest`
// and `isSelectionRejectedByFeatureScope` in another chunk (e.g. route handlers).
const orgScopeRequestMemo = getGlobalRequestWeakMap<Map<string, Promise<OrganizationScope>>>(
  ORG_SCOPE_REQUEST_MEMO_SYMBOL,
)
const aclErrorScopes = new WeakSet<OrganizationScope>()
const featureRejectedScopes = getGlobalWeakSet<OrganizationScope>(FEATURE_REJECTED_SCOPES_SYMBOL)

export function isSelectionRejectedByFeatureScope(scope: OrganizationScope | null | undefined): boolean {
  return Boolean(scope && featureRejectedScopes.has(scope))
}

type BoundFeatureScope = {
  userId: string
  scope: OrganizationScope
  organizationId: string | null
  adjusted?: boolean
  outsideScope?: boolean
}

const featureScopeRequestMemo = getGlobalRequestWeakMap<BoundFeatureScope>(
  FEATURE_SCOPE_REQUEST_MEMO_SYMBOL,
)

function getRequestScopeMemo(request: unknown): Map<string, Promise<OrganizationScope>> | null {
  if (!request || (typeof request !== 'object' && typeof request !== 'function')) return null
  const key = request as object
  let memo = orgScopeRequestMemo.get(key)
  if (!memo) {
    memo = new Map<string, Promise<OrganizationScope>>()
    orgScopeRequestMemo.set(key, memo)
  }
  return memo
}

function bindFeatureScopeToRequest(request: unknown, binding: BoundFeatureScope): void {
  if (!request || (typeof request !== 'object' && typeof request !== 'function')) return
  featureScopeRequestMemo.set(request as object, binding)
}

function getFeatureScopeForRequest(
  request: unknown,
  userId: string,
  tenantOverride: string | null | undefined,
): BoundFeatureScope | null {
  if (!request || (typeof request !== 'object' && typeof request !== 'function')) return null
  const entry = featureScopeRequestMemo.get(request as object)
  if (!entry || entry.userId !== userId) return null
  if (tenantOverride === undefined) return entry
  const requestedTenantId = typeof tenantOverride === 'string' ? tenantOverride.trim() : ''
  return requestedTenantId.length > 0 && requestedTenantId === entry.scope.tenantId ? entry : null
}

function normalizeOrganizationId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isMalformedOrganizationSelection(selection: string | null): boolean {
  return selection !== null && !isAllOrganizationsSelection(selection) && !organizationIdSchema.safeParse(selection).success
}

export function getSelectedOrganizationFromRequest(req: Request | { cookies?: { get: (name: string) => { value: string } | undefined }; headers?: { get(name: string): string | null } }): string | null {
  const cookieContainer = (req as { cookies?: { get: (name: string) => { value: string } | undefined } }).cookies
  if (cookieContainer && typeof cookieContainer.get === 'function') {
    const val = cookieContainer.get(SELECTED_ORGANIZATION_COOKIE)?.value
    return val || null
  }
  const headerContainer = (req as { headers?: { get(name: string): string | null } }).headers
  const header = typeof headerContainer?.get === 'function' ? headerContainer.get('cookie') : null
  return parseSelectedOrganizationCookie(header)
}

export function getSelectedTenantFromRequest(
  req: Request | { cookies?: { get: (name: string) => { value: string } | undefined }; headers?: { get(name: string): string | null } },
): string | null {
  const cookieContainer = (req as { cookies?: { get: (name: string) => { value: string } | undefined } }).cookies
  if (cookieContainer && typeof cookieContainer.get === 'function') {
    const val = cookieContainer.get(SELECTED_TENANT_COOKIE)?.value
    return val || null
  }
  const headerContainer = (req as { headers?: { get(name: string): string | null } }).headers
  const header = typeof headerContainer?.get === 'function' ? headerContainer.get('cookie') : null
  return parseSelectedTenantCookie(header)
}

function normalizeOrganizationIds(ids: string[]): string[] {
  return Array.from(new Set(
    ids.map((value) => normalizeOrganizationId(value)).filter((value): value is string => {
      if (!value) return false
      if (isAllOrganizationsSelection(value)) return false
      return true
    })
  ))
}

// Map each organization id to itself plus its persisted descendant ids. Only
// orgs that exist for the tenant and are not soft-deleted are included, so an
// unknown/inaccessible id simply has no entry (matching the per-id query that
// returned an empty set for it).
type OrgDescendantMap = Map<string, string[]>

// Issue #2228 — single round-trip for org-scope resolution. Instead of issuing
// one `organizations` SELECT per `collectWithDescendants` call (up to 3-4
// sequential queries per request: accessible set, fallback set, selected set),
// gather every candidate id up front and fetch their descendant expansions in
// one `em.find(Organization, { id: $in })`. Expansion then happens in-memory.
async function loadOrgDescendantMap(em: EntityManager, tenantId: string, ids: string[]): Promise<OrgDescendantMap> {
  const unique = normalizeOrganizationIds(ids)
  if (!unique.length) return new Map()
  const filter: FilterQuery<Organization> = {
    tenant: tenantId,
    id: { $in: unique },
    deletedAt: null,
  }
  const orgs = await em.find(Organization, filter)
  const map: OrgDescendantMap = new Map()
  for (const org of orgs) {
    const id = String(org.id)
    const expansion = [id]
    if (Array.isArray(org.descendantIds)) {
      for (const desc of org.descendantIds) expansion.push(String(desc))
    }
    map.set(id, expansion)
  }
  return map
}

function expandWithDescendants(map: OrgDescendantMap, ids: string[]): Set<string> {
  const set = new Set<string>()
  for (const value of ids) {
    const id = normalizeOrganizationId(value)
    if (!id || isAllOrganizationsSelection(id)) continue
    const expansion = map.get(id)
    if (!expansion) continue
    for (const entry of expansion) set.add(entry)
  }
  return set
}

export async function resolveOrganizationScope({
  em,
  rbac,
  auth,
  selectedId,
  tenantId: tenantIdOverride,
}: {
  em: EntityManager
  rbac: Pick<RbacService, 'loadAcl'>
  auth: AuthContext | null | undefined
  selectedId?: string | null
  tenantId?: string | null
}): Promise<OrganizationScope> {
  if (!auth || !auth.sub) {
    return { selectedId: null, filterIds: null, allowedIds: null, tenantId: null }
  }
  const actorTenantId = typeof auth.tenantId === 'string' && auth.tenantId.trim().length > 0 ? auth.tenantId.trim() : null
  const candidateTenantId = typeof tenantIdOverride === 'string' && tenantIdOverride.trim().length > 0
    ? tenantIdOverride.trim()
    : tenantIdOverride === null
      ? null
      : actorTenantId
  if (!candidateTenantId) {
    return { selectedId: null, filterIds: null, allowedIds: null, tenantId: null }
  }
  const usingOverride = candidateTenantId !== actorTenantId
  const superAdminHint = auth.isSuperAdmin === true
  let tenantId = usingOverride && actorTenantId && !superAdminHint ? actorTenantId : candidateTenantId
  if (!tenantId) {
    return { selectedId: null, filterIds: null, allowedIds: null, tenantId: null }
  }
  const normalizedRequestedSelection = normalizeOrganizationId(selectedId)
  const explicitAllOrgsChoice =
    normalizedRequestedSelection !== null && isAllOrganizationsSelection(normalizedRequestedSelection)
  const normalizedSelectedId = explicitAllOrgsChoice ? null : normalizedRequestedSelection
  const malformedSelection = isMalformedOrganizationSelection(normalizedSelectedId)
  const actorOrgId = actorTenantId ? normalizeOrganizationId(auth.orgId) : null
  const contextOrgId = actorTenantId && actorTenantId === tenantId ? actorOrgId : null
  let acl: Awaited<ReturnType<RbacService['loadAcl']>> | null = null
  try {
    acl = await rbac.loadAcl(auth.sub, { tenantId, organizationId: contextOrgId })
  } catch (err) {
    if (isTransientDbError(err)) {
      logger.warn('Transient DB error while resolving ACL for organization scope', { err, userId: auth.sub, tenantId })
      throw err
    }
    logger.error('Failed to resolve ACL for organization scope', { err, userId: auth.sub, tenantId })
    reportTelemetryError(err, { module: 'directory', code: 'directory.org_scope_acl_failed' })
    const failedScope: OrganizationScope = {
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: actorTenantId ?? tenantId,
      ...(normalizedSelectedId ? { selectionRejected: true } : {}),
    }
    aclErrorScopes.add(failedScope)
    return failedScope
  }
  let aclIsSuperAdmin = acl?.isSuperAdmin === true
  if (usingOverride && actorTenantId && !aclIsSuperAdmin && tenantId !== actorTenantId) {
    tenantId = actorTenantId
    try {
      acl = await rbac.loadAcl(auth.sub, { tenantId, organizationId: actorOrgId })
    } catch (err) {
      if (isTransientDbError(err)) {
        logger.warn('Transient DB error while resolving ACL for clamped organization scope', { err, userId: auth.sub, tenantId })
        throw err
      }
      logger.error('Failed to resolve ACL for clamped organization scope', { err, userId: auth.sub, tenantId })
      reportTelemetryError(err, { module: 'directory', code: 'directory.org_scope_clamped_acl_failed' })
      const failedScope: OrganizationScope = {
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId,
        ...(normalizedSelectedId ? { selectionRejected: true } : {}),
      }
      aclErrorScopes.add(failedScope)
      return failedScope
    }
    aclIsSuperAdmin = acl?.isSuperAdmin === true
  }
  const effectiveSuperAdmin = aclIsSuperAdmin
  const normalizedAccessible = effectiveSuperAdmin
    ? null
    : Array.isArray(acl?.organizations)
      ? acl.organizations
        .map((value) => normalizeOrganizationId(value))
        .filter((value): value is string => value !== null)
      : null
  const accessibleList = effectiveSuperAdmin
    ? null
    : normalizedAccessible && normalizedAccessible.some((value) => isAllOrganizationsSelection(value))
      ? null
      : normalizedAccessible?.filter((value) => !isAllOrganizationsSelection(value)) ?? null

  const accountOrgId = actorTenantId && actorTenantId === tenantId ? normalizeOrganizationId(auth.orgId) : null
  const fallbackOrgId = accountOrgId ?? null

  // Every id that could be expanded below — accessible set, fallback (account)
  // org, and the requested selection — is known up front, so fetch them all in
  // a single `organizations` query and expand from the in-memory map.
  const candidateIds = [
    ...(accessibleList ?? []),
    ...(fallbackOrgId ? [fallbackOrgId] : []),
    ...(normalizedSelectedId && !malformedSelection ? [normalizedSelectedId] : []),
  ]
  const orgDescendants = await loadOrgDescendantMap(em, tenantId, candidateIds)
  const loadFallbackSet = (): Set<string> | null =>
    fallbackOrgId ? expandWithDescendants(orgDescendants, [fallbackOrgId]) : null

  let allowedSet: Set<string> | null = null
  if (accessibleList === null) {
    allowedSet = null
  } else if (accessibleList.length === 0) {
    allowedSet = new Set()
  } else {
    allowedSet = expandWithDescendants(orgDescendants, accessibleList)
  }

  const hasUnrestrictedAccess = effectiveSuperAdmin || (accessibleList === null)
  const noOrgSelection = normalizedSelectedId === null && !explicitAllOrgsChoice
  const widenToAllOrgs =
    (explicitAllOrgsChoice && hasUnrestrictedAccess)
    || (effectiveSuperAdmin && noOrgSelection)
  const initialSelected =
    normalizedSelectedId
    ?? (widenToAllOrgs ? null : accountOrgId ?? null)
  // A selection is only honored when it resolves to a real, non-deleted org for
  // this tenant. `orgDescendants` holds exactly the existing orgs among the
  // candidate ids, so a stale/dead id (e.g. a selected-org cookie or JWT org
  // that no longer resolves after a DB reset) has no entry and is dropped here.
  // Without the existence guard an unrestricted (all-orgs) principal — whose
  // `allowedSet` is null — would accept the dead id as `effectiveSelected`, and
  // writes derived from `selectedId` would land under an org the read scope
  // (`filterIds`) never filters to, silently orphaning the record.
  const selectionResolvesToOrg = (id: string): boolean => orgDescendants.has(id)
  let effectiveSelected: string | null = null
  if (initialSelected) {
    if ((allowedSet === null || allowedSet.has(initialSelected)) && selectionResolvesToOrg(initialSelected)) {
      effectiveSelected = initialSelected
    }
  }

  let filterSet: Set<string> | null = null
  if (effectiveSelected) {
    filterSet = expandWithDescendants(orgDescendants, [effectiveSelected])
  } else if (allowedSet !== null) {
    filterSet = allowedSet
  } else if (widenToAllOrgs) {
    filterSet = null
  } else if (auth.orgId) {
    filterSet = loadFallbackSet()
    // Keep the write target (`selectedId`) aligned with the read scope
    // (`filterIds`): when an unrestricted principal's requested selection was
    // dropped above, fall the selection back to the account org too so a record
    // created here is always readable back by the same caller.
    if (!effectiveSelected && fallbackOrgId && filterSet && filterSet.size > 0) {
      effectiveSelected = fallbackOrgId
    }
  }

  if (allowedSet === null && (!filterSet || filterSet.size === 0) && fallbackOrgId && !widenToAllOrgs) {
    const computed = loadFallbackSet()
    if (computed && computed.size > 0) {
      filterSet = computed
      if (!effectiveSelected) {
        effectiveSelected = fallbackOrgId
      }
    }
  }

  // A concrete organization was explicitly requested (`normalizedSelectedId` is
  // null for both "no selection" and the "all organizations" token) but the
  // resolver could not honor it — it was dropped as non-existent/inaccessible
  // and the effective selection fell back to something else. Surface this so the
  // write layer can reject the request instead of silently creating the record
  // under the fallback org. Only set the field when true to keep the scope shape
  // unchanged for the common (honored) case.
  const selectionRejected = normalizedSelectedId !== null && effectiveSelected !== normalizedSelectedId

  return {
    selectedId: effectiveSelected,
    filterIds: filterSet ? Array.from(filterSet) : malformedSelection ? [] : null,
    allowedIds: allowedSet ? Array.from(allowedSet) : null,
    tenantId,
    ...(selectionRejected ? { selectionRejected: true } : {}),
  }
}

function resolveOptionalScopeDependency<T>(container: AwilixContainer, name: string): T | null {
  const hasRegistration = (container as { hasRegistration?: (key: string) => boolean }).hasRegistration
  if (typeof hasRegistration === 'function') {
    return tryResolve<T>(container, name) ?? null
  }
  try {
    return (container.resolve(name, { allowUnregistered: true }) as T | null | undefined) ?? null
  } catch {
    return null
  }
}

function narrowScopeToBoundFeatureScope(
  scope: OrganizationScope,
  boundFeatureScope: BoundFeatureScope | null,
  rawSelected: string | null,
): OrganizationScope {
  if (!boundFeatureScope) return scope
  if (scope.tenantId !== boundFeatureScope.scope.tenantId) return scope
  const boundAllowedIds = boundFeatureScope.scope.allowedIds
  if (!Array.isArray(boundAllowedIds)) return scope

  const nextAllowedIds = intersectAllowedOrganizationIds(scope.allowedIds, boundAllowedIds)
  const allowedSet = new Set(nextAllowedIds)
  const normalizedRequestedSelection = normalizeOrganizationId(rawSelected)
  const explicitConcreteSelection = normalizedRequestedSelection !== null
    && !isAllOrganizationsSelection(normalizedRequestedSelection)
      ? normalizedRequestedSelection
      : null
  const nextSelectedId = scope.selectedId && allowedSet.has(scope.selectedId) ? scope.selectedId : null
  const rejectedByBaseScope = scope.selectionRejected === true
    || (explicitConcreteSelection !== null && scope.selectedId !== explicitConcreteSelection)
  const rejectedByFeatureScope = !rejectedByBaseScope
    && explicitConcreteSelection !== null
    && nextSelectedId !== explicitConcreteSelection
  const selectionRejected = rejectedByBaseScope || rejectedByFeatureScope
  const nextFilterIds = selectionRejected && explicitConcreteSelection !== null
    ? []
    : Array.isArray(scope.filterIds)
      ? scope.filterIds.filter((id) => allowedSet.has(id))
      : [...nextAllowedIds]

  const nextScope: OrganizationScope = {
    ...scope,
    selectedId: nextSelectedId,
    filterIds: nextFilterIds,
    allowedIds: nextAllowedIds,
    ...(selectionRejected ? { selectionRejected: true } : {}),
  }
  if (rejectedByFeatureScope) {
    featureRejectedScopes.add(nextScope)
  }
  return nextScope
}

export async function resolveOrganizationScopeForRequest({
  container,
  auth,
  request,
  selectedId,
  tenantId: tenantOverride,
}: {
  container: AwilixContainer
  auth: AuthContext | null | undefined
  request?: Request | { cookies?: { get: (name: string) => { value: string } | undefined }; headers?: { get(name: string): string | null } }
  selectedId?: string | null
  tenantId?: string | null
}): Promise<OrganizationScope> {
  if (!auth || !auth.sub) {
    return { selectedId: null, filterIds: null, allowedIds: null, tenantId: null }
  }

  if (selectedId === undefined) {
    const boundFeatureScope = getFeatureScopeForRequest(request, auth.sub, tenantOverride)
    if (boundFeatureScope) return boundFeatureScope.scope
  }

  const em = resolveOptionalScopeDependency<EntityManager>(container, 'em')
  const rbac = resolveOptionalScopeDependency<RbacService>(container, 'rbacService')
  const normalizeString = (value: unknown): string | null => {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    return null
  }
  const rawSelected = selectedId !== undefined ? selectedId : (request ? getSelectedOrganizationFromRequest(request) : null)
  const normalizedSelectedId = normalizeOrganizationId(rawSelected)
  const malformedSelection = isMalformedOrganizationSelection(normalizedSelectedId)
  if (!em || !rbac) {
    if (malformedSelection) {
      return {
        selectedId: null,
        filterIds: [],
        allowedIds: [],
        tenantId: normalizeString(auth.tenantId),
        selectionRejected: true,
      }
    }
    const fallbackSelected = normalizeOrganizationId(selectedId ?? auth.orgId ?? null)
    const fallbackTenantId = normalizeString(auth.tenantId)
    const fallbackScope: OrganizationScope = {
      selectedId: fallbackSelected,
      filterIds: fallbackSelected ? [fallbackSelected] : null,
      allowedIds: fallbackSelected ? [fallbackSelected] : null,
      tenantId: fallbackTenantId,
    }
    return narrowScopeToBoundFeatureScope(
      fallbackScope,
      getFeatureScopeForRequest(request, auth.sub, fallbackTenantId),
      rawSelected,
    )
  }

  const actorTenantField = (auth as { actorTenantId?: string | null }).actorTenantId
  const actorTenant = actorTenantField === undefined
    ? normalizeString(auth.tenantId)
    : actorTenantField === null
      ? null
      : normalizeString(actorTenantField)
  const actorOrgField = (auth as { actorOrgId?: string | null }).actorOrgId
  const actorOrgId = actorOrgField === undefined
    ? normalizeString(auth.orgId)
    : actorOrgField === null
      ? null
      : normalizeString(actorOrgField)

  const cookieTenant = request ? getSelectedTenantFromRequest(request) : null
  const requestedTenant =
    tenantOverride !== undefined
      ? tenantOverride
      : cookieTenant !== undefined
        ? cookieTenant
        : undefined
  const requestedTenantId = typeof requestedTenant === 'string' && requestedTenant.trim().length > 0 ? requestedTenant.trim() : null
  const superAdminHint = auth.isSuperAdmin === true
  let effectiveTenantId = requestedTenantId ?? actorTenant ?? null
  if (actorTenant && effectiveTenantId && effectiveTenantId !== actorTenant && !superAdminHint) {
    effectiveTenantId = actorTenant
  }
  if (!effectiveTenantId) {
    return { selectedId: null, filterIds: null, allowedIds: null, tenantId: null }
  }

  const scopedAuth = {
    ...auth,
    tenantId: actorTenant ?? effectiveTenantId,
    orgId: actorTenant ? actorOrgId ?? null : null,
  }

  const userId = typeof auth.sub === 'string' && auth.sub.length > 0 ? auth.sub : null
  const ownerUserId = auth.isApiKey && typeof auth.userId === 'string' && auth.userId.length > 0 ? auth.userId : null
  const ttlMs = resolveOrgScopeTtlMs()
  const cache = ttlMs > 0 ? resolveCacheFromContainer(container) : null
  const cacheKey = userId
    ? buildOrgScopeCacheKey({
        userId,
        effectiveTenantId,
        selectedOrgId: malformedSelection ? '[malformed]' : normalizedSelectedId,
        requestedTenantId: requestedTenantId ?? null,
      })
    : null

  const boundFeatureScopeForSelected = getFeatureScopeForRequest(request, auth.sub, effectiveTenantId)

  const requestMemo = getRequestScopeMemo(request)
  if (requestMemo && cacheKey) {
    const memoized = requestMemo.get(cacheKey)
    if (memoized) {
      return narrowScopeToBoundFeatureScope(await memoized, boundFeatureScopeForSelected, rawSelected)
    }
  }

  const resolveScope = (): Promise<OrganizationScope> => runOnPrimary(async (): Promise<OrganizationScope> => {
    let crossRequestCache = cache
    if (crossRequestCache && userId?.startsWith('api_key:')) {
      const key = await em.findOne(ApiKey, { id: userId.slice('api_key:'.length), deletedAt: null })
      if (!key || isSessionBoundApiKey(key) || key.actingUserId != null) crossRequestCache = null
    }
    if (crossRequestCache && cacheKey && typeof crossRequestCache.get === 'function') {
      try {
        const cached = await crossRequestCache.get(cacheKey)
        if (isValidCachedScope(cached)) return cached
      } catch (err) {
        logger.warn('Cache read failed', { err })
      }
    }

    const baseScope = await resolveOrganizationScope({
      em,
      rbac,
      auth: scopedAuth,
      selectedId: rawSelected,
      tenantId: effectiveTenantId,
    })

    if (
      crossRequestCache
      && cacheKey
      && userId
      && baseScope.tenantId === effectiveTenantId
      && !aclErrorScopes.has(baseScope)
      && typeof crossRequestCache.set === 'function'
    ) {
      try {
        await crossRequestCache.set(cacheKey, baseScope, {
          ttl: ttlMs,
          tags: buildOrgScopeCacheTags({ userId, effectiveTenantId, ownerUserId }),
        })
      } catch (err) {
        logger.warn('Cache write failed', { err })
      }
    }

    return baseScope
  })

  if (requestMemo && cacheKey) {
    const pending = resolveScope()
    requestMemo.set(cacheKey, pending)
    return narrowScopeToBoundFeatureScope(await pending, boundFeatureScopeForSelected, rawSelected)
  }

  return narrowScopeToBoundFeatureScope(await resolveScope(), boundFeatureScopeForSelected, rawSelected)
}

export type FeatureCheckContext = {
  organizationId: string | null
  scope: OrganizationScope
  allowedOrganizationIds: string[] | null
  adjusted?: boolean
  outsideScope?: boolean
}

type EffectiveOrganizationResolverFn = (input: ResolveEffectiveOrganizationInput) => Promise<EffectiveOrganizationResolution | null>

type FeatureCheckRequest = Request | {
  cookies?: { get: (name: string) => { value: string } | undefined }
  headers?: { get(name: string): string | null }
  method?: string
}

function resolveEffectiveOrganizationResolver(container: AwilixContainer): EffectiveOrganizationResolverFn | null {
  let rbac: unknown = null
  try {
    rbac = container.resolve('rbacService')
  } catch {
    return null
  }
  if (!rbac || typeof rbac !== 'object') return null
  const candidate = (rbac as { resolveEffectiveOrganization?: unknown }).resolveEffectiveOrganization
  if (typeof candidate !== 'function') return null
  return (input) => candidate.call(rbac, input) as Promise<EffectiveOrganizationResolution | null>
}

function readRequestMethod(request: FeatureCheckRequest | undefined): string {
  const method = request && typeof (request as { method?: unknown }).method === 'string'
    ? (request as { method: string }).method
    : null
  return method ? method.toUpperCase() : 'GET'
}

function intersectAllowedOrganizationIds(baseIds: string[] | null | undefined, resolvedIds: readonly string[]): string[] {
  if (!Array.isArray(baseIds)) return [...resolvedIds]
  const permitted = new Set(baseIds)
  return resolvedIds.filter((id) => permitted.has(id))
}

function applyEffectiveOrganizationResolution(
  baseScope: OrganizationScope,
  resolution: EffectiveOrganizationResolution,
): OrganizationScope {
  const resolvedIds = Array.isArray(resolution.allowedOrganizationIds)
    ? intersectAllowedOrganizationIds(baseScope.allowedIds, resolution.allowedOrganizationIds)
    : null
  if (resolution.organizationId === null && resolvedIds) {
    return {
      ...baseScope,
      selectedId: null,
      filterIds: [...resolvedIds],
      allowedIds: [...resolvedIds],
    }
  }
  const allowedIds = resolvedIds ?? baseScope.allowedIds ?? null
  return { ...baseScope, allowedIds: allowedIds ? [...allowedIds] : null }
}

async function resolveDelegatedFeatureCheckContext({
  container,
  auth,
  request,
  selectedId,
  tenantId,
  requiredFeatures,
  legacyFeatureSets,
  method,
  resolveEffectiveOrganization,
}: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request?: FeatureCheckRequest
  selectedId?: string | null
  tenantId?: string | null
  requiredFeatures?: readonly string[]
  legacyFeatureSets?: readonly (readonly string[])[]
  method?: string
  resolveEffectiveOrganization: EffectiveOrganizationResolverFn
}): Promise<FeatureCheckContext | null> {
  const baseScope = await resolveOrganizationScopeForRequest({ container, auth, request, selectedId, tenantId })
  const cookieOrganizationId = normalizeOrganizationId(
    selectedId !== undefined ? selectedId : (request ? getSelectedOrganizationFromRequest(request) : null),
  )
  const resolution = await resolveEffectiveOrganization({
    auth,
    tenantId: baseScope.tenantId ?? normalizeOrganizationId(auth.tenantId),
    cookieOrganizationId,
    headerOrganizationId: parseEffectiveOrganizationHeader(request?.headers),
    requiredFeatures: [...(requiredFeatures ?? [])],
    ...(legacyFeatureSets?.length ? { legacyFeatureSets: legacyFeatureSets.map((featureSet) => [...featureSet]) } : {}),
    method: method ? method.toUpperCase() : readRequestMethod(request),
  })
  if (!resolution) return null
  const organizationId = resolution.organizationId ?? null
  const scopeForOrganization = organizationId === baseScope.selectedId
    ? baseScope
    : await resolveOrganizationScopeForRequest({ container, auth, request, selectedId: organizationId, tenantId })
  const scope = applyEffectiveOrganizationResolution(scopeForOrganization, resolution)
  const adjusted = resolution.adjusted === true
  const outsideScope = resolution.outsideScope === true
  if (request) {
    bindFeatureScopeToRequest(request, {
      userId: auth.sub,
      scope,
      organizationId,
      ...(adjusted ? { adjusted } : {}),
      ...(outsideScope ? { outsideScope } : {}),
    })
  }
  return {
    organizationId,
    scope,
    allowedOrganizationIds: scope.allowedIds ?? null,
    ...(adjusted ? { adjusted } : {}),
    ...(outsideScope ? { outsideScope } : {}),
  }
}

export type FeatureOrganizationHierarchyCandidate = {
  id: string
  ancestorIds?: string[] | null
}

export async function loadFeatureOrganizationHierarchyCandidates(
  em: EntityManager,
  tenantId: string,
  organizationIds: readonly string[] | null,
): Promise<FeatureOrganizationHierarchyCandidate[]> {
  if (organizationIds && organizationIds.length === 0) return []
  return runOnPrimary(async () => {
    const organizations = await em.find(Organization, {
      tenant: tenantId,
      deletedAt: null,
      ...(organizationIds ? { id: { $in: [...organizationIds] } } : {}),
    }, { fields: ['id', 'ancestorIds'] })
    return organizations.map((organization) => ({
      id: String(organization.id),
      ancestorIds: Array.isArray(organization.ancestorIds) ? organization.ancestorIds : [],
    }))
  })
}

export async function resolveFeatureScopedOrganizationIds({
  em,
  rbac,
  subject,
  tenantId,
  organizationIds,
  requiredFeatures,
  legacyFeatureSets,
  loadOrganizations,
}: {
  em: EntityManager
  rbac: Pick<RbacService, 'resolveFeatureOrganizationAccess'>
  subject: string
  tenantId: string
  organizationIds: readonly string[] | null
  requiredFeatures: readonly string[]
  /** @deprecated Include these scoped grants while migrating to requiredFeatures. earliest-removal=0.13.0 */
  legacyFeatureSets?: readonly (readonly string[])[]
  loadOrganizations?: () => Promise<readonly FeatureOrganizationHierarchyCandidate[]>
}): Promise<string[] | null> {
  return runOnPrimary(async () => {
    if (organizationIds !== null && organizationIds.length === 0) {
      return []
    }
    const restrictedAccess = []
    for (const featureSet of [requiredFeatures, ...readLegacyFeatureSets(legacyFeatureSets)]) {
      const access = await rbac.resolveFeatureOrganizationAccess(subject, featureSet, { tenantId })
      if (access.unrestricted) return null
      restrictedAccess.push(access)
    }
    const candidates = loadOrganizations
      ? await loadOrganizations()
      : await loadFeatureOrganizationHierarchyCandidates(em, tenantId, organizationIds)
    const allowedCandidateIds = organizationIds !== null ? new Set(organizationIds) : null
    const normalizedCandidates = candidates
      .map((organization) => ({
        id: String(organization.id),
        ancestorIds: Array.isArray(organization.ancestorIds) ? organization.ancestorIds : [],
      }))
      .filter((organization) => allowedCandidateIds === null || allowedCandidateIds.has(organization.id))
    if (normalizedCandidates.length === 0) {
      return []
    }
    const candidateIds = new Set(normalizedCandidates.map(({ id }) => id))
    const approvedIds = restrictedAccess.flatMap((access) => access.filterOrganizationIds(normalizedCandidates))
    return [...new Set(approvedIds.filter((id) => candidateIds.has(id)))].sort((left, right) => left.localeCompare(right))
  })
}

export async function resolveFeatureCheckContext({
  container,
  auth,
  request,
  selectedId,
  tenantId,
  requiredFeatures,
  method,
  legacyFeatureSets,
}: {
  container: AwilixContainer
  auth: AuthContext | null | undefined
  request?: FeatureCheckRequest
  selectedId?: string | null
  tenantId?: string | null
  requiredFeatures?: readonly string[]
  method?: string
  /** @deprecated Include these scoped grants while migrating to requiredFeatures. earliest-removal=0.13.0 */
  legacyFeatureSets?: readonly (readonly string[])[]
}): Promise<FeatureCheckContext> {
  const boundFeatureScope = auth?.sub && selectedId === undefined
    ? getFeatureScopeForRequest(request, auth.sub, tenantId)
    : null
  if (boundFeatureScope && (boundFeatureScope.adjusted || boundFeatureScope.outsideScope)) {
    return {
      organizationId: boundFeatureScope.organizationId,
      scope: boundFeatureScope.scope,
      allowedOrganizationIds: boundFeatureScope.scope.allowedIds ?? null,
      ...(boundFeatureScope.adjusted ? { adjusted: true } : {}),
      ...(boundFeatureScope.outsideScope ? { outsideScope: true } : {}),
    }
  }
  if (!boundFeatureScope && auth?.sub) {
    const resolveEffectiveOrganization = resolveEffectiveOrganizationResolver(container)
    if (resolveEffectiveOrganization) {
      const delegated = await resolveDelegatedFeatureCheckContext({
        container,
        auth,
        request,
        selectedId,
        tenantId,
        requiredFeatures,
        legacyFeatureSets,
        method,
        resolveEffectiveOrganization,
      })
      if (delegated) return delegated
    }
  }
  let scope = boundFeatureScope
    ? boundFeatureScope.scope
    : await resolveOrganizationScopeForRequest({ container, auth, request, selectedId, tenantId })
  let organizationId = boundFeatureScope
    ? boundFeatureScope.organizationId
    : resolveFeatureCheckOrganizationId(scope, auth)
  if (
    auth?.sub
    && request
    && scope.tenantId
    && Array.isArray(requiredFeatures)
    && requiredFeatures.length > 0
  ) {
    const em = resolveOptionalScopeDependency<EntityManager>(container, 'em')
    const rbac = resolveOptionalScopeDependency<RbacService>(container, 'rbacService')
    const hasEmptyAllowedScope = Array.isArray(scope.allowedIds) && scope.allowedIds.length === 0
    if (em && rbac && typeof rbac.resolveFeatureOrganizationAccess === 'function' && !hasEmptyAllowedScope) {
      const approvedOrganizationIds = await resolveFeatureScopedOrganizationIds({
        em,
        rbac,
        subject: auth.sub,
        tenantId: scope.tenantId,
        organizationIds: scope.allowedIds ?? null,
        requiredFeatures,
        legacyFeatureSets,
      })
      if (approvedOrganizationIds) {
        const nextAllowedIds = intersectAllowedOrganizationIds(scope.allowedIds, approvedOrganizationIds)
        const approvedSet = new Set(nextAllowedIds)
        const selectedRejectedByFeature = scope.selectedId !== null && !approvedSet.has(scope.selectedId)
        const rejectedOnlyByFeature = !scope.selectionRejected && selectedRejectedByFeature
        const nextSelectedId = scope.selectedId && approvedSet.has(scope.selectedId) ? scope.selectedId : null
        const nextFilterIds = selectedRejectedByFeature
          ? []
          : Array.isArray(scope.filterIds)
            ? scope.filterIds.filter((id) => approvedSet.has(id))
            : [...nextAllowedIds]
        scope = {
          ...scope,
          selectedId: nextSelectedId,
          filterIds: nextFilterIds,
          allowedIds: nextAllowedIds,
          tenantId: scope.tenantId,
          ...(selectedRejectedByFeature ? { selectionRejected: true } : {}),
        }
        if (rejectedOnlyByFeature) {
          featureRejectedScopes.add(scope)
        }
        if (!organizationId) organizationId = resolveFeatureCheckOrganizationId(scope, auth)
      }
    }
    if (selectedId === undefined) {
      bindFeatureScopeToRequest(request, { userId: auth.sub, scope, organizationId })
    }
  }

  return { organizationId, scope, allowedOrganizationIds: scope.allowedIds ?? null }
}

/**
 * Returns the organization a custom route handler may act in: the organization the
 * API dispatcher checked the route's `requireFeatures` against for this request.
 *
 * For a non-superadmin, `auth.orgId` is always the home organization, while the
 * dispatcher authorizes in the selected (or first allowed) organization. A handler
 * that scopes to `auth.orgId` can therefore use a feature granted in one
 * organization against another organization's records. This helper reuses the scope
 * the dispatcher bound to the request, so it adds no query on the dispatcher path.
 *
 * Superadmins keep their existing resolution, because their `auth.orgId` already
 * follows the selected organization: `resolveActiveOrganizationId(auth)` by default,
 * or `auth.orgId` itself (`null` under "All organizations") when the route serves a
 * tenant-wide view and passes `allowAllOrganizations: true`. Rejects an explicitly
 * empty scope with 403 and an unavailable selection with 422. Rejected GET requests
 * expire the stale selection cookie; writes require an explicit valid reselection.
 * Returns `null` when no organization resolves.
 */
export async function resolveAuthorizedOrganizationIdForRequest({
  container,
  auth,
  request,
  allowAllOrganizations = false,
}: {
  container: AwilixContainer
  auth: AuthContext | null | undefined
  request: Request | {
    cookies?: { get: (name: string) => { value: string } | undefined }
    headers?: { get(name: string): string | null }
  }
  allowAllOrganizations?: boolean
}): Promise<string | null> {
  if (!auth?.sub) return null
  if (isSuperAdminAuth(auth)) {
    return allowAllOrganizations ? auth.orgId ?? null : resolveActiveOrganizationId(auth)
  }
  const { organizationId, scope } = await resolveFeatureCheckContext({ container, auth, request })
  if (isExplicitlyEmptyOrganizationScope(scope)) throw forbidden()
  if (scope.selectionRejected) {
    const { translate } = await resolveTranslations()
    const headers = 'method' in request && request.method === 'GET'
      ? { 'set-cookie': `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax` }
      : undefined
    throw new CrudHttpError(422, {
      error: translate(
        'directory.errors.organizationSelectionInvalid',
        'Your selected organization is no longer available. Please re-select an organization and try again.',
      ),
      code: 'organization_selection_invalid',
    }, { headers })
  }
  return organizationId
}

function resolveFeatureCheckOrganizationId(
  scope: OrganizationScope,
  auth: AuthContext | null | undefined,
): string | null {
  const allowedOrganizationIds = scope.allowedIds ?? null
  const authOrgId = auth?.orgId ?? null
  return scope.selectedId
    ?? (authOrgId && (!Array.isArray(allowedOrganizationIds) || allowedOrganizationIds.includes(authOrgId)) ? authOrgId : null)
    ?? (Array.isArray(allowedOrganizationIds) && allowedOrganizationIds.length ? allowedOrganizationIds[0] : null)
}

export type DeletedOrganizationFeatureAccess = {
  readonly filterOrganizationIds: (
    organizations: readonly { readonly id: string; readonly ancestorIds?: readonly string[] | null }[],
  ) => string[]
}

export type DeletedOrganizationTargetScopeInput = {
  readonly tenantId: string | null | undefined
  readonly targetOrganizationId: string | null | undefined
  readonly recordedParentOrganizationId?: string | null
  readonly access: DeletedOrganizationFeatureAccess
  readonly isParentAllowed?: (parentOrganizationId: string) => boolean
}

export async function isDeletedOrganizationTargetInScope(
  em: Pick<EntityManager, 'findOne'>,
  input: DeletedOrganizationTargetScopeInput,
): Promise<boolean> {
  const tenantId = normalizeOrganizationId(input.tenantId)
  const targetOrganizationId = normalizeOrganizationId(input.targetOrganizationId)
  if (
    !tenantId
    || !targetOrganizationId
    || !organizationIdSchema.safeParse(tenantId).success
    || !organizationIdSchema.safeParse(targetOrganizationId).success
  ) {
    return false
  }
  const target = await em.findOne(
    Organization,
    {
      id: targetOrganizationId,
      tenant: tenantId,
    } as FilterQuery<Organization>,
  )
  if (!target || target.deletedAt == null) return false
  const targetId = String(target.id)
  const ancestorIds = Array.isArray(target.ancestorIds) ? target.ancestorIds : []
  const recordedParentOrganizationId = normalizeOrganizationId(input.recordedParentOrganizationId)
  if (
    recordedParentOrganizationId
    && organizationIdSchema.safeParse(recordedParentOrganizationId).success
    && (ancestorIds.length === 0 || ancestorIds.includes(recordedParentOrganizationId))
    && input.isParentAllowed?.(recordedParentOrganizationId) === true
    && input.access.filterOrganizationIds([{
      id: targetId,
      ancestorIds: ancestorIds.length > 0 ? ancestorIds : [recordedParentOrganizationId],
    }]).includes(targetId)
  ) {
    return true
  }
  return input.access.filterOrganizationIds([{ id: targetId, ancestorIds }]).includes(targetId)
}

export async function isOrganizationTargetAuthorizedByFeatureAccess(
  em: Pick<EntityManager, 'findOne'> | null | undefined,
  input: {
    readonly tenantId: string | null | undefined
    readonly targetOrganizationId: string | null | undefined
    readonly access: DeletedOrganizationFeatureAccess
  },
): Promise<boolean> {
  const tenantId = normalizeOrganizationId(input.tenantId)
  const targetOrganizationId = normalizeOrganizationId(input.targetOrganizationId)
  if (
    !tenantId
    || !targetOrganizationId
    || !organizationIdSchema.safeParse(tenantId).success
    || !organizationIdSchema.safeParse(targetOrganizationId).success
  ) {
    return false
  }
  if (input.access.filterOrganizationIds([{ id: targetOrganizationId, ancestorIds: [] }]).includes(targetOrganizationId)) {
    return true
  }
  if (!em) return false
  const target = await em.findOne(
    Organization,
    {
      id: targetOrganizationId,
      tenant: tenantId,
    } as FilterQuery<Organization>,
  )
  if (!target) return false
  const targetId = String(target.id)
  const ancestorIds = Array.isArray(target.ancestorIds) ? target.ancestorIds : []
  return input.access.filterOrganizationIds([{ id: targetId, ancestorIds }]).includes(targetId)
}
