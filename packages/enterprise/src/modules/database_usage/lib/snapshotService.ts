import crypto from 'node:crypto'
import { describeCacheSelection, runWithCacheTenant } from '@open-mercato/cache'
import type { EntityManager } from '@mikro-orm/postgresql'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  collectDatabaseUsageSnapshot,
  isCollectorAlreadyReportedError,
  type CollectorOptions,
} from './collector'
import { buildDatabaseUsageInventory, type DatabaseUsageInventory } from './inventory'
import { projectDatabaseUsageOverview } from './projection'
import {
  DATABASE_USAGE_FRESH_TTL_MS,
  DATABASE_USAGE_REFRESH_COOLDOWN_MS,
  DATABASE_USAGE_STALE_MAX_AGE_MS,
  type DatabaseUsageEntityDetailResponse,
  type DatabaseUsageEntitySnapshot,
  type DatabaseUsageMetric,
  type DatabaseUsageOverviewResponse,
  type DatabaseUsageRefreshResponse,
  type DatabaseUsageRetentionPolicyDto,
  type DatabaseUsageSnapshot,
  type DatabaseUsageSnapshotFreshness,
} from './types'

const logger = createLogger('database_usage').child({ component: 'snapshot-service' })

const IN_FLIGHT_KEY = Symbol.for('@open-mercato/enterprise/database-usage-in-flight')
const LOCAL_COOLDOWN_KEY = Symbol.for('@open-mercato/enterprise/database-usage-local-cooldown')

export interface DatabaseUsageCacheLike {
  get<T = unknown>(key: string): Promise<T | null | undefined>
  set<T = unknown>(key: string, value: T, options?: { ttl?: number; tags?: string[] }): Promise<void>
  delete?(key: string): Promise<void>
  healthcheck?(): Promise<void>
}

interface CooldownRecord {
  lastRefreshAtMs: number
}

export class DatabaseUsageUnavailableError extends Error {
  readonly code = 'DATABASE_USAGE_UNAVAILABLE'
  constructor(message = 'Database usage snapshot is currently unavailable.') {
    super(message)
    this.name = 'DatabaseUsageUnavailableError'
  }
}

export class DatabaseUsageCooldownError extends Error {
  readonly code = 'DATABASE_USAGE_COOLDOWN'
  readonly retryAfterSeconds: number
  constructor(retryAfterSeconds: number) {
    super('A database usage refresh was recently completed. Please wait before refreshing again.')
    this.name = 'DatabaseUsageCooldownError'
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds))
  }
}

export class DatabaseUsageRefreshDisabledError extends Error {
  readonly code = 'DATABASE_USAGE_REFRESH_DISABLED'
  readonly retryAfterSeconds: number
  constructor(retryAfterSeconds: number) {
    super('Forced database usage refresh is disabled in uncoordinated multi-replica mode.')
    this.name = 'DatabaseUsageRefreshDisabledError'
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds))
  }
}

export function isDatabaseUsageCooldownError(error: unknown): error is DatabaseUsageCooldownError {
  if (error instanceof DatabaseUsageCooldownError) return true
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; retryAfterSeconds?: unknown }
  return candidate.code === 'DATABASE_USAGE_COOLDOWN' && typeof candidate.retryAfterSeconds === 'number'
}

export function isDatabaseUsageRefreshDisabledError(
  error: unknown,
): error is DatabaseUsageRefreshDisabledError {
  if (error instanceof DatabaseUsageRefreshDisabledError) return true
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; retryAfterSeconds?: unknown }
  return (
    candidate.code === 'DATABASE_USAGE_REFRESH_DISABLED'
    && typeof candidate.retryAfterSeconds === 'number'
  )
}

export function isDatabaseUsageUnavailableError(
  error: unknown,
): error is DatabaseUsageUnavailableError {
  if (error instanceof DatabaseUsageUnavailableError) return true
  return Boolean(
    error
      && typeof error === 'object'
      && (error as { code?: unknown }).code === 'DATABASE_USAGE_UNAVAILABLE',
  )
}

function getInFlightMap(): Map<string, Promise<DatabaseUsageSnapshot>> {
  const scope = globalThis as Record<symbol, unknown>
  let map = scope[IN_FLIGHT_KEY] as Map<string, Promise<DatabaseUsageSnapshot>> | undefined
  if (!map) {
    map = new Map<string, Promise<DatabaseUsageSnapshot>>()
    scope[IN_FLIGHT_KEY] = map
  }
  return map
}

function getLocalCooldownMap(): Map<string, number> {
  const scope = globalThis as Record<symbol, unknown>
  let map = scope[LOCAL_COOLDOWN_KEY] as Map<string, number> | undefined
  if (!map) {
    map = new Map<string, number>()
    scope[LOCAL_COOLDOWN_KEY] = map
  }
  return map
}

export function resetDatabaseUsageRuntimeStateForTests(): void {
  getInFlightMap().clear()
  getLocalCooldownMap().clear()
}

export function deriveDeploymentCacheId(em: EntityManager, env: NodeJS.ProcessEnv = process.env): string {
  const config = (em as unknown as { config?: { getClientUrl?: () => string; get?: (k: string) => unknown } }).config
  const rawUrl =
    (typeof config?.getClientUrl === 'function' ? config.getClientUrl() : null)
    || env.DATABASE_URL
    || 'default-database'
  return crypto.createHash('sha256').update(`db:${rawUrl}`).digest('hex').slice(0, 20)
}

function isMultiReplica(env: NodeJS.ProcessEnv): boolean {
  return parseBooleanWithDefault(env.OM_MULTI_REPLICA, false)
    || parseBooleanWithDefault(env.DATABASE_USAGE_MULTI_REPLICA, false)
}

export function isUncoordinatedMultiReplica(env: NodeJS.ProcessEnv = process.env): boolean {
  return isMultiReplica(env) && describeCacheSelection().placement !== 'shared'
}

export interface DatabaseUsageServiceOptions {
  em: EntityManager
  cache?: DatabaseUsageCacheLike | null
  env?: NodeJS.ProcessEnv
  now?: () => number
  freshTtlMs?: number
  staleMaxAgeMs?: number
  cooldownMs?: number
  useAdvisoryLock?: boolean
  collectorOptions?: CollectorOptions
  buildInventory?: () => DatabaseUsageInventory
  collectSnapshot?: (params: {
    em: EntityManager
    inventory: DatabaseUsageInventory
    inExistingTransaction: boolean
  }) => Promise<DatabaseUsageSnapshot>
  resolveRetentionPolicy?: (
    entity: DatabaseUsageEntitySnapshot,
  ) => Promise<DatabaseUsageRetentionPolicyDto>
}

export interface DatabaseUsageService {
  getOverview(params: {
    metric: DatabaseUsageMetric
    q: string
    module: string
    page: number
    pageSize: number
  }): Promise<DatabaseUsageOverviewResponse>
  getEntityDetail(entityId: string): Promise<DatabaseUsageEntityDetailResponse | null>
  refresh(): Promise<DatabaseUsageRefreshResponse>
}

function buildDefaultUnsupportedRetention(
  entity: DatabaseUsageEntitySnapshot,
): DatabaseUsageRetentionPolicyDto {
  return {
    status: 'unsupported',
    moduleId: entity.moduleId,
    canonicalEntityId: entity.entityName,
    triggerKind: 'none',
    policySourceKey: 'database_usage.retention.source.none',
    summaryKey: 'database_usage.retention.unsupported.summary',
    guidanceKeys: ['database_usage.retention.guidance.spaceReuse'],
    operatorRoute: null,
    documentationSlug: null,
  }
}

function isValidSnapshot(value: unknown, expectedFingerprint: string): value is DatabaseUsageSnapshot {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<DatabaseUsageSnapshot>
  return (
    candidate.version === 1
    && candidate.inventoryFingerprint === expectedFingerprint
    && typeof candidate.collectedAt === 'string'
    && typeof candidate.databaseBytes === 'string'
    && typeof candidate.trackedBytes === 'string'
    && Array.isArray(candidate.entities)
    && Array.isArray(candidate.modules)
    && Boolean(candidate.coverage)
  )
}

function getSanitizedErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(code)) return code
    const name = (error as { name?: unknown }).name
    if (typeof name === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(name)) return name
  }
  return 'unknown'
}

export function createDatabaseUsageService(options: DatabaseUsageServiceOptions): DatabaseUsageService {
  const {
    em,
    cache = null,
    env = process.env,
    now = () => Date.now(),
    freshTtlMs = DATABASE_USAGE_FRESH_TTL_MS,
    staleMaxAgeMs = DATABASE_USAGE_STALE_MAX_AGE_MS,
    cooldownMs = DATABASE_USAGE_REFRESH_COOLDOWN_MS,
    useAdvisoryLock = true,
    collectorOptions = {},
  } = options

  const buildInventory = options.buildInventory ?? (() => buildDatabaseUsageInventory({ em }))
  const collectSnapshot =
    options.collectSnapshot
    ?? ((args: { em: EntityManager; inventory: DatabaseUsageInventory; inExistingTransaction: boolean }) =>
      collectDatabaseUsageSnapshot({
        em: args.em,
        inventory: args.inventory,
        inExistingTransaction: args.inExistingTransaction,
        options: {
          ...collectorOptions,
          now: () => new Date(now()),
        },
      }))

  const resolveRetentionPolicy =
    options.resolveRetentionPolicy ?? (async (entity) => buildDefaultUnsupportedRetention(entity))

  const deploymentCacheId = deriveDeploymentCacheId(em, env)
  const cooldownCacheKey = `database_usage:cooldown:v1:${deploymentCacheId}`
  const lockKey = `database_usage:collect_${deploymentCacheId}`

  function snapshotCacheKey(fingerprint: string): string {
    return `database_usage:snapshot:v1:${deploymentCacheId}:${fingerprint}`
  }

  async function readCachedSnapshot(fingerprint: string): Promise<{
    snapshot: DatabaseUsageSnapshot
    ageMs: number
  } | null> {
    if (!cache) return null
    try {
      const raw = await runWithCacheTenant(null, () => cache.get<unknown>(snapshotCacheKey(fingerprint)))
      if (!isValidSnapshot(raw, fingerprint)) return null
      const collectedMs = Date.parse(raw.collectedAt)
      if (!Number.isFinite(collectedMs)) return null
      const ageMs = Math.max(0, now() - collectedMs)
      if (ageMs > staleMaxAgeMs) return null
      return { snapshot: raw, ageMs }
    } catch (error) {
      logger.warn('Failed to read database usage snapshot cache', {
        errorCode: getSanitizedErrorCode(error),
      })
      return null
    }
  }

  async function writeCachedSnapshot(snapshot: DatabaseUsageSnapshot): Promise<void> {
    if (!cache) return
    try {
      await runWithCacheTenant(null, () =>
        cache.set(snapshotCacheKey(snapshot.inventoryFingerprint), snapshot, {
          ttl: staleMaxAgeMs,
          tags: ['database_usage:snapshot'],
        }),
      )
    } catch (error) {
      logger.warn('Failed to write database usage snapshot cache', {
        errorCode: getSanitizedErrorCode(error),
      })
    }
  }

  async function readLastRefreshMs(): Promise<number | null> {
    const localMs = getLocalCooldownMap().get(deploymentCacheId) ?? null
    let sharedMs: number | null = null
    if (cache) {
      try {
        const record = await runWithCacheTenant(null, () => cache.get<CooldownRecord>(cooldownCacheKey))
        if (record && typeof record.lastRefreshAtMs === 'number' && Number.isFinite(record.lastRefreshAtMs)) {
          sharedMs = record.lastRefreshAtMs
        }
      } catch {
        // Fallback to local cooldown record
      }
    }
    if (localMs !== null && sharedMs !== null) return Math.max(localMs, sharedMs)
    return sharedMs ?? localMs
  }

  async function writeLastRefreshMs(timestampMs: number): Promise<void> {
    getLocalCooldownMap().set(deploymentCacheId, timestampMs)
    if (!cache) return
    try {
      await runWithCacheTenant(null, () =>
        cache.set<CooldownRecord>(
          cooldownCacheKey,
          { lastRefreshAtMs: timestampMs },
          { ttl: cooldownMs, tags: ['database_usage:cooldown'] },
        ),
      )
    } catch (error) {
      logger.warn('Failed to write database usage cooldown marker', {
        errorCode: getSanitizedErrorCode(error),
      })
    }
  }

  async function executeCoalescedCollection(
    inventory: DatabaseUsageInventory,
    options?: { allowPreexistingFresh?: boolean },
  ): Promise<{ snapshot: DatabaseUsageSnapshot; coalesced: boolean }> {
    const key = snapshotCacheKey(inventory.fingerprint)
    const inFlight = getInFlightMap()
    const existingPromise = inFlight.get(key)
    if (existingPromise) {
      const snapshot = await existingPromise
      return { snapshot, coalesced: true }
    }

    const startedAtMs = now()
    const allowPreexistingFresh = options?.allowPreexistingFresh ?? true
    let waitedAndUsedSharedCache = false

    const canReuseFromLockWait = (candidate: { snapshot: DatabaseUsageSnapshot; ageMs: number } | null): boolean => {
      if (!candidate) return false
      const collectedMs = Date.parse(candidate.snapshot.collectedAt)
      if (!Number.isFinite(collectedMs)) return false
      if (allowPreexistingFresh) {
        return candidate.ageMs < Math.min(freshTtlMs, cooldownMs)
      }
      return collectedMs >= startedAtMs
    }

    const runPromise = (async (): Promise<DatabaseUsageSnapshot> => {
      if (useAdvisoryLock) {
        const locked = await withAdvisoryXactLock<DatabaseUsageSnapshot>(
          em,
          lockKey,
          async (txEm) => {
            const freshCheck = await readCachedSnapshot(inventory.fingerprint)
            if (freshCheck && canReuseFromLockWait(freshCheck)) {
              waitedAndUsedSharedCache = true
              return freshCheck.snapshot
            }
            const collected = await collectSnapshot({
              em: txEm,
              inventory,
              inExistingTransaction: true,
            })
            await writeCachedSnapshot(collected)
            return collected
          },
          {
            waitDeadlineMs: 2500,
            maxConcurrentHolders: 1,
            onWait: async () => {
              const freshCheck = await readCachedSnapshot(inventory.fingerprint)
              if (freshCheck && canReuseFromLockWait(freshCheck)) {
                waitedAndUsedSharedCache = true
                return { done: true, value: freshCheck.snapshot }
              }
              return { done: false }
            },
          },
        )
        if (!locked) {
          throw new DatabaseUsageUnavailableError()
        }
        return locked
      }

      const collected = await collectSnapshot({
        em,
        inventory,
        inExistingTransaction: false,
      })
      await writeCachedSnapshot(collected)
      return collected
    })()

    inFlight.set(key, runPromise)
    try {
      const snapshot = await runPromise
      return { snapshot, coalesced: waitedAndUsedSharedCache }
    } finally {
      if (inFlight.get(key) === runPromise) {
        inFlight.delete(key)
      }
    }
  }

  function enforceCooldown(lastRefreshMs: number | null): void {
    if (lastRefreshMs === null) return
    const elapsedMs = Math.max(0, now() - lastRefreshMs)
    if (elapsedMs < cooldownMs) {
      throw new DatabaseUsageCooldownError((cooldownMs - elapsedMs) / 1000)
    }
  }

  function refreshDisabled(): DatabaseUsageRefreshDisabledError {
    return new DatabaseUsageRefreshDisabledError(freshTtlMs / 1000)
  }

  async function executeSharedRefresh(inventory: DatabaseUsageInventory): Promise<DatabaseUsageSnapshot> {
    if (!cache?.healthcheck || !useAdvisoryLock) throw refreshDisabled()
    try {
      if (isUncoordinatedMultiReplica(env)) throw refreshDisabled()
      await cache.healthcheck()
    } catch {
      throw refreshDisabled()
    }

    const writeSharedCooldown = async () => {
      try {
        await runWithCacheTenant(null, () => cache.set<CooldownRecord>(
          cooldownCacheKey,
          { lastRefreshAtMs: now() },
          { ttl: cooldownMs, tags: ['database_usage:cooldown'] },
        ))
      } catch {
        throw refreshDisabled()
      }
    }

    return withAdvisoryXactLock(em, lockKey, async (txEm) => {
      const previous = await runWithCacheTenant(null, () => cache.get<CooldownRecord>(cooldownCacheKey))
        .catch(() => { throw refreshDisabled() })
      enforceCooldown(previous?.lastRefreshAtMs ?? null)
      await writeSharedCooldown()

      const snapshot = await collectSnapshot({ em: txEm, inventory, inExistingTransaction: true })
      await writeSharedCooldown()
      await writeCachedSnapshot(snapshot)
      return snapshot
    }, { waitDeadlineMs: 2500, maxConcurrentHolders: 1 })
  }

  async function resolveUsableSnapshot(): Promise<{
    snapshot: DatabaseUsageSnapshot
    freshness: DatabaseUsageSnapshotFreshness
    ageSeconds: number
  }> {
    const inventory = buildInventory()
    const cached = await readCachedSnapshot(inventory.fingerprint)
    if (cached && cached.ageMs <= freshTtlMs) {
      return {
        snapshot: cached.snapshot,
        freshness: 'fresh',
        ageSeconds: Math.floor(cached.ageMs / 1000),
      }
    }

    try {
      const { snapshot } = await executeCoalescedCollection(inventory)
      const ageMs = Math.max(0, now() - Date.parse(snapshot.collectedAt))
      return {
        snapshot,
        freshness: 'fresh',
        ageSeconds: Math.floor(ageMs / 1000),
      }
    } catch (error) {
      if (cached && cached.ageMs <= staleMaxAgeMs) {
        return {
          snapshot: cached.snapshot,
          freshness: 'stale',
          ageSeconds: Math.floor(cached.ageMs / 1000),
        }
      }
      const errorCode = getSanitizedErrorCode(error)
      logger.error('No usable database usage snapshot available after collection failure', {
        errorCode,
      })
      if (!isCollectorAlreadyReportedError(error)) {
        reportTelemetryError(new Error(`Database usage snapshot unavailable (${errorCode})`), {
          module: 'database_usage',
          code: 'database_usage.snapshot_unavailable',
          attributes: { errorCode },
        })
      }
      throw new DatabaseUsageUnavailableError()
    }
  }

  return {
    async getOverview(params) {
      const { snapshot, freshness, ageSeconds } = await resolveUsableSnapshot()
      return projectDatabaseUsageOverview({
        snapshot,
        freshness,
        ageSeconds,
        metric: params.metric,
        q: params.q,
        module: params.module,
        page: params.page,
        pageSize: params.pageSize,
      })
    },

    async getEntityDetail(entityId: string) {
      const { snapshot, freshness, ageSeconds } = await resolveUsableSnapshot()
      const entity = snapshot.entities.find((item) => item.id === entityId)
      if (!entity) return null
      const retention = await resolveRetentionPolicy(entity)
      return {
        collectedAt: snapshot.collectedAt,
        freshness,
        ageSeconds,
        coverage: snapshot.coverage,
        entity,
        retention,
      }
    },

    async refresh() {
      const multiReplica = isMultiReplica(env)
      if (!multiReplica) enforceCooldown(await readLastRefreshMs())

      const inventory = buildInventory()
      const previousCached = await readCachedSnapshot(inventory.fingerprint)

      try {
        const { snapshot, coalesced } = multiReplica
          ? { snapshot: await executeSharedRefresh(inventory), coalesced: false }
          : await executeCoalescedCollection(inventory, { allowPreexistingFresh: false })
        if (!multiReplica) await writeLastRefreshMs(now())
        const ageMs = Math.max(0, now() - Date.parse(snapshot.collectedAt))
        return {
          collectedAt: snapshot.collectedAt,
          freshness: 'fresh',
          ageSeconds: Math.floor(ageMs / 1000),
          coalesced,
          coverage: snapshot.coverage,
          databaseBytes: snapshot.databaseBytes,
          trackedBytes: snapshot.trackedBytes,
          trackedEstimatedRows: snapshot.trackedEstimatedRows,
          cooldownSeconds: Math.ceil(cooldownMs / 1000),
        }
      } catch (error) {
        if (isDatabaseUsageCooldownError(error) || isDatabaseUsageRefreshDisabledError(error)) throw error
        if (previousCached && previousCached.ageMs <= staleMaxAgeMs) {
          return {
            collectedAt: previousCached.snapshot.collectedAt,
            freshness: 'stale',
            ageSeconds: Math.floor(previousCached.ageMs / 1000),
            coalesced: false,
            coverage: previousCached.snapshot.coverage,
            databaseBytes: previousCached.snapshot.databaseBytes,
            trackedBytes: previousCached.snapshot.trackedBytes,
            trackedEstimatedRows: previousCached.snapshot.trackedEstimatedRows,
            cooldownSeconds: Math.ceil(cooldownMs / 1000),
          }
        }
        const errorCode = getSanitizedErrorCode(error)
        logger.error('Database usage refresh failed with no fallback snapshot', { errorCode })
        if (!isCollectorAlreadyReportedError(error)) {
          reportTelemetryError(new Error(`Database usage refresh failed (${errorCode})`), {
            module: 'database_usage',
            code: 'database_usage.refresh_failed',
            attributes: { errorCode },
          })
        }
        throw new DatabaseUsageUnavailableError()
      }
    },
  }
}
