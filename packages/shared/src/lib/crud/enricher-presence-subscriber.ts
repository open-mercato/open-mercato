/**
 * Global MikroORM EventSubscriber for automatic post-commit invalidation of
 * response-enricher presence guard cache entries.
 *
 * Registered directly in `packages/shared/src/lib/db/mikro.ts` (`subscribers`)
 * so every EntityManager — including `em.fork({ freshEventManager: true })`
 * instances in workers, schedulers, and workflows — inherits it automatically.
 */

import type { ChangeSet, EventSubscriber, FlushEventArgs } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { runWithCacheTenant } from '@open-mercato/cache/tenantContext'
import { deferAfterTransactionCommit } from '../db/afterCommit'
import { getRequestScopeContainer } from '../di/request-scope'
import { createLogger } from '../logger'
import { reportTelemetryError } from '../telemetry/runtime'
import {
  buildEnricherPresenceCacheKey,
  invalidateEnricherPresenceInProcess,
  recordPresenceGuardMetric,
  type PresenceCacheLike,
} from './enricher-presence'
import { getEnricherWatchedTables } from './enricher-registry'

const logger = createLogger('shared').child({ component: 'umes.presence' })

const LOG_THROTTLE_INTERVAL_MS = 30_000
const SUBSCRIBER_STATE_KEY = Symbol.for('@open-mercato/shared/crud/enricher-presence-subscriber-state')

const LIFECYCLE_OR_SCOPE_FIELDS = [
  'deleted_at',
  'deletedAt',
  'organization_id',
  'organizationId',
  'tenant_id',
  'tenantId',
] as const

export type PresenceCacheResolver = () => PresenceCacheLike | null | undefined

type SubscriberGlobalState = {
  registeredManagers: WeakSet<object>
  explicitCacheResolvers: WeakMap<object, PresenceCacheResolver>
  defaultCacheResolver: PresenceCacheResolver | null
  throttleByKey: Map<string, number>
}

type GlobalWithSubscriberState = typeof globalThis & {
  [SUBSCRIBER_STATE_KEY]?: SubscriberGlobalState
}

function getSubscriberState(): SubscriberGlobalState {
  const scope = globalThis as GlobalWithSubscriberState
  if (!scope[SUBSCRIBER_STATE_KEY]) {
    scope[SUBSCRIBER_STATE_KEY] = {
      registeredManagers: new WeakSet(),
      explicitCacheResolvers: new WeakMap(),
      defaultCacheResolver: null,
      throttleByKey: new Map(),
    }
  }
  return scope[SUBSCRIBER_STATE_KEY]
}

function logThrottledWarn(
  throttleKey: string,
  message: string,
  meta: Record<string, unknown>,
): void {
  const state = getSubscriberState()
  const now = Date.now()
  const lastLoggedAt = state.throttleByKey.get(throttleKey)
  if (lastLoggedAt !== undefined && now - lastLoggedAt < LOG_THROTTLE_INTERVAL_MS) {
    return
  }
  state.throttleByKey.set(throttleKey, now)
  if (state.throttleByKey.size > 1_000) {
    const oldestKey = state.throttleByKey.keys().next().value
    if (oldestKey !== undefined) state.throttleByKey.delete(oldestKey)
  }
  logger.warn(message, meta)
}

function isUsableCache(candidate: unknown): candidate is PresenceCacheLike {
  if (!candidate || typeof candidate !== 'object') return false
  const cache = candidate as Partial<PresenceCacheLike>
  return typeof cache.delete === 'function'
}

function resolveCacheForInvalidation(em: unknown): PresenceCacheLike | null {
  const state = getSubscriberState()

  // 1. Explicit cache resolver bound via registerEnricherPresenceSubscriber (unit/pg-integration tests).
  const eventManager = (em as { getEventManager?: () => object } | null | undefined)?.getEventManager?.()
  const explicitResolver =
    (eventManager ? state.explicitCacheResolvers.get(eventManager) : undefined) ??
    (em && typeof em === 'object' ? state.explicitCacheResolvers.get(em) : undefined)
  if (explicitResolver) {
    try {
      const explicitCache = explicitResolver()
      if (isUsableCache(explicitCache)) return explicitCache
    } catch {
      // fall through to request-scope / default resolver
    }
  }

  // 2. Current request-scope container cache (supports OM_CACHE_SINGLETON=off and per-request DI overrides).
  const requestContainer = getRequestScopeContainer()
  if (requestContainer) {
    for (const token of ['cache', 'cacheService'] as const) {
      try {
        const scoped = requestContainer.resolve<unknown>(token)
        if (isUsableCache(scoped)) return scoped
      } catch {
        // try next token
      }
    }
  }

  // 3. Process-singleton default cache bound by bootstrap() / bootstrapProcessRoot().
  if (state.defaultCacheResolver) {
    try {
      const defaultCache = state.defaultCacheResolver()
      if (isUsableCache(defaultCache)) return defaultCache
    } catch {
      return null
    }
  }

  return null
}

type ScopedLike = Record<string, unknown> & {
  tenantId?: unknown
  tenant_id?: unknown
  tenant?: { id?: unknown } | null
  organizationId?: unknown
  organization_id?: unknown
  organization?: { id?: unknown } | null
}

function normalizeId(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (value && typeof value === 'object' && 'id' in value) {
    return normalizeId((value as { id?: unknown }).id)
  }
  return null
}

function extractScopeFromRecord(record: unknown): { tenantId: string | null; organizationId: string | null } {
  if (!record || typeof record !== 'object') {
    return { tenantId: null, organizationId: null }
  }
  const scoped = record as ScopedLike
  const tenantId =
    normalizeId(scoped.tenantId) ??
    normalizeId(scoped.tenant_id) ??
    normalizeId(scoped.tenant?.id)
  const organizationId =
    normalizeId(scoped.organizationId) ??
    normalizeId(scoped.organization_id) ??
    normalizeId(scoped.organization?.id)
  return { tenantId, organizationId }
}

function payloadTouchesLifecycleOrScope(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false
  for (const field of LIFECYCLE_OR_SCOPE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) {
      return true
    }
  }
  return false
}

function addScopeIfValid(
  scopes: Set<string>,
  tableName: string,
  tenantId: string | null,
  organizationId: string | null,
): void {
  if (!tenantId || !organizationId) return
  scopes.add(`${tableName}\0${tenantId}\0${organizationId}`)
}

function collectInvalidationScopes(
  changeSets: readonly ChangeSet<object>[],
  watchedTables: ReadonlySet<string>,
): Set<string> {
  const scopes = new Set<string>()
  for (const changeSet of changeSets) {
    const tableName = changeSet.meta?.tableName
    if (!tableName || !watchedTables.has(tableName)) continue

    const type = changeSet.type
    if (type === 'create' || type === 'delete' || type === 'delete_early') {
      // always relevant
    } else if (type === 'update' || type === 'update_early') {
      if (!payloadTouchesLifecycleOrScope(changeSet.payload)) continue
    } else {
      continue
    }

    const currentScope = extractScopeFromRecord(changeSet.entity)
    const payloadScope = extractScopeFromRecord(changeSet.payload)
    const resolvedTenant = currentScope.tenantId ?? payloadScope.tenantId
    const resolvedOrg = currentScope.organizationId ?? payloadScope.organizationId
    addScopeIfValid(scopes, tableName, resolvedTenant, resolvedOrg)

    if (type === 'update' || type === 'update_early' || type === 'delete' || type === 'delete_early') {
      const originalScope = extractScopeFromRecord(changeSet.originalEntity)
      addScopeIfValid(
        scopes,
        tableName,
        originalScope.tenantId ?? resolvedTenant,
        originalScope.organizationId ?? resolvedOrg,
      )
    }
  }
  return scopes
}

async function runPostCommitInvalidations(em: unknown, scopes: Set<string>): Promise<void> {
  const parsed: Array<{ tableName: string; tenantId: string; organizationId: string }> = []
  for (const entry of scopes) {
    const [tableName, tenantId, organizationId] = entry.split('\0')
    if (!tableName || !tenantId || !organizationId) continue
    parsed.push({ tableName, tenantId, organizationId })
    invalidateEnricherPresenceInProcess(tableName, tenantId, organizationId)
  }

  if (parsed.length === 0) return

  const cache = resolveCacheForInvalidation(em)
  if (!cache || typeof cache.delete !== 'function') {
    logThrottledWarn(
      'invalidate_unavailable',
      'Presence cache unavailable during post-commit invalidation',
      { count: parsed.length },
    )
    recordPresenceGuardMetric('__subscriber__', 'invalidate_unavailable')
    return
  }

  for (const { tableName, tenantId, organizationId } of parsed) {
    try {
      await runWithCacheTenant(tenantId, () =>
        cache.delete!(buildEnricherPresenceCacheKey(tableName, tenantId, organizationId)),
      )
    } catch (err) {
      logThrottledWarn(
        `invalidate:${tableName}`,
        'Enricher presence cache invalidation failed',
        { tableName, err },
      )
      reportTelemetryError(err, {
        module: 'umes',
        code: 'umes.presence_cache_invalidate_failed',
        attributes: { 'enricher.id': '__subscriber__' },
      })
    }
  }
}

/**
 * Bind the process-default cache resolver used for detached ORM flushes
 * (worker/scheduler/background jobs without a request-scope DI container).
 */
export function setEnricherPresenceDefaultCache(
  resolver: PresenceCacheResolver | PresenceCacheLike | null,
): void {
  const state = getSubscriberState()
  if (resolver === null) {
    state.defaultCacheResolver = null
    return
  }
  state.defaultCacheResolver = typeof resolver === 'function' ? resolver : () => resolver
}

/**
 * Singleton MikroORM EventSubscriber registered in ORM config (`mikro.ts`).
 */
export const enricherPresenceSubscriber: EventSubscriber = {
  async afterFlush(args: FlushEventArgs): Promise<void> {
    try {
      const watchedTables = getEnricherWatchedTables()
      if (watchedTables.size === 0) return

      const changeSets = args.uow?.getChangeSets?.()
      if (!Array.isArray(changeSets) || changeSets.length === 0) return

      const scopes = collectInvalidationScopes(changeSets, watchedTables)
      if (scopes.size === 0) return

      const em = args.em as EntityManager
      await deferAfterTransactionCommit(em, async () => {
        await runPostCommitInvalidations(em, scopes)
      })
    } catch (err) {
      logThrottledWarn(
        'afterFlush',
        'Enricher presence afterFlush hook failed; continuing without rejecting flush',
        { err },
      )
      reportTelemetryError(err, {
        module: 'umes',
        code: 'umes.presence_cache_invalidate_failed',
        attributes: { 'enricher.id': '__subscriber__' },
      })
    }
  },
}

/**
 * Attach `enricherPresenceSubscriber` to a standalone EntityManager (for unit or
 * PostgreSQL integration tests creating isolated MikroORM instances outside `getOrm()`).
 * Idempotent per EventManager via a globalThis WeakSet.
 */
export function registerEnricherPresenceSubscriber(
  em: EntityManager,
  cacheResolver?: PresenceCacheResolver | PresenceCacheLike | null,
): void {
  const state = getSubscriberState()
  const eventManager = em.getEventManager()
  if (cacheResolver !== undefined) {
    if (cacheResolver === null) {
      state.explicitCacheResolvers.delete(eventManager)
      state.explicitCacheResolvers.delete(em)
    } else {
      const fn: PresenceCacheResolver =
        typeof cacheResolver === 'function' ? cacheResolver : () => cacheResolver
      state.explicitCacheResolvers.set(eventManager, fn)
      state.explicitCacheResolvers.set(em, fn)
    }
  }

  if (state.registeredManagers.has(eventManager)) return
  if (!eventManager.getSubscribers().has(enricherPresenceSubscriber)) {
    eventManager.registerSubscriber(enricherPresenceSubscriber)
  }
  state.registeredManagers.add(eventManager)
}

/**
 * Reset subscriber state. Intended for test isolation only.
 */
export function resetEnricherPresenceSubscriberStateForTests(): void {
  const state = getSubscriberState()
  state.defaultCacheResolver = null
  state.throttleByKey.clear()
}
